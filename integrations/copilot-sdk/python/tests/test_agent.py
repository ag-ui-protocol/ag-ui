"""Deterministic tests for the Copilot SDK agent — no native runtime, no model."""

from __future__ import annotations

import asyncio
import inspect
import json
import re
import subprocess
import sys
from copy import deepcopy
from typing import Any

import pytest
from ag_ui.core import CustomEvent, RunAgentInput
from copilot import CopilotClient
from copilot.tools import ToolInvocation
from fastapi import FastAPI
from fastapi.testclient import TestClient

from ag_ui_copilot_sdk import AGUITool, CopilotAgent, add_copilot_fastapi_endpoint
from ag_ui_copilot_sdk.mapper import EventMapper


class FakeEvent:
    def __init__(self, payload: dict[str, Any]):
        self._payload = payload

    def to_dict(self) -> dict[str, Any]:
        return self._payload


class FakeTools:
    def __init__(self, session: FakeSession):
        self._session = session

    async def handle_pending_tool_call(self, request: Any):
        self._session.resolved.append(request)
        self._session.emit(
            {
                "id": f"complete-{request.request_id}",
                "type": "tool.execution_complete",
                "data": {
                    "toolCallId": "call-1",
                    "success": True,
                    "result": {"content": "tool done"},
                },
            }
        )
        self._session.emit({"id": f"idle-{request.request_id}", "type": "session.idle", "data": {}})
        return type("Response", (), {"success": True})()


class FakeSession:
    """Scripts a native turn: whatever ``script`` yields is emitted on ``send``."""

    def __init__(self, on_event, script, *, stall: bool = False):
        self.session_id = "fake-session"
        self.prompts: list[str] = []
        self.attachments: list[Any] = []
        self.resolved: list[Any] = []
        self.aborted = False
        self._on_event = on_event
        self._script = script
        self._stall = stall
        self.rpc = type("Rpc", (), {"tools": FakeTools(self)})()

    def emit(self, payload: dict[str, Any]) -> None:
        self._on_event(FakeEvent(payload))

    async def send(self, prompt: str, *, attachments=None) -> None:
        self.prompts.append(prompt)
        self.attachments.append(attachments)
        if self._stall:
            await asyncio.Event().wait()  # Never resolves: models a wedged native RPC.
        for payload in self._script:
            self.emit(payload)

    async def abort(self) -> None:
        self.aborted = True

    async def disconnect(self) -> None:
        return None


class FakeClient:
    def __init__(self, script, *, stall: bool = False):
        self._script = script
        self._stall = stall
        self.session: FakeSession | None = None
        self.options: dict[str, Any] = {}
        self.stored: set[str] = set()  # session ids persisted, as the CLI does on disk
        self.resumed: list[str] = []
        self.deleted: list[str] = []

    async def create_session(self, **options: Any) -> FakeSession:
        inspect.signature(CopilotClient.create_session).bind(self, **options)
        self.stored.add(options["session_id"])
        return self._open(options)

    async def resume_session(self, session_id: str, **options: Any) -> FakeSession:
        inspect.signature(CopilotClient.resume_session).bind(self, session_id, **options)
        self.resumed.append(session_id)
        return self._open(options)

    async def get_session_metadata(self, session_id: str) -> Any:
        # The CLI rejects session ids outside this set (e.g. ":" or ".").
        if not re.fullmatch(r"[A-Za-z0-9_-]+", session_id):
            raise ValueError(f"Invalid sessionId: {session_id!r}")
        return {"sessionId": session_id} if session_id in self.stored else None

    async def delete_session(self, session_id: str) -> None:
        inspect.signature(CopilotClient.delete_session).bind(self, session_id)
        if session_id not in self.stored:
            raise RuntimeError(f"Failed to delete session {session_id}")
        self.stored.remove(session_id)
        self.deleted.append(session_id)

    def _open(self, options: dict[str, Any]) -> FakeSession:
        self.options = options
        self.session = FakeSession(options["events"]["on_event"], self._script, stall=self._stall)
        return self.session


TEXT_TURN = [
    {"id": "1", "type": "assistant.message_start", "data": {"messageId": "m1"}},
    {
        "id": "2",
        "type": "assistant.message_delta",
        "data": {"messageId": "m1", "deltaContent": "Hello"},
    },
    {
        "id": "3",
        "type": "assistant.message",
        "data": {"messageId": "m1", "content": "Hello there", "toolRequests": []},
    },
    {"id": "4", "type": "session.idle", "data": {}},
]

FRONTEND_TOOL_TURN = [
    {
        "id": "1",
        "type": "external_tool.requested",
        "data": {
            "toolCallId": "call-1",
            "requestId": "req-1",
            "toolName": "change_background",
            "arguments": {"color": "red"},
        },
    },
]


def make_input(**overrides: Any) -> RunAgentInput:
    payload: dict[str, Any] = {
        "threadId": "t1",
        "runId": "r1",
        "messages": [{"id": "u1", "role": "user", "content": "Say hello."}],
        "tools": [],
        "context": [],
        "state": {},
        "forwardedProps": {},
    }
    payload.update(overrides)
    return RunAgentInput.model_validate(payload)


async def collect(agent: CopilotAgent, input_data: RunAgentInput) -> list[Any]:
    return [event async for event in agent.run(input_data)]


async def test_streams_assistant_text():
    agent = CopilotAgent(FakeClient(TEXT_TURN), run_timeout=1)
    events = await collect(agent, make_input())
    types = [event.type for event in events]
    assert types[0] == "RUN_STARTED"
    assert types[-1] == "RUN_FINISHED"
    assert (
        "".join(event.delta for event in events if event.type == "TEXT_MESSAGE_CONTENT")
        == "Hello there"
    )


async def test_context_and_state_reach_the_prompt():
    """RunAgentInput.context must not be dropped — the Dojo passes the user name there."""
    client = FakeClient(TEXT_TURN)
    agent = CopilotAgent(client, run_timeout=1)
    await collect(
        agent,
        make_input(
            context=[{"description": "user name", "value": "Ada"}],
            state={"theme": "dark"},
        ),
    )
    prompt = client.session.prompts[0]
    assert "user name: Ada" in prompt
    assert '"theme": "dark"' in prompt
    assert prompt.endswith("Say hello.")


async def test_frontend_tool_handoff_then_continuation_resolves_original_request():
    client = FakeClient(FRONTEND_TOOL_TURN)
    agent = CopilotAgent(client, run_timeout=5)
    tools = [
        {
            "name": "change_background",
            "description": "change it",
            "parameters": {"type": "object", "properties": {}},
        }
    ]

    first = await collect(agent, make_input(tools=tools))
    assert [event.type for event in first][-1] == "RUN_FINISHED"
    assert any(event.type == "TOOL_CALL_START" for event in first)

    second = await collect(
        agent,
        make_input(
            runId="r2",
            tools=tools,
            messages=[
                {"id": "u1", "role": "user", "content": "Say hello."},
                {
                    "id": "a1",
                    "role": "assistant",
                    "toolCalls": [
                        {
                            "id": "call-1",
                            "type": "function",
                            "function": {"name": "change_background", "arguments": "{}"},
                        }
                    ],
                },
                {"id": "t-1", "role": "tool", "toolCallId": "call-1", "content": "ok"},
            ],
        ),
    )
    assert [event.type for event in second][-1] == "RUN_FINISHED"
    # The original pending RPC was resolved by requestId, not re-prompted as text.
    assert [r.request_id for r in client.session.resolved] == ["req-1"]
    assert len(client.session.prompts) == 1


async def test_frontend_tool_error_is_forwarded_as_a_failure():
    client = FakeClient(FRONTEND_TOOL_TURN)
    agent = CopilotAgent(client, run_timeout=5)
    tools = [
        {
            "name": "change_background",
            "description": "change it",
            "parameters": {"type": "object", "properties": {}},
        }
    ]
    await collect(agent, make_input(tools=tools))
    await collect(
        agent,
        make_input(
            runId="r2",
            tools=tools,
            messages=[
                {"id": "u1", "role": "user", "content": "Say hello."},
                {
                    "id": "t-1",
                    "role": "tool",
                    "toolCallId": "call-1",
                    "content": "unavailable",
                    "error": "browser refused",
                },
            ],
        ),
    )
    request = client.session.resolved[0]
    result = request.to_dict()["result"]
    assert request.result.result_type == "failure"
    assert request.result.error == "browser refused"
    assert result["resultType"] == "failure"
    assert result["error"] == "browser refused"


async def test_run_timeout_does_not_await_a_wedged_native_call():
    """A stuck native RPC must end the run rather than hang the HTTP response."""
    client = FakeClient(TEXT_TURN, stall=True)
    agent = CopilotAgent(client, run_timeout=0.2)
    events = await asyncio.wait_for(collect(agent, make_input()), 5)
    assert events[-1].type == "RUN_ERROR"
    assert client.session.aborted


def test_fastapi_endpoint_streams_sse():
    agent = CopilotAgent(FakeClient(TEXT_TURN), run_timeout=1)
    app = FastAPI()
    add_copilot_fastapi_endpoint(app=app, agent=agent, path="/agentic_chat")
    with TestClient(app) as http:
        assert http.get("/agentic_chat/health").json()["status"] == "ok"
        response = http.post("/agentic_chat", json=make_input().model_dump(by_alias=True))
        assert response.status_code == 200
        assert "RUN_FINISHED" in response.text


def test_fastapi_scopes_identical_threads_to_the_authenticated_caller():
    client = FakeClient(TEXT_TURN)
    app = FastAPI()
    identity = ""
    add_copilot_fastapi_endpoint(app, CopilotAgent(client), caller_key=lambda request: identity)
    body = make_input().model_dump(by_alias=True)
    with TestClient(app) as http:
        assert http.post("/", json=body).status_code == 401
        for identity in ("alice", "bob"):
            assert "TEXT_MESSAGE_CONTENT" in http.post("/", json=body).text
        assert len(client.stored) == 2
        assert "TEXT_MESSAGE_CONTENT" not in http.post("/", json=body).text


def test_fastapi_health_route_at_root_path():
    app = FastAPI()
    add_copilot_fastapi_endpoint(app=app, agent=CopilotAgent(FakeClient(TEXT_TURN)))
    with TestClient(app) as http:
        assert http.get("/health").status_code == 200


def test_base_import_does_not_require_fastapi():
    code = (
        "import sys; sys.modules['fastapi'] = None\n"
        "from ag_ui_copilot_sdk import CopilotAgent, EventMapper\n"
        "import ag_ui_copilot_sdk as m\n"
        "try:\n    m.add_copilot_fastapi_endpoint\nexcept ImportError:\n    pass\n"
        "else:\n    raise SystemExit('endpoint loaded without fastapi')\n"
    )
    subprocess.run([sys.executable, "-c", code], check=True)


@pytest.mark.parametrize("kind", ["tool.execution_start", "external_tool.requested"])
@pytest.mark.parametrize("name_first", [True, False], ids=["name-first", "name-late"])
def test_streamed_tool_args_close_once_with_no_stream_fallback(kind, name_first):
    mapper = EventMapper()
    chunks = ['{"color":', '"red"}']
    streamed = []
    for index, chunk in enumerate(chunks):
        events = mapper.map_event(
            {
                "id": f"delta-{index}",
                "type": "assistant.tool_call_delta",
                "data": {
                    "toolCallId": "call-1",
                    "inputDelta": chunk,
                    **({"toolName": "paint"} if index == (0 if name_first else 1) else {}),
                },
            }
        )
        if not name_first and index == 0:
            assert events == []
        streamed.extend(e.model_dump(by_alias=True, exclude_none=True) for e in events)
    assert streamed == [
        {"type": "TOOL_CALL_START", "toolCallId": "call-1", "toolCallName": "paint"},
        *(
            {"type": "TOOL_CALL_ARGS", "toolCallId": "call-1", "delta": chunk}
            for chunk in (chunks if name_first else ["".join(chunks)])
        ),
    ]
    data = {
        "toolCallId": "call-1",
        "toolName": "paint",
        "requestId": "req-1",
        "arguments": {"color": "red"},
    }
    ended = mapper.map_event({"id": "end", "type": kind, "data": data})
    assert [e.model_dump(by_alias=True, exclude_none=True) for e in ended] == [
        {"type": "TOOL_CALL_END", "toolCallId": "call-1"},
    ]
    assert (
        mapper.map_event(
            {
                "id": "final-message",
                "type": "assistant.message",
                "data": {
                    "messageId": "m1",
                    "content": "",
                    "toolRequests": [
                        {"toolCallId": "call-1", "name": "paint", "arguments": data["arguments"]},
                    ],
                },
            }
        )
        == []
    )
    fallback = mapper.map_event(
        {
            "id": "fallback",
            "type": kind,
            "data": {**data, "toolCallId": "call-2", "requestId": "req-2"},
        }
    )
    assert [e.model_dump(by_alias=True, exclude_none=True) for e in fallback] == [
        {"type": "TOOL_CALL_START", "toolCallId": "call-2", "toolCallName": "paint"},
        {"type": "TOOL_CALL_ARGS", "toolCallId": "call-2", "delta": '{"color":"red"}'},
        {"type": "TOOL_CALL_END", "toolCallId": "call-2"},
    ]
    assert mapper.finish() == []


async def test_subagent_lifecycle_and_message_tool_tags():
    child = {
        "toolCallId": "spawn-1",
        "agentName": "research",
        "agentDisplayName": "Research",
        "agentDescription": "Find facts",
        "parentId": "parent-agent",
    }
    script = [
        {
            "type": "subagent.started",
            "agentId": "parent-agent",
            "data": {
                "toolCallId": "spawn-parent",
                "agentName": "coordinator",
                "agentDisplayName": "Coordinator",
                "agentDescription": "Coordinate",
                "parentId": "unknown-task-registry-id",
            },
        },
        {"type": "subagent.started", "data": child},
        {"type": "session.idle", "data": {}},
        {
            "type": "assistant.message_delta",
            "data": {"messageId": "child-message", "deltaContent": "Found it"},
        },
        {
            "type": "assistant.message",
            "data": {"messageId": "child-message", "content": "Found it", "toolRequests": []},
        },
        {
            "type": "assistant.tool_call_delta",
            "data": {"toolCallId": "child-tool", "toolName": "lookup", "inputDelta": "{}"},
        },
        {
            "type": "tool.execution_start",
            "data": {"toolCallId": "child-tool", "toolName": "lookup", "arguments": {}},
        },
        {
            "type": "tool.execution_complete",
            "data": {"toolCallId": "child-tool", "success": True, "result": {"content": "found"}},
        },
        {"type": "subagent.completed", "data": child},
        {
            "type": "subagent.started",
            "agentId": "child-2",
            "data": {**child, "toolCallId": "spawn-2"},
        },
        {
            "type": "subagent.failed",
            "agentId": "child-2",
            "data": {**child, "toolCallId": "spawn-2", "error": "Lookup failed"},
        },
        {
            "type": "subagent.completed",
            "agentId": "parent-agent",
            "data": {
                "toolCallId": "spawn-parent",
                "agentName": "coordinator",
                "agentDisplayName": "Coordinator",
            },
        },
    ]
    events = await collect(
        CopilotAgent(
            FakeClient(
                [
                    {"id": str(index), "agentId": "child-1", **event}
                    for index, event in enumerate(script)
                ]
                + [{"id": "root-idle", "type": "session.idle", "data": {}}]
            ),
            run_timeout=1,
        ),
        make_input(),
    )
    lifecycle = [
        e.model_dump(by_alias=True, exclude_none=True)
        for e in events
        if e.type.startswith("SUBAGENT_")
    ]
    assert [(e["type"], e["subagentRunId"]) for e in lifecycle] == [
        ("SUBAGENT_STARTED", "parent-agent"),
        ("SUBAGENT_STARTED", "child-1"),
        ("SUBAGENT_FINISHED", "child-1"),
        ("SUBAGENT_STARTED", "child-2"),
        ("SUBAGENT_ERROR", "child-2"),
        ("SUBAGENT_FINISHED", "parent-agent"),
    ]
    assert lifecycle[1]["parentToolCallId"] == "spawn-1"
    assert "parentSubagentRunId" not in lifecycle[0]
    assert lifecycle[1]["parentSubagentRunId"] == "parent-agent"
    assert lifecycle[1]["name"] == "Research"
    assert "toolCallId" not in lifecycle[1]
    assert lifecycle[2]["outcome"] == {"type": "success"}
    assert lifecycle[3]["parentToolCallId"] == "spawn-2"
    assert lifecycle[4]["message"] == "Lookup failed"
    tagged = [e for e in events if e.type.startswith(("TEXT_MESSAGE_", "TOOL_CALL_"))]
    assert len(tagged) == 7
    assert all(e.subagent_run_id == "child-1" for e in tagged)
    assert events[-1].type == "RUN_FINISHED"

    mapper = EventMapper()
    started = mapper.map_event(
        {"id": "paused-child", "type": "subagent.started", "agentId": "child-1", "data": child}
    )
    assert [(e.type, e.subagent_run_id, e.outcome.type) for e in mapper.suspend()] == [
        ("SUBAGENT_FINISHED", "child-1", "suspended"),
    ]
    assert mapper.resume() == started
    assert mapper.resume() == []
    completed = mapper.map_event(
        {"id": "completed-child", "type": "subagent.completed", "agentId": "child-1", "data": child}
    )
    assert [(e.type, e.subagent_run_id, e.outcome.type) for e in completed] == [
        ("SUBAGENT_FINISHED", "child-1", "success"),
    ]
    assert mapper.suspend() == []


@pytest.mark.parametrize("with_text", [True, False], ids=["text-and-image", "image-only"])
async def test_inline_media_parts_are_sent_as_blobs(with_text):
    client = FakeClient(TEXT_TURN)
    content = [
        {
            "type": "image",
            "source": {
                "type": "data",
                "value": "data:image/png;base64,aGVsbG8=",
                "mimeType": "image/png",
            },
        },
        {
            "type": "document",
            "source": {"type": "data", "value": "d29ybGQ=", "mimeType": "application/pdf"},
        },
    ]
    if with_text:
        content.insert(0, {"type": "text", "text": "Describe these."})
    events = await collect(
        CopilotAgent(client, run_timeout=1),
        make_input(
            messages=[{"id": "image-user", "role": "user", "content": content}],
        ),
    )
    assert len(client.session.prompts) == 1
    assert client.session.attachments == [
        [
            {"type": "blob", "data": "aGVsbG8=", "mimeType": "image/png"},
            {"type": "blob", "data": "d29ybGQ=", "mimeType": "application/pdf"},
        ]
    ]
    if with_text:
        assert client.session.prompts[0] == "Describe these."
    else:
        assert client.session.prompts[0] == "Describe the attached media."
    assert events[-1].type == "RUN_FINISHED"


FRONTEND_TOOLS = [
    {
        "name": "change_background",
        "description": "change it",
        "parameters": {"type": "object", "properties": {}},
    }
]


async def test_a_new_user_message_cancels_an_unanswered_pending_call():
    client = FakeClient(FRONTEND_TOOL_TURN)
    agent = CopilotAgent(client, run_timeout=5)
    await collect(agent, make_input(tools=FRONTEND_TOOLS))
    client.session._script = TEXT_TURN
    events = await collect(
        agent,
        make_input(
            runId="r2",
            tools=FRONTEND_TOOLS,
            messages=[
                {"id": "u1", "role": "user", "content": "Say hello."},
                {"id": "u2", "role": "user", "content": "Never mind."},
            ],
        ),
    )
    assert events[-1].type == "RUN_FINISHED" and events[-1].outcome is None
    assert "Hello" in [e.delta for e in events if e.type == "TEXT_MESSAGE_CONTENT"]
    assert client.session.prompts[-1].endswith("Never mind.")
    [request] = client.session.resolved
    assert request.result.result_type == "failure"
    assert request.result.text_result_for_llm == "The user sent a new message instead of answering"
    assert not agent._threads["t1"].pending


async def test_followup_waits_for_paused_turn_even_if_it_requests_another_tool():
    client = FakeClient(FRONTEND_TOOL_TURN)
    agent = CopilotAgent(client, run_timeout=1)
    await collect(agent, make_input(tools=FRONTEND_TOOLS))
    assert not client.options["tools"]["definitions"][0].skip_permission
    session = client.session
    queued = []

    async def send(prompt):
        session.prompts.append(prompt)
        if len(session.resolved) < 2:
            queued.extend(TEXT_TURN)
        else:
            for event in TEXT_TURN:
                session.emit(event)

    async def resolve(request):
        session.resolved.append(request)
        if request.request_id == "req-1":
            call = FRONTEND_TOOL_TURN[0]
            session.emit(
                {
                    **call,
                    "id": "again",
                    "data": {
                        **call["data"],
                        "toolCallId": "call-2",
                        "requestId": "req-2",
                    },
                }
            )
        else:
            session.emit({"id": "old", "type": "session.idle", "data": {}})
            for event in queued:
                session.emit(event)
        return type("Response", (), {"success": True})()

    session.send = send
    session.rpc.tools.handle_pending_tool_call = resolve
    turn = make_input(
        tools=FRONTEND_TOOLS, messages=[{"id": "u2", "role": "user", "content": "Next"}]
    )
    events = await collect(agent, turn)
    assert [r.request_id for r in session.resolved] == ["req-1", "req-2"]
    assert session.prompts == ["Say hello.", "Next"]
    assert "Hello" in [e.delta for e in events if e.type == "TEXT_MESSAGE_CONTENT"]
    assert events[-1].type == "RUN_FINISHED"


async def test_a_user_message_sent_with_a_tool_result_reaches_the_session():
    client = FakeClient(FRONTEND_TOOL_TURN)
    agent = CopilotAgent(client, run_timeout=5)
    await collect(agent, make_input(tools=FRONTEND_TOOLS))
    client.session._script = TEXT_TURN
    events = await collect(
        agent,
        make_input(
            runId="r2",
            tools=FRONTEND_TOOLS,
            messages=[
                {"id": "u1", "role": "user", "content": "Say hello."},
                {"id": "t-1", "role": "tool", "toolCallId": "call-1", "content": "ok"},
                {"id": "u2", "role": "user", "content": "Now blue."},
            ],
        ),
    )
    assert [r.result for r in client.session.resolved] == ["ok"]
    assert client.session.prompts[-1].endswith("Now blue.")
    assert "Hello" in [e.delta for e in events if e.type == "TEXT_MESSAGE_CONTENT"]
    assert events[-1].type == "RUN_FINISHED"


@pytest.mark.parametrize("run_timeout", [5, 0.1])
async def test_handoff_waits_for_a_slower_server_tool_in_the_same_turn(run_timeout):
    client = FakeClient(FRONTEND_TOOL_TURN)
    create = client.create_session

    async def create_with_backend(**options):
        session = await create(**options)
        send = session.send
        [slow] = [tool for tool in options["tools"]["definitions"] if tool.name == "slow"]

        async def send_with_backend(prompt, **kwargs):
            invocation = ToolInvocation(
                session_id=session.session_id, tool_call_id="b-1", tool_name="slow", arguments={}
            )
            asyncio.get_running_loop().create_task(slow.handler(invocation))
            await asyncio.sleep(0)  # The runtime starts the server tool first.
            await send(prompt, **kwargs)

        session.send = send_with_backend
        return session

    async def slow_tool(_args, context):
        await asyncio.sleep(0.2)
        context.set_state({"done": True})
        return "ok"

    client.create_session = create_with_backend
    agent = CopilotAgent(
        client, run_timeout=run_timeout, tools=[AGUITool("slow", "Slow", None, slow_tool)]
    )
    events = await collect(agent, make_input(tools=FRONTEND_TOOLS))
    if run_timeout < 0.2:
        # The deadline cut the server tool off: an error, never a successful handoff.
        assert events[-1].type == "RUN_ERROR"
    else:
        assert events[-1].type == "RUN_FINISHED"
        assert any(e.type == "STATE_SNAPSHOT" and e.snapshot == {"done": True} for e in events)


async def test_a_retained_handler_context_is_ignored_once_its_run_ended():
    kept = []
    client = FakeClient([{"id": "idle", "type": "session.idle", "data": {}}])
    create = client.create_session

    async def create_with_backend(**options):
        session = await create(**options)
        send = session.send

        async def send_with_backend(prompt, **kwargs):
            if kept:
                kept[0].set_state({"stale": True})
                kept[0].emit(CustomEvent(name="stale", value=None))
            else:
                await options["tools"]["definitions"][0].handler(
                    ToolInvocation(
                        session_id=session.session_id,
                        tool_call_id="backend-1",
                        tool_name="keep",
                        arguments={},
                    )
                )
            await send(prompt, **kwargs)

        session.send = send_with_backend
        return session

    client.create_session = create_with_backend
    agent = CopilotAgent(
        client,
        run_timeout=1,
        tools=[AGUITool("keep", "Keep context", None, lambda _args, context: kept.append(context))],
    )
    async for event in agent.run(make_input()):
        if event.type == "RUN_FINISHED":
            # Also call it while run 1 delivers RUN_FINISHED, before its teardown.
            kept[0].emit(CustomEvent(name="late", value=None))
    messages = [
        {"id": "u1", "role": "user", "content": "Say hello."},
        {"id": "u2", "role": "user", "content": "Again."},
    ]
    events = await collect(agent, make_input(runId="r2", state={"fresh": True}, messages=messages))
    assert [event.type for event in events] == ["RUN_STARTED", "RUN_FINISHED"]
    assert agent._threads["t1"].state == {"fresh": True}


async def test_predict_state_and_immutable_snapshots_across_mutable_backend_handler_steps():
    prediction = [{"state_key": "theme", "tool": "set_theme", "tool_argument": "theme"}]
    seen_states = []
    client = FakeClient([{"id": "idle", "type": "session.idle", "data": {}}])
    create = client.create_session

    async def create_with_backend(**options):
        session = await create(**options)
        send = session.send

        async def send_with_backend(prompt, **kwargs):
            for theme in ("light", "contrast"):
                await options["tools"]["definitions"][0].handler(
                    ToolInvocation(
                        session_id=session.session_id,
                        tool_call_id=f"backend-{theme}",
                        tool_name="set_theme",
                        arguments={"theme": theme},
                    )
                )
            await send(prompt, **kwargs)

        session.send = send_with_backend
        return session

    client.create_session = create_with_backend

    def update_theme(args, context):
        state = context.state
        seen_states.append(deepcopy(state))
        state["theme"]["history"].append(args["theme"])
        context.set_state(state)
        state["theme"]["history"].append("unpublished")
        return "updated"

    agent = CopilotAgent(
        client,
        predict_state=prediction,
        run_timeout=1,
        tools=[
            AGUITool("set_theme", "Update theme", {"type": "object"}, update_theme),
        ],
    )
    events = await collect(agent, make_input(state={"theme": {"history": ["dark"]}}))
    assert client.options["tools"]["definitions"][0].skip_permission is False
    assert seen_states == [
        {"theme": {"history": ["dark"]}},
        {"theme": {"history": ["dark", "light"]}},
    ]
    assert [e.model_dump(by_alias=True, exclude_none=True) for e in events] == [
        {"type": "RUN_STARTED", "threadId": "t1", "runId": "r1"},
        {"type": "CUSTOM", "name": "PredictState", "value": prediction},
        {"type": "STATE_SNAPSHOT", "snapshot": {"theme": {"history": ["dark", "light"]}}},
        {
            "type": "STATE_SNAPSHOT",
            "snapshot": {"theme": {"history": ["dark", "light", "contrast"]}},
        },
        {"type": "RUN_FINISHED", "threadId": "t1", "runId": "r1"},
    ]


async def test_failed_resolver_waits_for_sibling_acknowledgements_before_teardown():
    call = FRONTEND_TOOL_TURN[0]
    second = {
        **call,
        "id": "2",
        "data": {**call["data"], "toolCallId": "call-2", "requestId": "req-2"},
    }
    client = FakeClient([call, second])
    agent = CopilotAgent(client, tools=[AGUITool("change_background", "change it")], run_timeout=5)
    assert (await collect(agent, make_input()))[-1].type == "RUN_FINISHED"

    async def handle(request):
        if request.request_id == "req-2":
            await asyncio.sleep(0.05)
        return type("Response", (), {"success": request.request_id == "req-2"})()

    client.session.rpc.tools.handle_pending_tool_call = handle
    results = [
        {"id": f"t-{n}", "role": "tool", "toolCallId": f"call-{n}", "content": "ok"} for n in (1, 2)
    ]
    messages = [{"id": "u1", "role": "user", "content": "Say hello."}, *results]
    stream = agent.run(make_input(runId="r2", messages=messages))
    async for event in stream:
        if event.type == "RUN_ERROR":
            # Inspect at the error, before advancing the stream into teardown.
            assert event.message == "SDK session failed"
            assert "t:call-2" in agent._threads["t1"].delivered
            break
    else:
        raise AssertionError("expected RUN_ERROR")
    await stream.aclose()


async def test_closing_the_stream_after_run_finished_keeps_the_handoff():
    client = FakeClient(FRONTEND_TOOL_TURN)
    agent = CopilotAgent(client, tools=[AGUITool("change_background", "change it")], run_timeout=5)
    stream = agent.run(make_input())
    async for event in stream:
        if event.type == "RUN_FINISHED":
            break
    await stream.aclose()
    assert not client.session.aborted
    await collect(
        agent,
        make_input(
            runId="r2",
            messages=[
                {"id": "u1", "role": "user", "content": "Say hello."},
                {"id": "t-1", "role": "tool", "toolCallId": "call-1", "content": "ok"},
            ],
        ),
    )
    assert [r.request_id for r in client.session.resolved] == ["req-1"]


async def test_handlerless_configured_tool_pauses_and_resolves_on_next_run():
    client = FakeClient(FRONTEND_TOOL_TURN)
    agent = CopilotAgent(client, tools=[AGUITool("change_background", "change it")], run_timeout=5)
    first = await collect(agent, make_input())
    assert first[-1].type == "RUN_FINISHED"
    assert first[-1].outcome is None
    await collect(
        agent,
        make_input(
            runId="r2",
            messages=[
                {"id": "u1", "role": "user", "content": "Say hello."},
                {"id": "t-1", "role": "tool", "toolCallId": "call-1", "content": "ok"},
            ],
        ),
    )
    assert [r.request_id for r in client.session.resolved] == ["req-1"]


@pytest.mark.parametrize("mode", ["tool", "resume", "error"])
async def test_interrupt_resolves_original_native_request_and_preserves_errors(mode):
    client = FakeClient([{**e, "agentId": "approval-agent"} for e in FRONTEND_TOOL_TURN])
    answers = []

    def resume(answer, args):
        answers.append((answer, args))
        return {"answer": answer, "args": args}

    agent = CopilotAgent(
        client,
        tools=[AGUITool("change_background", "change it")],
        interrupts={"change_background": resume},
        run_timeout=5,
    )
    first = await collect(agent, make_input())
    assert client.options["tools"]["definitions"][0].handler is None
    assert not client.options["tools"]["definitions"][0].skip_permission
    assert first[-1].type == "RUN_FINISHED"
    assert first[-1].outcome.type == "interrupt"
    interrupt = first[-1].outcome.interrupts[0]
    assert interrupt.id == interrupt.tool_call_id == "call-1"
    assert interrupt.reason == "tool_call"
    assert interrupt.subagent_run_id == "approval-agent"
    assert interrupt.metadata == {"reason": {"color": "red"}}
    answer = {"approved": True}
    continuation = (
        {"resume": [{"interruptId": "call-1", "status": "resolved", "payload": answer}]}
        if mode == "resume"
        else {
            "messages": [
                {"id": "u1", "role": "user", "content": "Say hello."},
                {
                    "id": "answer",
                    "role": "tool",
                    "toolCallId": "call-1",
                    "content": "unavailable" if mode == "error" else json.dumps(answer),
                    **({"error": "browser refused"} if mode == "error" else {}),
                },
            ]
        }
    )
    second = await collect(agent, make_input(runId="r2", **continuation))
    assert second[-1].type == "RUN_FINISHED"
    assert [r.request_id for r in client.session.resolved] == ["req-1"]
    assert len(client.session.prompts) == 1
    result = client.session.resolved[0].result
    if mode == "error":
        assert result.to_dict() == {
            "textResultForLlm": "unavailable",
            "resultType": "failure",
            "error": "browser refused",
        }
    else:
        assert answers == [(answer, {"color": "red"})]
        assert json.loads(result) == {"answer": answer, "args": {"color": "red"}}


if __name__ == "__main__":
    raise SystemExit(pytest.main([__file__]))


async def test_fake_client_rejects_unknown_sdk_option():
    client = FakeClient(TEXT_TURN)
    with pytest.raises(TypeError, match="streamng"):
        await client.create_session(events={"on_event": lambda event: None}, streamng=True)


@pytest.mark.parametrize("model", [None, "my-model"])
async def test_byok_env_model_is_only_a_fallback(monkeypatch, model):
    monkeypatch.setenv("OPENAI_BASE_URL", "https://example.invalid/v1")
    monkeypatch.setenv("OPENAI_CHAT_MODEL_ID", "env-model")
    client = FakeClient(TEXT_TURN)
    await collect(CopilotAgent(client, model=model, run_timeout=5), make_input())
    assert client.options["model"] == (model or "env-model")
    assert client.options["inference"]["providers"][0]["base_url"] == "https://example.invalid/v1"


def test_conflicting_instructions_are_rejected():
    with pytest.raises(ValueError, match="system_message"):
        CopilotAgent(FakeClient([]), instructions="one", session_options={"system_message": {}})


async def test_oversized_input_never_opens_a_session():
    client = FakeClient([])
    events = await collect(CopilotAgent(client), make_input(state={"text": "é" * (4 * 1024**2)}))
    assert events[-1].type == "RUN_ERROR" and events[-1].message == "Run input too large"
    assert not client.stored


async def test_aborted_idle_is_not_a_success():
    client = FakeClient([{"type": "session.idle", "data": {"aborted": True}}])
    events = await collect(CopilotAgent(client), make_input())
    assert [e.type for e in events] == ["RUN_STARTED", "RUN_ERROR"]
    assert events[-1].message == "Run cancelled"
