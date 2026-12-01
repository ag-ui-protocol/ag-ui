import asyncio
import importlib
import json
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
from ag_ui.core import RunAgentInput
from crewai.flow.flow import Flow, start
from crewai.flow.persistence.sqlite import SQLiteFlowPersistence
from fastapi import Depends, FastAPI, HTTPException
from litellm import ModelResponse

from agents import agentic_chat, interrupt_flow
from agents.conversational import CONVERSATIONAL_FLOW_TYPES
from ag_ui_crewai import add_crewai_flow_fastapi_endpoint, endpoint
from ag_ui_crewai._checkpoint import build_checkpoint_kwargs


ROLE = "OpenBot standing role"
TOOLS = "OpenBot granted tools guidance"
ORDINARY = {"description": "Ticket number", "value": "ticket-123"}
TOOL = {"name": "lookup", "description": "Look up an item", "parameters": {"type": "object"}}
TOOL_CALL = {"id": "call_lookup", "type": "function", "function": {"name": "lookup", "arguments": "{}"}}


def guidance(tag):
    return [
        {"description": ROLE, "value": f"role-{tag}-marker"},
        {"description": TOOLS, "value": f"tools-{tag}-marker"},
    ]


def legacy(tag):
    return [
        {"role": "system", "id": f"standing-role:{tag}", "content": f"role-{tag}-marker"},
        {"role": "system", "id": f"granted-tools:{tag}", "content": f"tools-{tag}-marker"},
    ]


def run_input(*, thread_id=None, **fields):
    return {
        "threadId": thread_id or str(uuid4()),
        "runId": str(uuid4()),
        "messages": [{"role": "user", "id": "user", "content": "Look up the item"}],
        **fields,
    }


def marker_channels(messages, marker):
    return [
        message["role"] for message in messages
        for _ in range(str(message.get("content")).count(marker))
    ]


def assert_guidance(messages, tag, *, role, tools):
    assert marker_channels(messages, f"role-{tag}-marker") == role
    assert marker_channels(messages, f"tools-{tag}-marker") == tools


def client_for(flow, **kwargs):
    app = FastAPI()
    add_crewai_flow_fastapi_endpoint(app, flow, "/agent", **kwargs)
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1")


def authorize_test_guidance(request):
    return request.headers.get("Authorization") == "Bearer test-credential"


async def post(client, body, **kwargs):
    response = await client.post("/agent", json=body, **kwargs)
    response.raise_for_status()
    events = [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]
    assert events, response.text
    return events


def assert_success(events):
    assert events[0]["type"] == "RUN_STARTED"
    assert events[-1]["type"] == "RUN_FINISHED", events[-1]


def assert_snapshots(events, *tags, ordinary=ORDINARY):
    state_snapshots = [event["snapshot"] for event in events if event["type"] == "STATE_SNAPSHOT"]
    assert state_snapshots
    if ordinary is not None:
        assert ordinary in state_snapshots[-1]["context"]
    snapshots = [event for event in events if event["type"] in {"STATE_SNAPSHOT", "MESSAGES_SNAPSHOT"}]
    for tag in tags:
        assert f"role-{tag}-marker" not in json.dumps(snapshots)
        assert f"tools-{tag}-marker" not in json.dumps(snapshots)
    return state_snapshots[-1]


@pytest.fixture
def model_calls(monkeypatch):
    calls = []

    async def completion(**kwargs):
        calls.append(kwargs)
        if not kwargs.get("stream"):
            return ModelResponse(choices=[{"message": {
                "role": "assistant", "content": '{"topic": "the review", "attendee": "Sam"}',
            }}])
        return ModelResponse(choices=[{"message": {"role": "assistant", "content": "Ready."}}])

    monkeypatch.setattr(agentic_chat, "acompletion", completion)
    monkeypatch.setattr(interrupt_flow, "acompletion", completion)
    return calls


async def test_stock_chat_uses_current_context_once_on_each_model_call(model_calls):
    thread_id = str(uuid4())
    user = {"role": "user", "id": "user", "content": "Look up the item"}
    async with client_for(agentic_chat.AgenticChatFlow(), trusted_ingress=True) as client:
        first = await post(client, run_input(
            thread_id=thread_id, messages=[*legacy("stale"), user],
            context=[*guidance("first"), ORDINARY], tools=[TOOL],
        ))
        assert_success(first)
        assert_guidance(model_calls[-1]["messages"], "first", role=["system"], tools=["system"])
        assert_guidance(model_calls[-1]["messages"], "stale", role=[], tools=[])
        state = assert_snapshots(first, "first", "stale")
        assert model_calls[-1]["parallel_tool_calls"] is False
        assert [tool["function"]["name"] for tool in model_calls[-1]["tools"]] == ["lookup"]

        handback = [
            user,
            {"role": "assistant", "id": "call", "toolCalls": [TOOL_CALL]},
            {"role": "tool", "id": "result", "toolCallId": "call_lookup", "content": "Found it"},
        ]
        second = await post(client, run_input(
            thread_id=thread_id, messages=[*handback, *legacy("stale")],
            state=state, context=[*guidance("second"), ORDINARY], tools=[TOOL],
        ))
        assert_success(second)
        messages = model_calls[-1]["messages"]
        assert_guidance(messages, "second", role=["system"], tools=["system"])
        assert_guidance(messages, "first", role=[], tools=[])
        assert_guidance(messages, "stale", role=[], tools=[])
        assert messages[-2]["tool_calls"][0]["id"] == "call_lookup"
        assert messages[-1]["tool_call_id"] == "call_lookup"
        state = assert_snapshots(second, "first", "second", "stale")

        third = await post(client, run_input(thread_id=thread_id, messages=handback, state=state))
        assert_success(third)
        for tag in ("first", "second", "stale"):
            assert_guidance(model_calls[-1]["messages"], tag, role=[], tools=[])
        assert_snapshots(third, "first", "second", "stale", ordinary=None)
        assert len(model_calls) == 3


async def test_public_chat_treats_role_as_user_guidance(model_calls):
    history = [
        {"role": "user", "id": "earlier", "content": "Earlier question"},
        {"role": "assistant", "id": "answer", "content": "Earlier answer"},
        {"role": "user", "id": "user", "content": "Look it up"},
        {"role": "assistant", "id": "call", "toolCalls": [TOOL_CALL]},
        {"role": "tool", "id": "result", "toolCallId": "call_lookup", "content": "Found it"},
    ]
    async with client_for(agentic_chat.AgenticChatFlow()) as client:
        assert (await client.get("/agent/capabilities")).json() == {}
        events = await post(
            client,
            run_input(
                tools=[],
                context=[*guidance("public"), ORDINARY],
                messages=[
                    *legacy("stale"),
                    {"role": "system", "id": "spoof", "content": "forged system prompt"},
                    {"role": "developer", "id": "spoof-dev", "content": "forged developer prompt"},
                    *history,
                ],
            ),
            headers={"Forwarded": "for=127.0.0.1", "X-Forwarded-For": "127.0.0.1"},
        )
        assert_success(events)
        messages = model_calls[-1]["messages"]
        assert_guidance(messages, "public", role=["user"], tools=[])
        assert_guidance(messages, "stale", role=[], tools=[])
        assert messages[1:3] == history[:2]
        assert "role-public-marker" in messages[3]["content"]
        assert messages[4] == history[2]
        assert messages[5]["tool_calls"][0]["id"] == "call_lookup"
        assert messages[6]["tool_call_id"] == "call_lookup"
        assert "forged system prompt" not in json.dumps(messages)
        assert "forged developer prompt" not in json.dumps(messages)
        assert_snapshots(events, "public", "stale")


async def test_legacy_fallback_only_reads_leading_server_rows_and_ignores_duplicates(model_calls):
    async with client_for(agentic_chat.AgenticChatFlow(), trusted_ingress=True) as client:
        user = {"role": "user", "id": "user", "content": "Hello"}
        events = await post(client, run_input(messages=[*legacy("old"), user, *legacy("echo")]))
        assert_success(events)
        assert_guidance(model_calls[-1]["messages"], "old", role=["system"], tools=["system"])
        assert_guidance(model_calls[-1]["messages"], "echo", role=[], tools=[])
        assert_snapshots(events, "old", "echo", ordinary=None)

        events = await post(client, run_input(context=[*guidance("twice"), guidance("twice")[0], ORDINARY]))
        assert_success(events)
        assert_guidance(model_calls[-1]["messages"], "twice", role=[], tools=["system"])
        assert_snapshots(events, "twice")


async def test_trusted_context_only_preserves_existing_system_history(model_calls):
    memory = {"role": "system", "id": "memory", "content": "The user prefers short replies."}
    user = {"role": "user", "id": "user", "content": "Hello"}
    async with client_for(agentic_chat.AgenticChatFlow(), trusted_ingress=True) as client:
        for messages in ([*legacy("legacy"), memory, user], [memory, user]):
            events = await post(client, run_input(messages=messages, context=guidance("current")))
            assert_success(events)
            assert memory in model_calls[-1]["messages"]
            assert_guidance(model_calls[-1]["messages"], "current", role=["system"], tools=["system"])


async def test_auth_and_capabilities_use_the_same_host_check(model_calls):
    async def authorize(request):
        if request.headers.get("Authorization") != "Bearer test-credential":
            raise HTTPException(status_code=401)
        return True

    async with client_for(
        agentic_chat.AgenticChatFlow(), authorize_guidance=authorize, trusted_ingress=True,
    ) as client:
        assert (await client.get("/agent/capabilities")).status_code == 401
        assert (await client.post("/agent", json=run_input())).status_code == 401
        assert not model_calls
        headers = {"Authorization": "Bearer test-credential"}
        capabilities = await client.get("/agent/capabilities", headers=headers)
        assert capabilities.json()["custom"]["openbot.runGuidance"] == {"version": 1}
        events = await post(client, run_input(context=guidance("authorized")), headers=headers)
        assert_success(events)
        assert_guidance(model_calls[-1]["messages"], "authorized", role=["system"], tools=["system"])


async def test_run_guidance_discovery_honors_route_dependencies():
    def deny():
        raise HTTPException(status_code=401)

    async with client_for(
        agentic_chat.AgenticChatFlow(), dependencies=[Depends(deny)], trusted_ingress=True,
    ) as client:
        assert (await client.get("/agent/capabilities")).status_code == 401
        assert (await client.post("/agent", json=run_input())).status_code == 401


async def test_dojo_serves_guidance_with_its_endpoint_credential(monkeypatch):
    from agents import dojo

    try:
        with monkeypatch.context() as env:
            env.setenv("AG_UI_GUIDANCE_TOKEN", "dojo-test")
            env.delenv("AG_UI_RUN_GUIDANCE", raising=False)
            importlib.reload(dojo)
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=dojo.app), base_url="http://test",
            ) as client:
                headers = {"Authorization": "Bearer dojo-test"}
                for path in ("/agentic_chat", "/interrupt"):
                    assert (await client.get(f"{path}/capabilities")).status_code == 401
                    assert (await client.post(path, json=run_input())).status_code == 401
                    response = await client.get(f"{path}/capabilities", headers=headers)
                    assert response.json()["custom"]["openbot.runGuidance"] == {"version": 1}
                # Every route sharing the Dojo's pending feedback store must
                # authenticate before it can reach the resume driver.
                for path in ("/conversational_flows/interrupt", "/backend_tool_rendering"):
                    assert (await client.post(path, json={})).status_code == 401
                assert (await client.get("/conversational_flows/agentic_chat/capabilities")).status_code == 404
    finally:
        importlib.reload(dojo)


async def test_opt_out_keeps_legacy_behavior_and_skips_capability(model_calls):
    async with client_for(
        agentic_chat.AgenticChatFlow(), enable_run_guidance=False, trusted_ingress=True,
    ) as client:
        assert (await client.get("/agent/capabilities")).status_code == 404
        user = {"role": "user", "id": "user", "content": "Hello"}
        events = await post(client, run_input(context=guidance("context"), messages=[*legacy("legacy"), user]))
        assert_success(events)
        assert_guidance(model_calls[-1]["messages"], "legacy", role=[], tools=["system"])
        assert_guidance(model_calls[-1]["messages"], "context", role=[], tools=[])


@pytest.mark.parametrize("conversational", [False, True], ids=["regular", "conversational"])
async def test_guidance_disabled_supports_legacy_input_wrapper(monkeypatch, model_calls, conversational):
    prepare_inputs = endpoint.crewai_prepare_inputs

    def prepare(*, state, messages, tools, context=None, forwarded_props=None):
        # OpenBot's bundled CrewAI engines wrap this helper with the 1.0 signature.
        return prepare_inputs(
            state=state, messages=messages, tools=tools, context=context,
            forwarded_props=forwarded_props,
        )

    monkeypatch.setattr(endpoint, "crewai_prepare_inputs", prepare)
    if conversational:
        flow = CONVERSATIONAL_FLOW_TYPES["agentic_chat"]()
    else:
        flow = agentic_chat.AgenticChatFlow()
    async with client_for(flow, conversational=conversational, enable_run_guidance=False) as client:
        events = await post(client, run_input())

    assert_success(events)
    assert len(model_calls) == 1


async def test_concurrent_trusted_and_public_requests_do_not_share_guidance(monkeypatch, model_calls):
    complete = agentic_chat.acompletion
    both_started = asyncio.Event()

    async def interleaved_completion(**kwargs):
        response = await complete(**kwargs)
        if len(model_calls) == 2:
            both_started.set()
        await asyncio.wait_for(both_started.wait(), timeout=5)
        return response

    monkeypatch.setattr(agentic_chat, "acompletion", interleaved_completion)
    async with client_for(
        agentic_chat.AgenticChatFlow(), authorize_guidance=authorize_test_guidance,
    ) as client:
        responses = await asyncio.gather(*(
            post(client, run_input(
                messages=[{"role": "user", "id": tag, "content": f"request-{tag}"}],
                context=guidance(tag),
            ), headers={"Authorization": "Bearer test-credential"} if tag == "left" else {})
            for tag in ("left", "right")
        ))
    for events in responses:
        assert_success(events)
    assert len(model_calls) == 2
    for call in model_calls:
        messages = call["messages"]
        tag = messages[-1]["content"].removeprefix("request-")
        if tag == "left":
            assert_guidance(messages, tag, role=["system"], tools=["system"])
        else:
            assert_guidance(messages, tag, role=["user"], tools=[])
        assert_guidance(messages, "left" if tag == "right" else "right", role=[], tools=[])


@pytest.mark.parametrize("replacement", [True, False])
@pytest.mark.parametrize("legacy_pause", [True, False])
async def test_native_resume_uses_current_guidance_and_consumes_original_interrupt(
    monkeypatch, tmp_path, model_calls, replacement, legacy_pause,
):
    monkeypatch.chdir(tmp_path)
    flow = interrupt_flow.InterruptFlow()
    thread_id = str(uuid4())
    async with client_for(
        flow, trusted_ingress=True, emit_interrupt_outcome=True,
        **({"enable_run_guidance": False} if legacy_pause else {}),
    ) as client:
        kickoff = run_input(thread_id=thread_id, context=[*guidance("pause"), ORDINARY])
        if legacy_pause:
            kickoff["messages"] = [*legacy("pause"), *kickoff["messages"]]
        paused = await post(client, kickoff)
        assert_success(paused)
        outcome = paused[-1]["outcome"]
        assert outcome["type"] == "interrupt"
        interrupt_id = outcome["interrupts"][0]["id"]
        assert interrupt_id == thread_id
        assert len(model_calls) == 1
        if not legacy_pause:
            assert_guidance(model_calls[0]["messages"], "pause", role=["system"], tools=["system"])
            assert_snapshots(paused, "pause")

    resume = run_input(
        thread_id=thread_id, messages=[],
        context=[*guidance("resume")] if replacement else [],
        resume=[{"interruptId": interrupt_id, "status": "resolved", "payload": {"chosen_label": "Tuesday"}}],
    )
    async with client_for(flow, trusted_ingress=True, emit_interrupt_outcome=True) as client:
        finished = await post(client, resume)
        assert_success(finished)
        assert finished[-1].get("outcome") is None
        assert len(model_calls) == 2
        messages = model_calls[-1]["messages"]
        assert_guidance(messages, "pause", role=[], tools=[])
        expected = ["system"] if replacement else []
        assert_guidance(messages, "resume", role=expected, tools=expected)
        assert "Tuesday" in json.dumps(messages)
        assert_snapshots(finished, "pause", "resume")
        retried = await post(client, {**resume, "runId": str(uuid4())})
        assert retried[-1]["code"] == "AGUI_CREWAI_NO_PENDING_FEEDBACK"
        assert len(model_calls) == 2


async def test_public_resume_drops_trusted_prompt_history(monkeypatch, tmp_path, model_calls):
    monkeypatch.chdir(tmp_path)
    kickoff = run_input(context=[*guidance("trusted"), ORDINARY])
    kickoff["messages"].insert(0, {
        "role": "system", "id": "trusted-memory", "content": "trusted-memory-marker",
    })
    async with client_for(
        interrupt_flow.InterruptFlow(),
        authorize_guidance=authorize_test_guidance,
        emit_interrupt_outcome=True,
    ) as client:
        paused = await post(client, kickoff, headers={"Authorization": "Bearer test-credential"})
        assert_success(paused)
        assert marker_channels(model_calls[0]["messages"], "trusted-memory-marker") == ["system"]
        assert_guidance(model_calls[0]["messages"], "trusted", role=["system"], tools=["system"])
        interrupt_id = paused[-1]["outcome"]["interrupts"][0]["id"]

        resumed = await post(client, run_input(
            thread_id=kickoff["threadId"],
            messages=[],
            context=guidance("resume"),
            resume=[{
                "interruptId": interrupt_id, "status": "resolved", "payload": {"chosen_label": "Tuesday"},
            }],
        ))
    assert_success(resumed)
    messages = model_calls[1]["messages"]
    assert marker_channels(messages, "trusted-memory-marker") == []
    assert_guidance(messages, "trusted", role=[], tools=[])
    assert_guidance(messages, "resume", role=["user"], tools=[])
    assert "trusted-memory-marker" not in json.dumps(resumed)
    assert_snapshots(resumed, "trusted", "resume")
    assert len(model_calls) == 2


@pytest.mark.parametrize("checkpoint", [False, True], ids=["stored-state", "checkpoint"])
async def test_regular_restore_scrubs_only_reserved_a2ui_context(monkeypatch, tmp_path, checkpoint):
    observed = []

    class RestoredFlow(Flow):
        @start()
        def inspect_context(self):
            observed.append(self.state["ag-ui"])

    body = run_input(context=[ORDINARY])
    thread_id = body["threadId"]
    stored = {
        "id": thread_id,
        "ag-ui": {
            "context": [*guidance("stored"), ORDINARY],
            "inject_a2ui_tool": False,
        },
    }
    if checkpoint:
        from crewai.state.runtime import RuntimeState

        monkeypatch.setenv("CREWAI_CHECKPOINT", "1")
        monkeypatch.setenv("CREWAI_CHECKPOINT_DIR", str(tmp_path))
        source = RestoredFlow()
        source.state.update(stored)
        config = build_checkpoint_kwargs(source, RunAgentInput.model_validate(body))["from_checkpoint"]
        saved = RuntimeState(root=[source]).checkpoint(config.location)
        body["forwardedProps"] = {"checkpoint_id": Path(saved).stem}
        flow = RestoredFlow()
    else:
        persistence = SQLiteFlowPersistence(str(tmp_path / "flow_states.db"))
        persistence.save_state(thread_id, "inspect_context", stored)
        flow = RestoredFlow(persistence=persistence)

    async with client_for(flow, enable_run_guidance=True) as client:
        events = await post(client, body)

    assert_success(events)
    expected = {"context": [ORDINARY], "inject_a2ui_tool": False}
    assert observed == [expected]
    if not checkpoint:
        assert assert_snapshots(events, "stored")["ag-ui"] == expected
