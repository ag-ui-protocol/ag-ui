"""Tool results are matched one by one to the calls the session has open.

``pending_tool_calls`` is written by the middleware when a run pauses on a
long-running call; ``RunAgentInput.state`` does not set it.
"""

from __future__ import annotations

import asyncio
import json
from typing import Any, AsyncGenerator, Dict, List, Optional

import pytest

from ag_ui.core import (
    AssistantMessage,
    FunctionCall,
    RunAgentInput,
    Tool,
    ToolCall,
    ToolMessage,
    UserMessage,
)
from ag_ui_adk import ADKAgent, AGUIToolset
from ag_ui_adk.client_proxy_toolset import ClientProxyToolset
from ag_ui_adk.session_manager import SessionManager
from google.adk.agents import LlmAgent
from google.adk.models.base_llm import BaseLlm
from google.adk.models.llm_response import LlmResponse
from google.adk.sessions import InMemorySessionService
from google.adk.tools import FunctionTool
from google.genai import types


class ScriptedLlm(BaseLlm):
    """Plays one list of parts per model request, then answers with text."""

    model: str = "scripted-llm"
    turns: list = []
    calls: int = 0
    offered: list = []

    async def generate_content_async(
        self, llm_request, stream: bool = False
    ) -> AsyncGenerator[LlmResponse, None]:
        parts = (
            self.turns[self.calls]
            if self.calls < len(self.turns)
            else [types.Part(text="answer")]
        )
        self.calls += 1
        self.offered.append(sorted(llm_request.tools_dict))
        yield LlmResponse(
            content=types.Content(role="model", parts=parts),
            partial=False,
            turn_complete=True,
        )


def client_tool(name: str) -> Tool:
    return Tool(
        name=name,
        description="Pick a color",
        parameters={"type": "object", "properties": {}},
    )


PICK_COLOR = client_tool("pick_color")
USER = UserMessage(id="u1", role="user", content="Pick a color")


def model_call(name: str, call_id: Optional[str] = None, **args: Any) -> List[types.Part]:
    return [types.Part(function_call=types.FunctionCall(id=call_id, name=name, args=args))]


def assistant_call(call_id: str, name: str, arguments: Dict[str, Any]) -> AssistantMessage:
    return AssistantMessage(
        id=f"assistant-{call_id}",
        role="assistant",
        tool_calls=[
            ToolCall(
                id=call_id,
                type="function",
                function=FunctionCall(name=name, arguments=json.dumps(arguments)),
            )
        ],
    )


def tool_result(message_id: str, call_id: str, content: Dict[str, Any]) -> ToolMessage:
    return ToolMessage(
        id=message_id, role="tool", tool_call_id=call_id, content=json.dumps(content)
    )


@pytest.fixture(autouse=True)
def reset_session_manager():
    SessionManager.reset_instance()
    yield
    SessionManager.reset_instance()


@pytest.fixture
def recorded():
    return []


@pytest.fixture
def session_service():
    return InMemorySessionService()


def build_agent(
    llm: ScriptedLlm,
    session_service,
    recorded: List[str],
    *,
    approval: bool = False,
    **options: Any,
) -> ADKAgent:
    def record_note(text: str) -> dict:
        """Record a note."""
        recorded.append(text)
        return {"ok": True}

    return ADKAgent(
        adk_agent=LlmAgent(
            name="notes_agent",
            model=llm,
            instruction="Answer.",
            tools=[FunctionTool(record_note, require_confirmation=approval), AGUIToolset()],
        ),
        app_name="app",
        user_id="user",
        session_service=session_service,
        use_thread_id_as_session_id=True,
        **options,
    )


def run_input(
    messages: List[Any],
    *,
    run_id: str,
    state: Optional[Dict[str, Any]] = None,
    tools: Optional[List[Tool]] = None,
) -> RunAgentInput:
    return RunAgentInput(
        thread_id="thread",
        run_id=run_id,
        state=state or {},
        messages=messages,
        tools=tools or [PICK_COLOR],
        context=[],
        forwarded_props={},
    )


async def run(agent: ADKAgent, messages: List[Any], **kwargs: Any) -> List[Any]:
    return [event async for event in agent.run(run_input(messages, **kwargs))]


async def load_session(session_service):
    return await session_service.get_session(
        app_name="app", user_id="user", session_id="thread"
    )


def responses(session) -> List[Any]:
    return [
        (response.id, response.name, response.response)
        for event in session.events
        for response in event.get_function_responses()
    ]


@pytest.mark.asyncio
async def test_run_state_does_not_set_the_pending_calls(session_service, recorded):
    llm = ScriptedLlm(turns=[model_call("pick_color", "c1")])
    agent = build_agent(llm, session_service, recorded)

    await run(agent, [USER], run_id="run_1", state={"pending_tool_calls": ["other"], "a": 1})

    state = (await load_session(session_service)).state
    assert state["pending_tool_calls"] == ["c1"]
    assert state["a"] == 1
    await agent.close()


@pytest.mark.asyncio
async def test_only_results_of_open_calls_are_recorded(session_service, recorded):
    llm = ScriptedLlm(turns=[model_call("pick_color", "c1")])
    agent = build_agent(llm, session_service, recorded)
    await run(agent, [USER], run_id="run_1")

    await run(
        agent,
        [
            USER,
            assistant_call("c1", "pick_color", {}),
            tool_result("t1", "c1", {"color": "red"}),
            tool_result("t2", "c0", {"color": "blue"}),
        ],
        run_id="run_2",
    )

    session = await load_session(session_service)
    assert responses(session) == [("c1", "pick_color", {"color": "red"})]
    assert session.state["pending_tool_calls"] == []
    assert llm.calls == 2
    await agent.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("follow_up", [False, True])
async def test_result_sent_twice_is_recorded_once(session_service, recorded, follow_up):
    """The same result is submitted again while the first submission still runs."""
    llm = ScriptedLlm(turns=[model_call("pick_color", "c1")])
    agent = build_agent(llm, session_service, recorded)
    await run(agent, [USER], run_id="run_1")
    answered = [USER, assistant_call("c1", "pick_color", {})]
    extra = [UserMessage(id="u2", role="user", content="And now?")] if follow_up else []

    second = agent.run(
        run_input([*answered, tool_result("t2", "c1", {"color": "red"}), *extra], run_id="run_3")
    )
    events = [await anext(second)]
    await run(agent, [*answered, tool_result("t1", "c1", {"color": "red"})], run_id="run_2")
    events += [event async for event in second]

    session = await load_session(session_service)
    assert responses(session) == [("c1", "pick_color", {"color": "red"})]
    assert [events[0].type.value, events[-1].type.value] == ["RUN_STARTED", "RUN_FINISHED"]
    # The follow-up message is still answered.
    assert llm.calls == (3 if follow_up else 2)
    await agent.close()


@pytest.mark.asyncio
async def test_failed_read_before_the_start_leaves_the_result_open(
    session_service, recorded, monkeypatch
):
    llm = ScriptedLlm(turns=[model_call("pick_color", "c1")])
    agent = build_agent(llm, session_service, recorded)
    await run(agent, [USER], run_id="run_1")
    messages = [
        USER,
        assistant_call("c1", "pick_color", {}),
        tool_result("t1", "c1", {"color": "red"}),
    ]

    first = agent.run(run_input(messages, run_id="run_2"))
    events = [await anext(first)]
    with monkeypatch.context() as patch:

        async def unavailable(**kwargs):
            raise RuntimeError("backend unavailable")

        patch.setattr(agent._session_manager._session_service, "get_session", unavailable)
        events += [event async for event in first]
    assert events[-1].type.value == "RUN_ERROR"
    assert (await load_session(session_service)).state["pending_tool_calls"] == ["c1"]

    await run(agent, messages, run_id="run_3")
    session = await load_session(session_service)
    assert responses(session) == [("c1", "pick_color", {"color": "red"})]
    await agent.close()


@pytest.mark.asyncio
async def test_failed_first_read_leaves_the_result_open(session_service, recorded, monkeypatch):
    llm = ScriptedLlm(turns=[model_call("pick_color", "c1")])
    agent = build_agent(llm, session_service, recorded)
    await run(agent, [USER], run_id="run_1")
    messages = [
        USER,
        assistant_call("c1", "pick_color", {}),
        tool_result("t1", "c1", {"color": "red"}),
    ]

    with monkeypatch.context() as patch:
        get_unseen = agent._get_unseen_messages

        async def unavailable(**kwargs):
            raise RuntimeError("backend unavailable")

        async def get_unseen_then_fail(input):
            unseen = await get_unseen(input)
            patch.setattr(agent._session_manager._session_service, "get_session", unavailable)
            return unseen

        patch.setattr(agent, "_get_unseen_messages", get_unseen_then_fail)
        events = await run(agent, messages, run_id="run_2")
    assert events[-1].type.value == "RUN_ERROR"

    await run(agent, messages, run_id="run_3")
    session = await load_session(session_service)
    assert responses(session) == [("c1", "pick_color", {"color": "red"})]
    await agent.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("failing", ["write", "read"])
async def test_run_fails_when_a_call_cannot_be_recorded(
    session_service, recorded, monkeypatch, failing
):
    """The client is not handed calls whose results would be skipped later."""
    llm = ScriptedLlm(turns=[model_call("pick_color", "c1") + model_call("pick_color", "c2")])
    agent = build_agent(llm, session_service, recorded)
    manager = agent._session_manager
    set_state_value, get_session = manager.set_state_value, session_service.get_session
    recorded_calls = []
    failures = []

    def fails(kind: str) -> bool:
        """The first access of this kind after c1 is recorded fails, once."""
        if kind != failing or failures or not recorded_calls:
            return False
        failures.append(kind)
        return True

    async def set_state(**kwargs):
        if kwargs["key"] == "pending_tool_calls":
            if fails("write"):
                return False
            recorded_calls.append(list(kwargs["value"]))
        return await set_state_value(**kwargs)

    async def read(**kwargs):
        # The write of c1 reads the session as well.
        session = await get_session(**kwargs)
        if session and session.state.get("pending_tool_calls") and fails("read"):
            raise RuntimeError("backend unavailable")
        return session

    monkeypatch.setattr(manager, "set_state_value", set_state)
    monkeypatch.setattr(session_service, "get_session", read)

    events = await run(agent, [USER], run_id="run_1")

    types_seen = [event.type.value for event in events]
    assert failures == [failing]
    assert types_seen[-1] == "RUN_ERROR"
    assert events[-1].code == "PENDING_TOOL_CALLS_ERROR"
    assert "TOOL_CALL_END" not in types_seen
    assert (await load_session(session_service)).state["pending_tool_calls"] == []
    await agent.close()


async def run_with_failing_saves(agent, session_service, monkeypatch, *, saves: int):
    """Run a turn with two calls; the store accepts only the first ``saves`` list writes."""
    append_event = session_service.append_event
    writes = []

    async def append(session, event):
        if "pending_tool_calls" in event.actions.state_delta:
            writes.append(event.actions.state_delta["pending_tool_calls"])
            if len(writes) > saves:
                raise RuntimeError("backend unavailable")
        return await append_event(session, event)

    with monkeypatch.context() as patch:
        patch.setattr(session_service, "append_event", append)
        events = await run(agent, [USER], run_id="run_1")
    assert len(writes) > saves
    assert events[-1].code == "PENDING_TOOL_CALLS_ERROR"


@pytest.mark.asyncio
@pytest.mark.parametrize("answered", [False, True])
async def test_call_left_by_a_failed_save_is_not_open(
    session_service, recorded, monkeypatch, answered
):
    """Saving c2 fails, and so does removing c1."""
    llm = ScriptedLlm(turns=[model_call("pick_color", "c1") + model_call("pick_color", "c2")])
    agent = build_agent(llm, session_service, recorded)
    await run_with_failing_saves(agent, session_service, monkeypatch, saves=1)
    answer = [
        assistant_call("c1", "pick_color", {}),
        tool_result("t1", "c1", {"color": "red"}),
    ]

    events = await run(agent, [USER, *(answer if answered else [])], run_id="run_2")

    session = await load_session(session_service)
    assert session.state["pending_tool_calls"] == []
    assert responses(session) == []
    assert events[-1].type.value == "RUN_ERROR"
    assert llm.calls == 1
    await agent.close()


@pytest.mark.asyncio
async def test_resend_after_a_failed_save_is_an_error(session_service, recorded, monkeypatch):
    llm = ScriptedLlm(turns=[model_call("pick_color", "c1") + model_call("pick_color", "c2")])
    agent = build_agent(llm, session_service, recorded)
    await run_with_failing_saves(agent, session_service, monkeypatch, saves=0)

    for run_id in ("run_2", "run_3"):
        events = await run(agent, [USER], run_id=run_id)
        assert [event.type.value for event in events] == ["RUN_STARTED", "RUN_ERROR"]
        assert events[-1].code == "PENDING_TOOL_CALLS_ERROR"
    assert llm.calls == 1

    # A new message starts a turn of its own; after it, a resend has nothing to do.
    follow_up = [USER, UserMessage(id="u2", role="user", content="Try again")]
    for run_id in ("run_4", "run_5"):
        events = await run(agent, follow_up, run_id=run_id)
        assert events[-1].type.value == "RUN_FINISHED"
        assert llm.calls == 2
    await agent.close()


@pytest.mark.asyncio
async def test_confirmation_left_by_a_failed_save_does_not_block_the_thread(
    session_service, recorded, monkeypatch
):
    """Saving the second confirmation fails, and so does removing the first."""
    llm = ScriptedLlm(
        turns=[model_call("record_note", text="a") + model_call("record_note", text="b")]
    )
    agent = build_agent(
        llm, session_service, recorded, approval=True, emit_interrupt_outcome=True
    )
    await run_with_failing_saves(agent, session_service, monkeypatch, saves=1)
    assert len((await load_session(session_service)).state["pending_tool_calls"]) == 1
    follow_up = [USER, UserMessage(id="u2", role="user", content="Try again")]

    with monkeypatch.context() as patch:

        async def unavailable(**kwargs):
            raise RuntimeError("backend unavailable")

        patch.setattr(session_service, "get_session", unavailable)
        events = await run(agent, follow_up, run_id="run_2")
    assert events[-1].code == "SESSION_LOOKUP_ERROR"

    events = await run(agent, follow_up, run_id="run_3")
    assert getattr(events[-1], "code", None) is None
    assert events[-1].type.value == "RUN_FINISHED"
    assert (await load_session(session_service)).state["pending_tool_calls"] == []
    assert recorded == []
    assert llm.calls == 2
    await agent.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("failing_writes", [{2, 3}, {2, 3, 4}])
async def test_waiting_run_clears_the_calls_of_a_failed_save(
    session_service, recorded, monkeypatch, failing_writes
):
    """The second run passes its first check, then waits until the save has failed."""
    llm = ScriptedLlm(turns=[model_call("pick_color", "c1") + model_call("pick_color", "c2")])
    agent = build_agent(llm, session_service, recorded)
    append_event = session_service.append_event
    saving, release = asyncio.Event(), asyncio.Event()
    writes = 0

    async def append(session, event):
        nonlocal writes
        if "pending_tool_calls" in event.actions.state_delta:
            writes += 1
            if writes == 2:
                saving.set()
                await release.wait()
            if writes in failing_writes:
                raise RuntimeError("backend unavailable")
        return await append_event(session, event)

    monkeypatch.setattr(session_service, "append_event", append)
    follow_up = [USER, UserMessage(id="u2", role="user", content="Try again")]

    first = asyncio.create_task(run(agent, [USER], run_id="run_1"))
    await saving.wait()
    events = []

    async def second_run():
        async for event in agent.run(run_input(follow_up, run_id="run_2")):
            events.append(event)

    second = asyncio.create_task(second_run())
    await asyncio.sleep(0.05)
    assert [event.type.value for event in events] == ["RUN_STARTED"]
    assert not second.done()
    assert llm.calls == 1
    release.set()
    assert (await first)[-1].code == "PENDING_TOOL_CALLS_ERROR"
    await second

    if 4 in failing_writes:
        assert [event.type.value for event in events] == ["RUN_STARTED", "RUN_ERROR"]
        assert events[-1].code == "PENDING_TOOL_CALLS_ERROR"
        assert llm.calls == 1
        events = await run(agent, follow_up, run_id="run_3")
    assert events[-1].type.value == "RUN_FINISHED"
    assert (await load_session(session_service)).state["pending_tool_calls"] == []
    assert llm.calls == 2
    await agent.close()


@pytest.mark.asyncio
async def test_adk_request_names_are_not_offered_to_the_model(session_service, recorded):
    llm = ScriptedLlm()
    agent = build_agent(llm, session_service, recorded)
    names = [
        "adk_request_confirmation",
        "adk_request_credential",
        "adk_request_input",
        "confirm_changes",
        "pick_color",
    ]

    events = await run(
        agent, [USER], run_id="run_1", tools=[client_tool(name) for name in names]
    )

    assert llm.offered == [["confirm_changes", "pick_color", "record_note"]]
    assert events[-1].type.value == "RUN_FINISHED"
    await agent.close()


@pytest.mark.asyncio
async def test_adk_request_names_are_not_offered_with_a_prefix():
    toolset = ClientProxyToolset(
        ag_ui_tools=[client_tool("request_input"), client_tool("pick_color")],
        event_queue=asyncio.Queue(),
        tool_name_prefix="adk",
    )

    assert [tool.name for tool in await toolset.get_tools_with_prefix()] == ["adk_pick_color"]
