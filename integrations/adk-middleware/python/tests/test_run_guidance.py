"""Verify OpenBot guidance at the ADK model and HTTP boundaries."""

import asyncio
import json
import runpy
from pathlib import Path

import pytest
from ag_ui.core import (
    Context,
    EventType,
    ResumeEntry,
    SystemMessage,
    Tool,
    ToolMessage,
    UserMessage,
)
from google.adk.agents import LlmAgent, RunConfig
from google.adk.apps import App, ResumabilityConfig
from google.adk.sessions import InMemorySessionService
from google.genai import types
from httpx import ASGITransport, AsyncClient
from pydantic import Field

from ag_ui_adk import ADKAgent, AGUIToolset, add_adk_fastapi_endpoint, create_adk_app
from ag_ui_adk.session_manager import CONTEXT_STATE_KEY, SessionManager
from tests.hitl_helpers import (
    RC_TOOL_NAME,
    ConfirmationTool,
    ScriptedLlm,
    content_text,
    run_finished,
    run_input,
    tool_call,
)

ROLE = "OpenBot standing role"
TOOLS = "OpenBot granted tools guidance"
POLICY = "Keep the host's instructions."
STOCK_EXAMPLE = (
    Path(__file__).resolve().parents[1] / "examples/server/api/agentic_chat.py"
)


class RecordingLlm(ScriptedLlm):
    requests: list[dict] = Field(default_factory=list)

    async def generate_content_async(self, llm_request, stream=False):
        self.requests.append(llm_request.model_dump(mode="json"))
        async for response in super().generate_content_async(llm_request, stream):
            yield response


@pytest.fixture(autouse=True)
def reset_sessions():
    SessionManager.reset_instance()
    yield
    SessionManager.reset_instance()


def make_agent(
    model, *, enabled=True, tools=None, before_model_callback=None, **kwargs
):
    return ADKAgent.from_app(
        App(
            name="guidance_demo",
            root_agent=LlmAgent(
                name="demo",
                model=model,
                instruction=POLICY,
                tools=tools or [],
                before_model_callback=before_model_callback,
            ),
            resumability_config=ResumabilityConfig(is_resumable=True),
        ),
        user_id="tester",
        session_service=InMemorySessionService(),
        enable_run_guidance=enabled,
        **kwargs,
    )


def turn(run_id, *messages, thread="thread", context=(), **kwargs):
    return run_input(thread, run_id, list(messages), **kwargs).model_copy(
        update={
            "context": [Context(description=key, value=value) for key, value in context]
        }
    )


def user(id_):
    return UserMessage(id=id_, content=f"User request {id_}")


async def collect(agent, request, *, trusted=True):
    events = [event async for event in agent.run(request, trusted_guidance=trusted)]
    run_finished(events)
    return events


def instructions(model, index=-1):
    return model.requests[index]["config"]["system_instruction"]


@pytest.mark.asyncio
async def test_replaces_and_clears_guidance_without_persisting_it():
    model = RecordingLlm(model="scripted")
    agent = make_agent(model, emit_messages_snapshot=True)
    old = SystemMessage(id="standing-role:bot", content="legacy-role")
    legacy_tools = SystemMessage(id="granted-tools:bot", content="legacy-tools")

    first = await collect(
        agent,
        turn(
            "first",
            old,
            legacy_tools,
            user("first"),
            context=[
                (ROLE, "role-one"),
                (TOOLS, "tools-one"),
                ("ordinary", "keep-context"),
            ],
        ),
    )
    assert instructions(model).startswith(POLICY)
    assert instructions(model).count("role-one") == 1
    assert instructions(model).count("tools-one") == 1
    assert "legacy-" not in json.dumps(model.requests[-1])
    assert "keep-context" in "".join(event.model_dump_json() for event in first)
    assert "role-one" not in "".join(event.model_dump_json() for event in first)
    assert "tools-one" not in "".join(event.model_dump_json() for event in first)

    await collect(
        agent,
        turn("replace", user("first"), user("replace"), context=[(ROLE, "role-two")]),
    )
    assert instructions(model).count("role-two") == 1
    assert "role-one" not in json.dumps(model.requests[-1])
    assert "tools-one" not in json.dumps(model.requests[-1])

    await collect(agent, turn("clear", user("first"), old, legacy_tools, user("clear")))
    assert instructions(model).startswith(POLICY)
    assert "Follow this application guidance" not in instructions(model)
    assert "role-two" not in json.dumps(model.requests[-1])
    assert "legacy-" not in json.dumps(model.requests[-1])


@pytest.mark.asyncio
@pytest.mark.parametrize("preceded_by_system", [False, True])
async def test_legacy_guidance_requires_leading_tagged_rows(preceded_by_system):
    model = RecordingLlm(model="scripted")
    agent = make_agent(model)
    messages = [
        SystemMessage(id="standing-role:bot", content="legacy-role"),
        SystemMessage(id="granted-tools:bot", content="legacy-tools"),
    ]
    if preceded_by_system:
        messages.insert(0, SystemMessage(id="ordinary", content="host-instruction"))
    await collect(agent, turn("legacy", *messages, user("legacy")))

    assert instructions(model).count("legacy-role") == int(not preceded_by_system)
    assert instructions(model).count("legacy-tools") == int(not preceded_by_system)
    assert instructions(model).count("host-instruction") == int(preceded_by_system)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "continuation", ["plain_handback", "app_handback", "native_resume"]
)
@pytest.mark.parametrize("trusted_resume", [False, True])
async def test_continuation_uses_its_own_guidance(continuation, trusted_resume):
    native_resume = continuation == "native_resume"
    if native_resume:
        confirmation = ConfirmationTool()
        name = RC_TOOL_NAME
        first_call = {"name": "dangerous_action", "args": {"target": "sample"}}
        agent_tools = [confirmation.fn]
        client_tools = []
    else:
        name = "lookup_sample"
        first_call = {"name": name, "args": {}}
        agent_tools = [AGUIToolset()]
        client_tools = [
            Tool(
                name=name,
                description="Look up a sample",
                parameters={"type": "object", "properties": {}},
            )
        ]
    model = RecordingLlm(model="scripted", first_call=first_call)
    if continuation == "plain_handback":
        agent = ADKAgent(
            LlmAgent(name="demo", model=model, instruction=POLICY, tools=agent_tools),
            app_name="guidance_demo",
            user_id="tester",
            session_service=InMemorySessionService(),
            enable_run_guidance=True,
        )
    else:
        agent = make_agent(
            model, tools=agent_tools, emit_interrupt_outcome=native_resume
        )
    first = await collect(
        agent,
        turn(
            "first", user("first"), context=[(ROLE, "before-pause")], tools=client_tools
        ),
    )
    call_id, _ = tool_call(first, name)
    assert call_id
    assert instructions(model).count("before-pause") == 1

    if native_resume:
        answer = turn(
            "answer",
            user("first"),
            context=[(ROLE, "after-pause"), (TOOLS, "current-tools")],
            resume=[
                ResumeEntry(
                    interrupt_id=call_id, status="resolved", payload={"confirmed": True}
                )
            ],
        )
    else:
        result = ToolMessage(
            id="result", tool_call_id=call_id, content='{"value":"sample-result"}'
        )
        answer = turn(
            "answer",
            user("first"),
            result,
            context=[(ROLE, "after-pause"), (TOOLS, "current-tools")],
            tools=client_tools,
        )
    await collect(agent, answer, trusted=trusted_resume)

    assert len(model.requests) == 2
    assert instructions(model).count("after-pause") == int(trusted_resume)
    assert instructions(model).count("current-tools") == int(trusted_resume)
    assert json.dumps(model.requests[-1]).count("after-pause") == 1
    assert json.dumps(model.requests[-1]).count("current-tools") == int(trusted_resume)
    assert "before-pause" not in json.dumps(model.requests[-1])
    if native_resume:
        assert confirmation.executed == 1
        repeated = answer.model_copy(update={"run_id": "repeat"})
        replay_events = [
            event async for event in agent.run(repeated, trusted_guidance=True)
        ]
        assert replay_events[-1].type == EventType.RUN_ERROR
        assert replay_events[-1].code == "UNKNOWN_INTERRUPT"
        assert confirmation.executed == 1
        assert len(model.requests) == 2
    else:
        assert json.dumps(model.requests[-1]).count("sample-result") == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("replace_ordinary_context", [False, True])
async def test_failed_legacy_guidance_cleanup_keeps_approval_retryable(
    monkeypatch, replace_ordinary_context
):
    confirmation = ConfirmationTool()
    model = RecordingLlm(
        model="scripted",
        first_call={"name": "dangerous_action", "args": {"target": "sample"}},
    )
    agent = make_agent(model, tools=[confirmation.fn], emit_interrupt_outcome=True)
    first = await collect(agent, turn("first", user("first")))
    call_id, _ = tool_call(first, RC_TOOL_NAME)
    assert call_id

    manager = agent._session_manager
    session = agent._get_session_metadata("thread", "tester", app_name="guidance_demo")
    assert session is not None
    previous = {"description": "ordinary", "value": "previous context"}
    assert await manager.update_session_state(
        *session,
        {CONTEXT_STATE_KEY: [previous, {"description": ROLE, "value": "old role"}]},
    )

    incoming = [("ordinary", "new context")] if replace_ordinary_context else []
    answer = turn(
        "answer",
        user("first"),
        context=incoming,
        resume=[
            ResumeEntry(
                interrupt_id=call_id, status="resolved", payload={"confirmed": True}
            )
        ],
    )
    update = manager.update_session_state

    async def fail_cleanup(session_id, app_name, user_id, state_updates):
        if CONTEXT_STATE_KEY in state_updates:
            return False
        return await update(session_id, app_name, user_id, state_updates)

    with monkeypatch.context() as patch:
        patch.setattr(manager, "update_session_state", fail_cleanup)
        rejected = [event async for event in agent.run(answer, trusted_guidance=True)]

    assert [event.type for event in rejected] == [
        EventType.RUN_STARTED,
        EventType.RUN_ERROR,
    ]
    assert rejected[-1].code == "SESSION_STATE_UPDATE_ERROR"
    assert confirmation.executed == 0
    assert len(model.requests) == 1

    retry = answer.model_copy(update={"run_id": "retry"})
    await collect(agent, retry)
    assert confirmation.executed == 1
    assert len(model.requests) == 2
    expected = (
        {"description": "ordinary", "value": "new context"} if incoming else previous
    )
    assert (await manager.get_session_state(*session))[CONTEXT_STATE_KEY] == [expected]


@pytest.mark.asyncio
async def test_streamed_snapshot_filters_reserved_context_from_stale_state(monkeypatch):
    model = RecordingLlm(model="scripted")
    agent = make_agent(model)
    manager = agent._session_manager
    read_state = manager.get_session_state
    ordinary = {"description": "ordinary", "value": "keep context"}

    async def stale_read(*args, **kwargs):
        state = await read_state(*args, **kwargs)
        if model.requests:
            return {
                **state,
                CONTEXT_STATE_KEY: [
                    ordinary,
                    {"description": TOOLS, "value": "old tools"},
                ],
            }
        return state

    monkeypatch.setattr(manager, "get_session_state", stale_read)
    events = await collect(agent, turn("first", user("first")))
    snapshots = [
        event.snapshot for event in events if event.type == EventType.STATE_SNAPSHOT
    ]
    assert snapshots
    assert all(snapshot[CONTEXT_STATE_KEY] == [ordinary] for snapshot in snapshots)


@pytest.mark.asyncio
async def test_endpoint_authorizes_each_request_and_preserves_other_capabilities():
    model = RecordingLlm(model="scripted")
    agent = make_agent(model, capabilities={"custom": {"other": True}})

    async def authorize(request):
        return request.headers.get("authorization") == "Bearer test-credential"

    app = create_adk_app(agent, authorize_guidance=authorize, trusted_ingress=True)
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as client:
        capabilities = await client.get("/capabilities")
        assert capabilities.json()["custom"] == {
            "openbot.runGuidance": {"version": 1},
            "other": True,
        }
        for i, headers in enumerate(
            (
                {"authorization": "Bearer test-credential"},
                {"x-forwarded-for": "127.0.0.1"},
            )
        ):
            request = turn(
                str(i),
                SystemMessage(id="client-message", content="client-system-text"),
                user(str(i)),
                context=[(ROLE, "role-marker"), (TOOLS, "tool-marker")],
            )
            response = await client.post(
                "/",
                content=request.model_dump_json(by_alias=True),
                headers={"Content-Type": "application/json", **headers},
            )
            assert response.status_code == 200
            assert '"type":"RUN_FINISHED"' in response.text

    assert instructions(model, 0).count("role-marker") == 1
    assert instructions(model, 0).count("tool-marker") == 1
    assert instructions(model).startswith(POLICY)
    assert "role-marker" not in instructions(model)
    assert "client-system-text" not in json.dumps(model.requests[-1])
    assert "tool-marker" not in json.dumps(model.requests[-1])
    assert json.dumps(model.requests[-1]).count("role-marker") == 1
    assert content_text(model.last_contents[-1]).endswith(
        "Application-provided role: role-marker"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("explicit_null", [False, True])
async def test_http_omitted_or_null_context_clears_guidance(explicit_null):
    model = RecordingLlm(model="scripted")
    agent = make_agent(model)
    app = create_adk_app(agent, trusted_ingress=True)
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as client:
        first = turn("first", user("first"), context=[(ROLE, "old-role")])
        initial = await client.post(
            "/", json=first.model_dump(mode="json", by_alias=True)
        )
        assert '"type":"RUN_FINISHED"' in initial.text
        assert instructions(model).count("old-role") == 1
        clearing = turn("clear", user("clear")).model_dump(mode="json", by_alias=True)
        if explicit_null:
            clearing["context"] = None
        else:
            del clearing["context"]
        response = await client.post("/", json=clearing)
        assert '"type":"RUN_FINISHED"' in response.text
        assert len(model.requests) == 2
        assert "old-role" not in json.dumps(model.requests[-1])


@pytest.mark.asyncio
async def test_concurrent_threads_and_duplicate_reserved_entries():
    model = RecordingLlm(model="scripted")
    agent = make_agent(model)
    await asyncio.gather(
        collect(
            agent,
            turn(
                "left",
                user("left"),
                thread="left",
                context=[(ROLE, "left-role"), (TOOLS, "left-tools")],
            ),
        ),
        collect(
            agent,
            turn(
                "right",
                user("right"),
                thread="right",
                context=[
                    (ROLE, "right-role"),
                    (ROLE, "another-role"),
                    (TOOLS, "right-tools"),
                ],
            ),
        ),
    )
    by_user = {
        content_text(content): request
        for content, request in zip(model.last_contents, model.requests)
    }
    assert "left-role" in json.dumps(by_user["User request left"])
    assert "right-tools" not in json.dumps(by_user["User request left"])
    assert "right-tools" in json.dumps(by_user["User request right"])
    assert "role" not in by_user["User request right"]["config"]["system_instruction"]


@pytest.mark.asyncio
async def test_opt_out_keeps_legacy_leading_system_and_context():
    model = RecordingLlm(model="scripted")
    agent = make_agent(model, enabled=False)
    assert not agent.get_capabilities()
    events = await collect(
        agent,
        turn(
            "legacy",
            SystemMessage(id="standing-role:bot", content="legacy-role"),
            user("legacy"),
            context=[(ROLE, "legacy-context")],
        ),
    )
    assert instructions(model).count("legacy-role") == 1
    assert "legacy-context" in "".join(event.model_dump_json() for event in events)


@pytest.mark.asyncio
async def test_guidance_rejects_live_model_path_without_calling_model():
    if "support_cfc" not in RunConfig.model_fields:
        pytest.skip(
            "This Google ADK version does not expose concurrent function calling"
        )
    model = RecordingLlm(model="scripted")
    agent = make_agent(model, run_config_factory=lambda _: RunConfig(support_cfc=True))
    assert agent.get_capabilities() is None
    request = turn("first", user("first"), context=[(ROLE, "current-role")])
    events = [event async for event in agent.run(request, trusted_guidance=True)]

    assert events[-1].type == EventType.RUN_ERROR
    assert "Run guidance requires support_cfc=False" in events[-1].message
    assert not model.requests


@pytest.mark.parametrize("declared", [False, True])
def test_custom_run_config_preserves_only_explicit_guidance_declaration(declared):
    custom = {"other": True}
    if declared:
        custom["openbot.runGuidance"] = {"version": 1}
    agent = make_agent(
        RecordingLlm(model="scripted"),
        run_config_factory=lambda _: RunConfig(),
        capabilities={"custom": custom},
    )
    assert agent.get_capabilities() == {"custom": custom}


@pytest.mark.asyncio
async def test_preserves_structured_instructions_from_existing_model_callback():
    async def set_instruction(*, callback_context, llm_request):
        llm_request.config.system_instruction = types.Content(
            parts=[types.Part.from_text(text="Callback instruction")]
        )

    model = RecordingLlm(model="scripted")
    agent = make_agent(model, before_model_callback=set_instruction)
    await collect(agent, turn("first", user("first"), context=[(ROLE, "current-role")]))

    text = [part["text"] for part in instructions(model)["parts"]]
    assert text[0] == "Callback instruction"
    assert "\n".join(text).count("current-role") == 1


@pytest.mark.asyncio
@pytest.mark.skipif(
    not STOCK_EXAMPLE.is_file(), reason="The adapter wheel omits examples"
)
async def test_stock_chat_bearer_scheme_is_case_insensitive(monkeypatch):
    monkeypatch.setenv("AG_UI_GUIDANCE_TOKEN", "stock-test-key")
    stock = runpy.run_path(str(STOCK_EXAMPLE))
    async with AsyncClient(
        transport=ASGITransport(app=stock["app"]), base_url="http://test"
    ) as client:
        for header in (
            "Bearer stock-test-key",
            "bearer stock-test-key",
            "BEARER  stock-test-key",
        ):
            response = await client.get(
                "/capabilities", headers={"Authorization": header}
            )
            assert response.status_code == 200
        for header in ("Bearer Stock-test-key", "Basic stock-test-key", "Bearer"):
            response = await client.get(
                "/capabilities", headers={"Authorization": header}
            )
            assert response.status_code == 401


@pytest.mark.asyncio
@pytest.mark.skipif(
    not STOCK_EXAMPLE.is_file(), reason="The adapter wheel omits examples"
)
async def test_stock_chat_credential_protects_state_from_other_demo_routes(monkeypatch):
    monkeypatch.setenv("AG_UI_GUIDANCE_TOKEN", "stock-test-key")
    stock = runpy.run_path(str(STOCK_EXAMPLE))
    model = RecordingLlm(model="scripted")
    stock["sample_agent"].model = model
    app = stock["app"]
    other_agent = ADKAgent(
        LlmAgent(name="other", model=RecordingLlm(model="other")),
        app_name="demo_app",
        user_id="demo_user",
    )
    add_adk_fastapi_endpoint(app, other_agent, path="/other")

    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as client:
        request = turn("first", user("first"), context=[(ROLE, "private-role")])
        credential = {"Authorization": "Bearer stock-test-key"}
        response = await client.post(
            "/", json=request.model_dump(mode="json", by_alias=True), headers=credential
        )
        assert '"type":"RUN_FINISHED"' in response.text
        assert instructions(model).count("private-role") == 1
        assert (
            await client.post("/agents/state", json={"threadId": "thread"})
        ).status_code == 401
        state = await client.post(
            "/agents/state", json={"threadId": "thread"}, headers=credential
        )
        assert state.json()["threadExists"] is True
        assert "private-role" not in state.text
        agent_service = other_agent._session_manager
        assert (
            await agent_service.resolve_existing_session(
                "thread", "demo_app", "demo_user"
            )
            is None
        )
