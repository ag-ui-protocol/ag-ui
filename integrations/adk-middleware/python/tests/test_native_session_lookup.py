"""Native session continuation requires no model or provider credentials."""

import asyncio
import logging
from unittest.mock import patch

import pytest
from fastapi import FastAPI
from starlette.testclient import TestClient
from ag_ui.core import (
    AssistantMessage,
    FunctionCall,
    RunAgentInput,
    Tool,
    ToolCall,
    ToolMessage,
    UserMessage,
)
from google.adk.agents import Agent
from google.adk.events import Event
from google.adk.memory import InMemoryMemoryService
from google.adk.sessions import InMemorySessionService
from google.genai import types

from ag_ui_adk import ADKAgent, SessionManager, add_adk_fastapi_endpoint
from ag_ui_adk.session_manager import THREAD_ID_STATE_KEY

SESSION_LOOKUP_ERROR_MESSAGE = (
    "Failed to look up the existing session for this thread. No session was "
    "created; retry the run."
)
SESSION_READ_ERROR_MESSAGE = (
    "Failed to read the session for this thread from the session backend."
)
# Backend errors can name internal resources, other users' sessions, and
# connection strings. None of it may reach the client.
BACKEND_SECRET = (
    "connect failed: postgresql://svc:hunter2@db.internal:5432/sessions "
    "while reading projects/acme/sessions/other-user-4f2a"
)


async def native(service, sid="native", app="app", user="user", state=None):
    session = await service.create_session(
        app_name=app, user_id=user, session_id=sid, state=state or {"todo": "keep"}
    )
    await service.append_event(
        session,
        Event(
            id="history",
            invocation_id="old",
            author="assistant",
            content=types.Content(
                role="model", parts=[types.Part(text="Native history")]
            ),
        ),
    )
    return session


def adapter(service, **kwargs):
    return ADKAgent(
        adk_agent=Agent(name="app", model="unused"),
        session_service=service,
        delete_session_on_cleanup=False,
        **kwargs,
    )


def listed_in(service, order, *, then_delete=()):
    """Make list_sessions return exactly `order`, then delete `then_delete`.

    Backends differ in native list order (google-adk 2.x sorts in-memory
    sessions by update time), so tests of list-order semantics pin it here.
    Deletion happens after the list returns, before the lookup re-reads.
    """
    real_list = service.list_sessions

    async def ordered_list(**kwargs):
        response = await real_list(**kwargs)
        by_id = {session.id: session for session in response.sessions}
        assert set(by_id) == set(order), f"listed {sorted(by_id)}, pinned {order}"
        response.sessions = [by_id[sid] for sid in order]
        for sid in then_delete:
            await service.delete_session(
                app_name=kwargs["app_name"], user_id=kwargs["user_id"], session_id=sid
            )
        return response

    return patch.object(service, "list_sessions", side_effect=ordered_list)


@pytest.mark.asyncio
@pytest.mark.parametrize("direct", [False, True])
async def test_native_without_metadata_reuses_session_and_full_history(direct):
    service = InMemorySessionService()
    await native(service)
    manager = SessionManager(
        session_service=service, use_thread_id_as_session_id=direct
    )
    session = await manager.resolve_existing_session("native", "app", "user")
    assert session.id == "native"
    assert session.events[0].id == "history"
    with patch.object(manager, "_start_cleanup_task"):
        selected, sid = await manager.get_or_create_session("native", "app", "user")
    assert sid == selected.id == "native"
    assert THREAD_ID_STATE_KEY not in selected.state
    assert (
        len((await service.list_sessions(app_name="app", user_id="user")).sessions) == 1
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("direct", [False, True])
async def test_mapping_precedes_native_collision_and_fetches_events(direct):
    service = InMemorySessionService()
    await native(service, "wire")
    await native(service, "backend", state={THREAD_ID_STATE_KEY: "wire"})
    manager = SessionManager(
        session_service=service, use_thread_id_as_session_id=direct
    )
    with patch.object(manager, "_start_cleanup_task"):
        selected, sid = await manager.get_or_create_session("wire", "app", "user")
    assert sid == "backend"
    assert selected.events[0].id == "history"


@pytest.mark.asyncio
@pytest.mark.parametrize("direct", [False, True])
async def test_duplicate_mappings_resolve_to_first_listed_with_warning(direct, caplog):
    service = InMemorySessionService()
    # Created in neither list order nor update-time order.
    for sid in ["a-second", "c-third", "b-first"]:
        await native(service, sid, state={THREAD_ID_STATE_KEY: "wire"})
    stored = service.sessions["app"]["user"]
    # Update times do not rank duplicates; the backend's list order does. The
    # first listed is neither the oldest nor the newest.
    stored["b-first"].last_update_time = 200.0
    stored["a-second"].last_update_time = 100.0
    stored["c-third"].last_update_time = 300.0
    manager = SessionManager(
        session_service=service, use_thread_id_as_session_id=direct
    )
    with (
        listed_in(service, ["b-first", "a-second", "c-third"]),
        patch.object(manager, "_start_cleanup_task"),
        patch.object(service, "create_session", wraps=service.create_session) as create,
        caplog.at_level(logging.WARNING, logger="ag_ui_adk.session_manager"),
    ):
        for _ in range(2):
            session, sid = await manager.get_or_create_session("wire", "app", "user")
            assert sid == session.id == "b-first"
            assert session.events[0].id == "history"
        create.assert_not_called()
    warnings = [r.getMessage() for r in caplog.records if r.levelno == logging.WARNING]
    assert warnings
    assert all(s in warnings[0] for s in ["a-second", "b-first", "c-third", "wire"])


@pytest.mark.asyncio
async def test_duplicate_mappings_let_cold_state_endpoint_read_the_first_listed():
    service = InMemorySessionService()
    for sid in ["third", "second", "first"]:
        await native(service, sid, state={THREAD_ID_STATE_KEY: "wire", "todo": sid})
    stored = service.sessions["app"]["user"]
    # The first listed is neither the oldest nor the newest.
    stored["first"].last_update_time = 2.0
    stored["second"].last_update_time = 1.0
    stored["third"].last_update_time = 3.0
    agent = adapter(service, app_name="app", user_id="user")
    app = FastAPI()
    add_adk_fastapi_endpoint(app, agent)
    with (
        listed_in(service, ["first", "second", "third"]),
        TestClient(app) as client,
    ):
        response = client.post("/agents/state", json={"threadId": "wire"})
    assert response.status_code == 200
    assert response.json()["threadExists"] is True
    assert response.json()["state"]["todo"] == "first"


@pytest.mark.asyncio
@pytest.mark.parametrize("direct", [False, True])
async def test_mapped_session_deleted_during_lookup_is_not_found(direct, caplog):
    service = InMemorySessionService()
    await native(service, "gone", state={THREAD_ID_STATE_KEY: "wire"})
    manager = SessionManager(
        session_service=service, use_thread_id_as_session_id=direct
    )
    with (
        listed_in(service, ["gone"], then_delete=["gone"]),
        caplog.at_level(logging.WARNING, logger="ag_ui_adk.session_manager"),
    ):
        assert await manager.resolve_existing_session("wire", "app", "user") is None
    assert any(
        "gone" in r.getMessage() and "wire" in r.getMessage() for r in caplog.records
    )
    with patch.object(manager, "_start_cleanup_task"):
        session, sid = await manager.get_or_create_session("wire", "app", "user")
    assert sid == session.id != "gone"
    assert session.state[THREAD_ID_STATE_KEY] == "wire"


@pytest.mark.asyncio
@pytest.mark.parametrize("direct", [False, True])
async def test_first_listed_duplicate_deleted_during_lookup_falls_back_to_next(
    direct, caplog
):
    service = InMemorySessionService()
    for sid in ["fourth", "third", "second", "first"]:
        await native(service, sid, state={THREAD_ID_STATE_KEY: "wire"})
    await native(service, "other", state={THREAD_ID_STATE_KEY: "another-thread"})
    stored = service.sessions["app"]["user"]
    # The fallback, second listed, is neither the oldest nor the newest left.
    stored["first"].last_update_time = 250.0
    stored["second"].last_update_time = 200.0
    stored["third"].last_update_time = 100.0
    stored["fourth"].last_update_time = 300.0
    stored["other"].last_update_time = 400.0
    manager = SessionManager(
        session_service=service, use_thread_id_as_session_id=direct
    )
    with (
        listed_in(
            service,
            ["other", "first", "second", "third", "fourth"],
            then_delete=["first"],
        ),
        patch.object(manager, "_start_cleanup_task"),
        patch.object(service, "create_session", wraps=service.create_session) as create,
        caplog.at_level(logging.WARNING, logger="ag_ui_adk.session_manager"),
    ):
        session, sid = await manager.get_or_create_session("wire", "app", "user")
        create.assert_not_called()
    assert sid == session.id == "second"
    assert session.events[0].id == "history"
    duplicate = [r.getMessage() for r in caplog.records if "maps to" in r.getMessage()]
    assert len(duplicate) == 1
    # Names the session actually used, not the deleted first candidate.
    assert "Using second" in duplicate[0]
    assert "Using the first" not in duplicate[0]


@pytest.mark.asyncio
async def test_mapped_session_reread_error_propagates_without_creating():
    service = InMemorySessionService()
    await native(service, "mapped", state={THREAD_ID_STATE_KEY: "wire"})
    manager = SessionManager(session_service=service)
    with (
        patch.object(
            service, "get_session", side_effect=RuntimeError("backend unavailable")
        ),
        patch.object(service, "create_session", wraps=service.create_session) as create,
    ):
        with pytest.raises(RuntimeError, match="backend unavailable"):
            await manager.get_or_create_session("wire", "app", "user")
        create.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["list_sessions", "get_session"])
async def test_lookup_error_does_not_create(operation):
    service = InMemorySessionService()
    # Listed, so the native ID is read.
    await native(service)
    manager = SessionManager(session_service=service)
    with (
        patch.object(
            service, operation, side_effect=RuntimeError("backend unavailable")
        ),
        patch.object(service, "create_session", wraps=service.create_session) as create,
    ):
        with pytest.raises(RuntimeError, match="backend unavailable"):
            await manager.get_or_create_session("native", "app", "user")
        create.assert_not_called()


@pytest.mark.asyncio
async def test_cold_state_endpoint_hydrates_native_history_without_creating():
    service = InMemorySessionService()
    await native(service)
    agent = adapter(service, app_name="app", user_id="user")
    app = FastAPI()
    add_adk_fastapi_endpoint(app, agent)
    with TestClient(app) as client:
        response = client.post("/agents/state", json={"threadId": "native"})
    assert response.status_code == 200
    data = response.json()
    assert data["threadExists"] is True
    assert data["state"]["todo"] == "keep"
    assert data["messages"][0]["content"] == "Native history"


@pytest.mark.asyncio
async def test_state_endpoint_surfaces_state_read_failure(caplog):
    service = InMemorySessionService()
    await native(service)
    agent = adapter(service, app_name="app", user_id="user")
    app = FastAPI()
    add_adk_fastapi_endpoint(app, agent)
    real_get = service.get_session
    reads = []

    async def fail_state_read(**kwargs):
        reads.append(kwargs)
        if len(reads) > 1:
            raise RuntimeError("state backend unavailable")
        return await real_get(**kwargs)

    with (
        patch.object(service, "get_session", side_effect=fail_state_read),
        TestClient(app) as client,
    ):
        response = client.post("/agents/state", json={"threadId": "native"})
    assert len(reads) == 2
    assert response.status_code == 500
    assert response.json()["error"] == SESSION_READ_ERROR_MESSAGE
    assert "state backend unavailable" not in response.text
    assert any(
        record.exc_info and "state backend unavailable" in str(record.exc_info[1])
        for record in caplog.records
        if record.name == "ag_ui_adk.endpoint"
    )


@pytest.mark.asyncio
async def test_state_endpoint_missing_session_returns_empty_state():
    agent = adapter(InMemorySessionService(), app_name="app", user_id="user")
    app = FastAPI()
    add_adk_fastapi_endpoint(app, agent)
    with TestClient(app) as client:
        response = client.post("/agents/state", json={"threadId": "missing"})
    assert response.status_code == 200
    assert response.json() == {
        "threadId": "missing",
        "threadExists": False,
        "state": {},
        "messages": [],
    }


@pytest.mark.asyncio
async def test_cold_run_resolves_native_before_pending_and_history_checks():
    service = InMemorySessionService()
    await native(service, state={"pending_tool_calls": ["original-call"]})
    agent = adapter(service, app_name="app", user_id="user")
    input = RunAgentInput(
        thread_id="native",
        run_id="run",
        messages=[],
        state={},
        tools=[],
        context=[],
        forwarded_props={},
    )

    async def check_hydration(_input):
        assert await agent._has_pending_tool_calls("native", "user", app_name="app") is True
        return []

    with patch.object(agent, "_get_unseen_messages", side_effect=check_hydration):
        events = [event async for event in agent.run(input)]
    assert events[-1].type == "RUN_FINISHED"


@pytest.mark.asyncio
@pytest.mark.parametrize("direct", [False, True])
@pytest.mark.parametrize("operation", ["list_sessions", "get_session"])
async def test_run_reports_lookup_error_as_run_error(operation, direct, caplog):
    service = InMemorySessionService()
    await native(service)
    agent = adapter(
        service, app_name="app", user_id="user", use_thread_id_as_session_id=direct
    )
    input = RunAgentInput(
        thread_id="native",
        run_id="run",
        messages=[UserMessage(id="first", content="Hello")],
        state={},
        tools=[],
        context=[],
        forwarded_props={},
    )
    with (
        patch.object(
            service, operation, side_effect=RuntimeError("backend unavailable")
        ),
        patch.object(service, "create_session", wraps=service.create_session) as create,
    ):
        events = [event async for event in agent.run(input)]
    assert [event.type for event in events] == ["RUN_ERROR"]
    assert events[0].code == "SESSION_LOOKUP_ERROR"
    assert events[0].message == SESSION_LOOKUP_ERROR_MESSAGE
    assert any(
        record.exc_info and "backend unavailable" in str(record.exc_info[1])
        for record in caplog.records
        if record.name == "ag_ui_adk.adk_agent"
    )
    create.assert_not_called()
    assert ("native", "user", "app") not in agent._session_lookup_cache
    assert ("native", "user", "app") not in agent._cache_checked_keys
    assert [s.id for s in service.sessions["app"]["user"].values()] == ["native"]


class NoListSessionService(InMemorySessionService):
    async def list_sessions(self, *, app_name, user_id=None):
        raise NotImplementedError


class UnlistableSessionService:
    """A session service with no list_sessions at all."""

    def __init__(self):
        self.inner = InMemorySessionService()

    async def create_session(self, **kwargs):
        return await self.inner.create_session(**kwargs)

    async def get_session(self, **kwargs):
        return await self.inner.get_session(**kwargs)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "backend_cls",
    [NoListSessionService, UnlistableSessionService],
    ids=["raises-not-implemented", "no-list-sessions"],
)
async def test_thread_lookup_on_unlistable_backend_warns_once_per_manager(
    backend_cls, caplog
):
    service = backend_cls()
    before = SessionManager(session_service=service)
    with patch.object(before, "_start_cleanup_task"):
        _, first = await before.get_or_create_session("wire", "app", "user")
    caplog.clear()
    # A restarted middleware cannot find the thread, so it opens a new session.
    after = SessionManager(session_service=service)
    with (
        patch.object(after, "_start_cleanup_task"),
        caplog.at_level(logging.WARNING, logger="ag_ui_adk.session_manager"),
    ):
        _, second = await after.get_or_create_session("wire", "app", "user")
        assert await after.resolve_existing_session("wire", "app", "user") is None
    assert second != first
    warnings = [
        r.getMessage() for r in caplog.records
        if r.name == "ag_ui_adk.session_manager" and r.levelno == logging.WARNING
    ]
    assert len(warnings) == 1
    assert "cannot list sessions" in warnings[0]
    assert "use_thread_id_as_session_id" in warnings[0]


@pytest.mark.asyncio
async def test_direct_lookup_on_unlistable_backend_warns_without_suggesting_direct(
    caplog
):
    manager = SessionManager(
        session_service=NoListSessionService(), use_thread_id_as_session_id=True
    )
    with caplog.at_level(logging.WARNING, logger="ag_ui_adk.session_manager"):
        for _ in range(2):
            assert await manager.resolve_existing_session("new", "app", "user") is None
    warnings = [
        r.getMessage() for r in caplog.records
        if r.name == "ag_ui_adk.session_manager" and r.levelno == logging.WARNING
    ]
    assert len(warnings) == 1
    assert "cannot list sessions" in warnings[0]
    assert "use_thread_id_as_session_id" not in warnings[0]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "backend_cls, state",
    [
        (InMemorySessionService, None),
        (NoListSessionService, {THREAD_ID_STATE_KEY: "native"}),
    ],
    ids=["native-unstamped", "mapped-unlistable"],
)
async def test_direct_state_endpoint_reports_failed_read_of_existing_session(
    backend_cls, state, caplog
):
    service = backend_cls()
    await native(service, state=state)
    agent = adapter(
        service, app_name="app", user_id="user", use_thread_id_as_session_id=True
    )
    app = FastAPI()
    add_adk_fastapi_endpoint(app, agent)
    with (
        patch.object(service, "get_session", side_effect=RuntimeError(BACKEND_SECRET)),
        TestClient(app) as client,
    ):
        response = client.post("/agents/state", json={"threadId": "native"})
    assert response.status_code == 500
    assert response.json() == {
        "threadId": "native",
        "threadExists": False,
        "state": {},
        "messages": [],
        "error": SESSION_READ_ERROR_MESSAGE,
    }
    assert ("native", "user", "app") not in agent._session_lookup_cache


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["list_sessions", "get_session"])
async def test_run_lookup_error_does_not_leak_backend_details(operation, caplog):
    service = InMemorySessionService()
    # Listed, so the native ID is read.
    await native(service)
    agent = adapter(service, app_name="app", user_id="user")
    input = RunAgentInput(
        thread_id="native",
        run_id="run",
        messages=[UserMessage(id="first", content="Hello")],
        state={},
        tools=[],
        context=[],
        forwarded_props={},
    )
    with patch.object(service, operation, side_effect=RuntimeError(BACKEND_SECRET)):
        events = [event async for event in agent.run(input)]
    assert [event.code for event in events] == ["SESSION_LOOKUP_ERROR"]
    emitted = events[0].model_dump_json()
    for fragment in ("hunter2", "db.internal", "other-user-4f2a"):
        assert fragment not in emitted
    assert any(
        record.exc_info and BACKEND_SECRET in str(record.exc_info[1])
        for record in caplog.records
        if record.name == "ag_ui_adk.adk_agent"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "cached_id, operation",
    [("native", "get_session"), ("gone", "list_sessions")],
    ids=["cached-read", "stale-cache-fallback"],
)
async def test_warm_run_lookup_error_matches_cold_lookup_error(
    cached_id, operation, caplog
):
    """A read that fails after the cache is warm surfaces like a cold one."""
    service = InMemorySessionService()
    await native(service)
    agent = adapter(service, app_name="app", user_id="user")
    agent._session_lookup_cache[("native", "user", "app")] = (cached_id, "app", "user")
    input = RunAgentInput(
        thread_id="native",
        run_id="run",
        messages=[UserMessage(id="first", content="Hello")],
        state={},
        tools=[],
        context=[],
        forwarded_props={},
    )
    with (
        patch.object(service, operation, side_effect=RuntimeError(BACKEND_SECRET)),
        patch.object(service, "create_session", wraps=service.create_session) as create,
    ):
        events = [event async for event in agent.run(input)]
    errors = [event for event in events if event.type == "RUN_ERROR"]
    assert [event.type for event in events] == ["RUN_STARTED", "RUN_ERROR"]
    assert errors[0].code == "SESSION_LOOKUP_ERROR"
    assert errors[0].message == SESSION_LOOKUP_ERROR_MESSAGE
    emitted = "".join(event.model_dump_json() for event in events)
    for fragment in ("hunter2", "db.internal", "other-user-4f2a"):
        assert fragment not in emitted
    logged = [
        record
        for record in caplog.records
        if record.name == "ag_ui_adk.adk_agent"
        and record.exc_info
        and BACKEND_SECRET in str(record.exc_info[1])
    ]
    assert logged
    assert all(part in logged[0].getMessage() for part in ("native", "app", "user"))
    create.assert_not_called()
    assert [s.id for s in service.sessions["app"]["user"].values()] == ["native"]


@pytest.mark.asyncio
async def test_tool_result_resume_after_lookup_error_is_retryable():
    """A resume whose session read fails must still resume on the retry."""
    from google.adk.agents import LlmAgent
    from google.adk.models.base_llm import BaseLlm
    from google.adk.models.llm_response import LlmResponse

    from ag_ui_adk import AGUIToolset

    class ScriptedLlm(BaseLlm):
        model: str = "scripted"
        requests: list = []

        async def generate_content_async(self, llm_request, stream=False):
            self.requests.append(llm_request)
            part = (
                types.Part(function_call=types.FunctionCall(name="ask_user", args={}))
                if len(self.requests) == 1
                else types.Part(text="Resumed")
            )
            yield LlmResponse(content=types.Content(role="model", parts=[part]))

    llm = ScriptedLlm(requests=[])
    service = InMemorySessionService()
    agent = ADKAgent(
        adk_agent=LlmAgent(name="app", model=llm, tools=[AGUIToolset()]),
        app_name="app",
        user_id="user",
        session_service=service,
        delete_session_on_cleanup=False,
    )
    ask_user = Tool(
        name="ask_user",
        description="Ask the user",
        parameters={"type": "object", "properties": {}},
    )

    def run_input(run_id, messages):
        return RunAgentInput(
            thread_id="hitl",
            run_id=run_id,
            messages=messages,
            state={},
            tools=[ask_user],
            context=[],
            forwarded_props={},
        )

    async def pending(session_id):
        return await agent._session_manager.get_state_value(
            session_id, "app", "user", "pending_tool_calls", default=None
        )

    real_get = service.get_session
    lookup = {"active": False, "failures": 0}

    async def fail_lookup_once(**kwargs):
        if lookup["active"] and not lookup["failures"]:
            lookup["failures"] += 1
            raise ConnectionError("session backend unavailable")
        return await real_get(**kwargs)

    real_ensure = agent._ensure_session_exists

    async def ensure(*args, **kwargs):
        lookup["active"] = True
        try:
            return await real_ensure(*args, **kwargs)
        finally:
            lookup["active"] = False

    try:
        question = UserMessage(id="question", content="Ask me")
        paused = [e async for e in agent.run(run_input("pause", [question]))]
        call_id = next(e.tool_call_id for e in paused if e.type == "TOOL_CALL_START")
        session_id = agent._session_lookup_cache[("hitl", "user", "app")][0]
        assert await pending(session_id) == [call_id]

        messages = [
            question,
            AssistantMessage(
                id="call",
                tool_calls=[
                    ToolCall(
                        id=call_id,
                        function=FunctionCall(name="ask_user", arguments="{}"),
                    )
                ],
            ),
            ToolMessage(id="answer", tool_call_id=call_id, content="yes"),
        ]
        with (
            patch.object(service, "get_session", side_effect=fail_lookup_once),
            patch.object(agent, "_ensure_session_exists", side_effect=ensure),
        ):
            failed = [e async for e in agent.run(run_input("failed", messages))]
        assert lookup["failures"] == 1
        assert [(e.type, getattr(e, "code", None)) for e in failed] == [
            ("RUN_STARTED", None),
            ("RUN_ERROR", "SESSION_LOOKUP_ERROR"),
        ]
        assert await pending(session_id) == [call_id]
        assert len(llm.requests) == 1

        retried = [e async for e in agent.run(run_input("retry", messages))]
        assert not any(e.type == "RUN_ERROR" for e in retried)
        assert "TEXT_MESSAGE_CONTENT" in [e.type for e in retried]
        assert retried[-1].type == "RUN_FINISHED"
        session = await real_get(app_name="app", user_id="user", session_id=session_id)
        responses = [
            part.function_response
            for event in session.events
            for part in (event.content.parts if event.content else [])
            if part.function_response
        ]
        assert [(r.id, r.response["result"]) for r in responses] == [(call_id, "yes")]
        assert len(llm.requests) == 2
        assert any(
            part.function_response and part.function_response.name == "ask_user"
            for content in llm.requests[1].contents
            for part in content.parts
        )
        assert await pending(session_id) == []
    finally:
        await agent.close()
        if agent._session_manager._cleanup_task:
            agent._session_manager._cleanup_task.cancel()


@pytest.mark.asyncio
async def test_lookup_error_ends_the_run_before_later_batches():
    """A failed batch is not overtaken by a later batch once the backend recovers.

    The orphaned tool result splits the input into two dispatched batches. Only
    the first read fails, so a later batch would run and persist ahead of the
    failed one.
    """
    service = InMemorySessionService()
    await native(service, state={"pending_tool_calls": ["call-1"]})
    agent = model_free_agent(service)
    key = ("native", "user", "app")
    agent._session_lookup_cache[key] = ("native", "app", "user")
    agent._sessions_verified_locally.add(key)
    read = agent._session_manager.get_session
    failed = []

    async def fail_first_strict_read(*args, raise_on_error=False, **kwargs):
        if raise_on_error and not failed:
            failed.append(True)
            raise RuntimeError(BACKEND_SECRET)
        return await read(*args, raise_on_error=raise_on_error, **kwargs)

    input = RunAgentInput(
        thread_id="native",
        run_id="run",
        messages=[
            ToolMessage(id="result-1", tool_call_id="call-1", content="{}"),
            UserMessage(id="second", content="Second"),
            ToolMessage(id="orphan", tool_call_id="call-9", content="{}"),
            UserMessage(id="third", content="Third"),
        ],
        state={},
        tools=[],
        context=[],
        forwarded_props={},
    )
    with patch.object(agent._session_manager, "get_session", fail_first_strict_read):
        events = [event async for event in agent.run(input)]

    assert failed
    assert [event.type for event in events] == ["RUN_STARTED", "RUN_ERROR"]
    assert events[-1].code == "SESSION_LOOKUP_ERROR"
    stored_session = await service.get_session(
        app_name="app", user_id="user", session_id="native"
    )
    # No message from this input reached the session.
    assert [event.id for event in stored_session.events if event.content] == [
        "history"
    ]
    processed = agent._session_manager.get_processed_message_ids(
        "app", "native", user_id="user"
    )
    assert not {"second", "orphan", "third"} & processed


@pytest.mark.asyncio
@pytest.mark.parametrize("failing_read", [1, 2])
async def test_state_endpoint_error_does_not_leak_backend_details(
    failing_read, caplog
):
    """Read 1 resolves the session; read 2 is the state read."""
    service = InMemorySessionService()
    await native(service)
    agent = adapter(service, app_name="app", user_id="user")
    app = FastAPI()
    add_adk_fastapi_endpoint(app, agent)
    real_get = service.get_session
    reads = []

    async def fail_read(**kwargs):
        reads.append(kwargs)
        if len(reads) >= failing_read:
            raise RuntimeError(BACKEND_SECRET)
        return await real_get(**kwargs)

    with (
        patch.object(service, "get_session", side_effect=fail_read),
        TestClient(app) as client,
    ):
        response = client.post("/agents/state", json={"threadId": "native"})
    assert len(reads) == failing_read
    assert response.status_code == 500
    assert response.json()["error"] == SESSION_READ_ERROR_MESSAGE
    for fragment in ("hunter2", "db.internal", "other-user-4f2a"):
        assert fragment not in response.text
    assert any(
        record.exc_info and BACKEND_SECRET in str(record.exc_info[1])
        for record in caplog.records
        if record.name == "ag_ui_adk.endpoint"
    )


@pytest.mark.asyncio
async def test_ensure_session_cache_is_scoped_to_app_and_user():
    service = InMemorySessionService()
    for app, user in [("first", "one"), ("second", "one"), ("first", "two")]:
        await native(service, "native", app, user, {"owner": f"{app}/{user}"})
    agent = adapter(service)
    with patch.object(agent._session_manager, "_start_cleanup_task"):
        for app, user in [("first", "one"), ("second", "one"), ("first", "two")]:
            session, sid = await agent._ensure_session_exists(app, user, "native", {})
            assert sid == "native"
            assert session.state["owner"] == f"{app}/{user}"


@pytest.mark.asyncio
async def test_processed_history_is_isolated_between_users():
    service = InMemorySessionService()
    agent = adapter(
        service, app_name="app", user_id_extractor=lambda i: i.forwarded_props["user"]
    )
    agent._session_manager.mark_messages_processed(
        "app", "native", ["shared-message"], user_id="one"
    )

    def run_as(user):
        return RunAgentInput(
            thread_id="native",
            run_id="run",
            messages=[UserMessage(id="shared-message", content="Hello")],
            state={},
            tools=[],
            context=[],
            forwarded_props={"user": user},
        )

    assert await agent._get_unseen_messages(run_as("one")) == []
    assert len(await agent._get_unseen_messages(run_as("two"))) == 1


@pytest.mark.asyncio
async def test_unscoped_processed_ids_calls_warn_and_apply_to_every_user():
    """Calls without user_id keep the old behavior: one bucket for all users."""
    agent = adapter(
        InMemorySessionService(),
        app_name="app",
        user_id_extractor=lambda i: i.forwarded_props["user"],
    )
    manager = agent._session_manager
    with pytest.warns(DeprecationWarning, match="user_id") as caught:
        manager.mark_messages_processed("app", "native", ["legacy"])
        manager.mark_messages_processed(
            app_name="app", session_id="native", message_ids=["legacy-kw"]
        )
    # The warning points at the caller, not at the session manager.
    assert {w.filename for w in caught} == {__file__}
    manager.mark_messages_processed("app", "native", ["one-only"], user_id="one")
    manager.mark_messages_processed("other-app", "native", ["elsewhere"])

    with pytest.warns(DeprecationWarning, match="user_id"):
        assert manager.get_processed_message_ids("app", "native") == {
            "legacy",
            "legacy-kw",
            "one-only",
        }
    assert manager.get_processed_message_ids("app", "native", user_id="two") == {
        "legacy",
        "legacy-kw",
    }

    def run_as(user):
        return RunAgentInput(
            thread_id="native",
            run_id="run",
            messages=[
                UserMessage(id=m, content="Hello")
                for m in ("legacy", "legacy-kw", "one-only")
            ],
            state={},
            tools=[],
            context=[],
            forwarded_props={"user": user},
        )

    assert await agent._get_unseen_messages(run_as("one")) == []
    assert [m.id for m in await agent._get_unseen_messages(run_as("two"))] == [
        "one-only"
    ]


@pytest.mark.asyncio
async def test_runs_never_use_the_unscoped_processed_ids_calls():
    """Every run marks and reads processed IDs under its own user."""
    from google.adk.agents import BaseAgent

    class Reply(BaseAgent):
        async def _run_async_impl(self, ctx):
            yield Event(
                invocation_id=ctx.invocation_id,
                author=self.name,
                content=types.Content(role="model", parts=[types.Part(text="ok")]),
            )

    agent = ADKAgent(
        adk_agent=Reply(name="app"),
        app_name="app",
        user_id_extractor=lambda i: i.forwarded_props["user"],
        session_service=InMemorySessionService(),
    )

    def run_as(user, *ids):
        return RunAgentInput(
            thread_id="shared",
            run_id=f"run-{user}-{len(ids)}",
            messages=[UserMessage(id=m, content="Hello") for m in ids],
            state={},
            tools=[],
            context=[],
            forwarded_props={"user": user},
        )

    try:
        with patch.object(
            SessionManager,
            "_warn_unscoped_processed_ids",
            side_effect=AssertionError("internal call without user_id"),
        ) as unscoped:
            for request in (
                run_as("one", "m1"),
                run_as("one", "m1", "m2"),
                run_as("two", "m1"),
            ):
                events = [e async for e in agent.run(request)]
                assert events[-1].type == "RUN_FINISHED", events[-1]
        assert unscoped.call_count == 0
        buckets = agent._session_manager._processed_message_ids
        assert buckets[("app", "one", "shared")] == {"m1", "m2"}
        assert buckets[("app", "two", "shared")] == {"m1"}
        assert ("app", None, "shared") not in buckets
    finally:
        await agent.close()
        if agent._session_manager._cleanup_task:
            agent._session_manager._cleanup_task.cancel()


@pytest.mark.asyncio
async def test_native_run_updates_original_session_without_a_model():
    from google.adk.agents import BaseAgent
    from google.adk.events import EventActions

    seen = []

    class RecordingAgent(BaseAgent):
        async def _run_async_impl(self, ctx):
            seen.append(
                (
                    ctx.session.id,
                    dict(ctx.session.state),
                    [e.id for e in ctx.session.events],
                )
            )
            yield Event(
                invocation_id=ctx.invocation_id,
                author=self.name,
                content=types.Content(
                    role="model", parts=[types.Part(text="Updated locally")]
                ),
                actions=EventActions(state_delta={"todo": "updated"}),
            )

    service = InMemorySessionService()
    session = await service.create_session(
        app_name="app", user_id="user", session_id="native", state={"todo": "keep"}
    )
    await service.append_event(
        session,
        Event(
            id="history",
            invocation_id="old",
            author="app",
            content=types.Content(
                role="model", parts=[types.Part(text="Native history")]
            ),
        ),
    )
    agent = ADKAgent(
        adk_agent=RecordingAgent(name="app"),
        app_name="app",
        user_id="user",
        session_service=service,
        delete_session_on_cleanup=False,
    )
    input = RunAgentInput(
        thread_id="native",
        run_id="run",
        messages=[UserMessage(id="followup", content="Update")],
        state={},
        tools=[],
        context=[],
        forwarded_props={},
    )
    try:
        events = [e async for e in agent.run(input)]
        assert not any(e.type == "RUN_ERROR" for e in events)
        assert events[-1].type == "RUN_FINISHED"
        assert seen[0][0] == "native"
        assert seen[0][1]["todo"] == "keep"
        assert "history" in seen[0][2]
        after = await service.get_session(
            app_name="app", user_id="user", session_id="native"
        )
        assert after.state["todo"] == "updated"
        assert after.events[0].id == "history"
        assert any(
            e.content and any(p.text == "Updated locally" for p in e.content.parts)
            for e in after.events
        )
        assert (
            len((await service.list_sessions(app_name="app", user_id="user")).sessions)
            == 1
        )
    finally:
        await agent.close()
        if agent._session_manager._cleanup_task:
            agent._session_manager._cleanup_task.cancel()


@pytest.mark.asyncio
async def test_untrack_clears_only_scoped_processed_ids():
    manager = SessionManager(
        session_service=InMemorySessionService(), use_thread_id_as_session_id=True
    )
    with patch.object(manager, "_start_cleanup_task"):
        for user in ("one", "two"):
            _, sid = await manager.get_or_create_session("native", "app", user)
            assert sid == "native"
    manager.mark_messages_processed("app", "native", ["one"], user_id="one")
    manager.mark_messages_processed("app", "native", ["two"], user_id="two")
    assert manager.get_processed_message_ids("app", "native", user_id="one") == {"one"}
    manager._untrack_session(manager._make_session_key("app", "native", "one"), "one")
    assert (
        manager.get_processed_message_ids("app", "native", user_id="one")
        == set()
    )
    assert manager.get_processed_message_ids("app", "native", user_id="two") == {"two"}


@pytest.mark.asyncio
@pytest.mark.parametrize("direct", [False, True])
async def test_evicting_created_session_clears_its_threads_processed_ids(direct):
    service = InMemorySessionService()
    manager = SessionManager(
        session_service=service,
        max_sessions_per_user=1,
        use_thread_id_as_session_id=direct,
    )
    assert manager._delete_session_on_cleanup is True
    with patch.object(manager, "_start_cleanup_task"):
        _, sid = await manager.get_or_create_session("t", "app", "user")
        manager.mark_messages_processed("app", "t", ["t-seen"], user_id="user")
        await manager.get_or_create_session("u", "app", "user")
    assert await stored(service, sid) is None
    # Keyed by thread, so cleared whether or not the backend ID is the thread ID.
    assert manager.get_processed_message_ids("app", "t", user_id="user") == set()


async def untrack_by(how, manager, service, sid, user="user"):
    """Untrack via an explicit delete, or via cleanup after the session vanished."""
    if how == "delete":
        await manager._delete_session(await stored(service, sid, user))
    else:
        await service.delete_session(app_name="app", user_id=user, session_id=sid)
        await manager._cleanup_expired_sessions()
    assert ("app", user, sid) not in manager._session_keys


@pytest.mark.asyncio
@pytest.mark.parametrize("how", ["delete", "vanished"])
async def test_untracking_a_created_session_clears_its_threads_processed_ids(how):
    service = InMemorySessionService()
    manager = SessionManager(session_service=service, use_thread_id_as_session_id=True)
    with patch.object(manager, "_start_cleanup_task"):
        _, sid = await manager.get_or_create_session("t", "app", "user")
    assert sid == "t"
    manager.mark_messages_processed("app", "t", ["t-seen"], user_id="user")
    await untrack_by(how, manager, service, sid)
    assert manager.get_processed_message_ids("app", "t", user_id="user") == set()


@pytest.mark.asyncio
async def test_untracking_a_replaced_session_keeps_its_threads_processed_ids():
    # The thread already runs on a new session when cleanup finds the old one gone.
    service = InMemorySessionService()
    manager = SessionManager(session_service=service)
    with patch.object(manager, "_start_cleanup_task"):
        _, old_sid = await manager.get_or_create_session("t", "app", "user")
        await service.delete_session(app_name="app", user_id="user", session_id=old_sid)
        _, new_sid = await manager.get_or_create_session("t", "app", "user")
    assert new_sid != old_sid
    manager.mark_messages_processed("app", "t", ["t-seen"], user_id="user")
    await manager._cleanup_expired_sessions()
    assert manager._session_keys == {("app", "user", new_sid)}
    assert manager.get_processed_message_ids("app", "t", user_id="user") == {"t-seen"}


@pytest.mark.asyncio
@pytest.mark.parametrize("how", ["delete", "vanished"])
async def test_untracking_a_session_at_another_threads_id_keeps_that_threads_ids(how):
    # Session "wire" belongs to thread "owner", so thread "wire" runs on a
    # generated ID and its processed IDs are keyed "wire".
    service = InMemorySessionService()
    await native(service, "wire", state={THREAD_ID_STATE_KEY: "owner"})
    manager = SessionManager(session_service=service, use_thread_id_as_session_id=True)
    with patch.object(manager, "_start_cleanup_task"):
        _, wire_sid = await manager.get_or_create_session("wire", "app", "user")
        _, owner_sid = await manager.get_or_create_session("owner", "app", "user")
    assert wire_sid != "wire" and owner_sid == "wire"
    manager.mark_messages_processed("app", "wire", ["wire-seen"], user_id="user")
    await untrack_by(how, manager, service, owner_sid)
    assert await stored(service, wire_sid) is not None
    assert manager.get_processed_message_ids("app", "wire", user_id="user") == {
        "wire-seen"
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("how", ["delete", "vanished"])
async def test_untracking_clears_unscoped_ids_only_for_the_owning_thread(how):
    # Unscoped marks are cleared with the owning thread's session, as on main.
    service = InMemorySessionService()
    manager = SessionManager(session_service=service, use_thread_id_as_session_id=True)
    with patch.object(manager, "_start_cleanup_task"):
        for user in ("one", "two"):
            await manager.get_or_create_session("native", "app", user)
    for user in ("one", "two"):
        manager.mark_messages_processed("app", "native", [user], user_id=user)
    with pytest.warns(DeprecationWarning):
        manager.mark_messages_processed("app", "native", ["legacy"])
        manager.mark_messages_processed("app", "other", ["other-legacy"])
    await untrack_by(how, manager, service, "native", user="one")
    assert manager.get_processed_message_ids("app", "native", user_id="one") == set()
    assert manager.get_processed_message_ids("app", "native", user_id="two") == {"two"}
    assert manager.get_processed_message_ids("app", "other", user_id="two") == {
        "other-legacy"
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("how", ["delete", "vanished"])
async def test_unscoped_marks_do_not_skip_messages_in_a_recreated_session(how):
    service = InMemorySessionService()
    agent = ADKAgent(
        adk_agent=Agent(name="app", model="unused"),
        session_service=service,
        user_id="user",
        use_thread_id_as_session_id=True,
    )
    manager = agent._session_manager
    try:
        with patch.object(manager, "_start_cleanup_task"):
            await manager.get_or_create_session("t", "app", "user")
            with pytest.warns(DeprecationWarning):
                manager.mark_messages_processed("app", "t", ["m1"])
            await untrack_by(how, manager, service, "t")
            created, _ = await manager.get_or_create_session("t", "app", "user")
        assert created.events == []
        unseen = await agent._get_unseen_messages(run_input("t", "m1"))
        assert [m.id for m in unseen] == ["m1"]
    finally:
        await agent.close()


@pytest.mark.asyncio
async def test_tracking_cleanup_and_hitl_are_user_scoped():
    # Both users' created sessions share the backend ID "native".
    service = InMemorySessionService()
    manager = SessionManager(
        session_service=service,
        session_timeout_seconds=-1,
        use_thread_id_as_session_id=True,
    )
    with patch.object(manager, "_start_cleanup_task"):
        for user in ("one", "two"):
            _, sid = await manager.get_or_create_session(
                "native", "app", user,
                initial_state={"pending_tool_calls": ["pending"]},
            )
            assert sid == "native"
            manager.mark_messages_processed("app", "native", [user], user_id=user)
    assert manager.get_session_count() == 2
    assert manager.get_processed_message_ids("app", "native", user_id="one") == {"one"}
    await manager._cleanup_expired_sessions()
    assert len(manager._hitl_preserved_since) == 2
    first = await service.get_session(
        app_name="app", user_id="one", session_id="native"
    )
    await manager._delete_session(first)
    assert manager.get_session_count() == 1
    assert manager.get_user_session_count("two") == 1
    assert len(manager._hitl_preserved_since) == 1
    assert (
        manager.get_processed_message_ids("app", "native", user_id="one")
        == set()
    )
    assert manager.get_processed_message_ids("app", "native", user_id="two") == {"two"}
    assert (
        await service.get_session(app_name="app", user_id="one", session_id="native")
        is None
    )
    assert (
        await service.get_session(app_name="app", user_id="two", session_id="native")
        is not None
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("direct", [False, True])
async def test_tracking_a_found_native_session_at_user_limit_evicts_the_oldest(direct):
    service = InMemorySessionService()
    await native(service)
    manager = SessionManager(
        session_service=service,
        max_sessions_per_user=1,
        use_thread_id_as_session_id=direct,
    )
    with patch.object(manager, "_start_cleanup_task"):
        _, t1 = await manager.get_or_create_session("t1", "app", "user")
        session, sid = await manager.get_or_create_session("native", "app", "user")
    assert sid == "native"
    assert session.events[0].id == "history"
    assert manager._session_keys == {("app", "user", "native")}
    assert await stored(service, t1) is None
    assert (await stored(service, "native")).events[0].id == "history"


@pytest.mark.asyncio
@pytest.mark.parametrize("direct", [False, True])
async def test_continuing_after_restart_at_user_limit_keeps_the_limit(direct):
    # A session from an earlier process is untracked here. Starting to track
    # it evicts the oldest tracked session, so the count never exceeds 1.
    service = InMemorySessionService()
    earlier = SessionManager(
        session_service=service, use_thread_id_as_session_id=direct
    )
    with patch.object(earlier, "_start_cleanup_task"):
        _, a = await earlier.get_or_create_session("A", "app", "user")
    manager = SessionManager(
        session_service=service,
        max_sessions_per_user=1,
        use_thread_id_as_session_id=direct,
    )
    with patch.object(manager, "_start_cleanup_task"):
        _, b = await manager.get_or_create_session("B", "app", "user")
        assert (await manager.get_or_create_session("A", "app", "user"))[1] == a
        assert manager._session_keys == {("app", "user", a)}
        assert await stored(service, b) is None
        # Continuing a tracked session never evicts.
        assert (await manager.get_or_create_session("A", "app", "user"))[1] == a
        assert manager._session_keys == {("app", "user", a)}
        for thread_id in ("C", "D"):
            _, sid = await manager.get_or_create_session(thread_id, "app", "user")
            assert manager._session_keys == {("app", "user", sid)}
    assert await stored(service, a) is None


@pytest.mark.asyncio
@pytest.mark.parametrize("direct", [False, True])
async def test_found_sessions_are_tracked(direct):
    service = InMemorySessionService()
    await native(service, "n1")
    manager = SessionManager(
        session_service=service, use_thread_id_as_session_id=direct
    )
    with patch.object(manager, "_start_cleanup_task"):
        for _ in range(2):
            _, sid = await manager.get_or_create_session("n1", "app", "user")
            assert sid == "n1"
    assert manager._session_keys == {("app", "user", "n1")}
    assert manager.get_session_count() == 1


async def stored(svc, sid, user="user"):
    return await svc.get_session(app_name="app", user_id=user, session_id=sid)


@pytest.mark.asyncio
@pytest.mark.parametrize("direct", [False, True])
async def test_expiry_cleanup_never_deletes_adopted_native_session(direct):
    service = InMemorySessionService()
    await native(service)
    memory = RecordingMemory()
    manager = SessionManager(
        session_service=service,
        memory_service=memory,
        session_timeout_seconds=-1,
        use_thread_id_as_session_id=direct,
    )
    assert manager._delete_session_on_cleanup is True
    with patch.object(manager, "_start_cleanup_task"):
        await manager.get_or_create_session("native", "app", "user")
        _, fresh = await manager.get_or_create_session("fresh", "app", "user")
    assert manager.get_session_count() == 2
    await manager._cleanup_expired_sessions()
    assert manager.get_session_count() == 0
    kept = await stored(service, "native")
    assert kept.events[0].id == "history"
    assert kept.state["todo"] == "keep"
    assert await stored(service, fresh) is None
    assert sorted(memory.saved) == sorted(["native", fresh])


@pytest.mark.asyncio
@pytest.mark.parametrize("direct", [False, True])
async def test_eviction_never_deletes_adopted_native_session(direct):
    service = InMemorySessionService()
    await native(service)
    memory = RecordingMemory()
    manager = SessionManager(
        session_service=service,
        memory_service=memory,
        max_sessions_per_user=1,
        use_thread_id_as_session_id=direct,
    )
    with patch.object(manager, "_start_cleanup_task"):
        await manager.get_or_create_session("native", "app", "user")
        assert manager._session_keys == {("app", "user", "native")}
        _, first = await manager.get_or_create_session("first", "app", "user")
        # Evicted from tracking only.
        assert manager._session_keys == {("app", "user", first)}
        assert memory.saved == ["native"]
        kept = await stored(service, "native")
        assert kept.events[0].id == "history"
        assert kept.state["todo"] == "keep"
        await manager.get_or_create_session("second", "app", "user")
    assert manager.get_user_session_count("user") == 1
    assert memory.saved == ["native", first]
    assert await stored(service, first) is None
    assert (await stored(service, "native")).events[0].id == "history"


@pytest.mark.asyncio
async def test_scope_keyed_helpers_require_the_extracted_app_name():
    # The extractor puts the session under "tenant", not the agent name "app".
    service = InMemorySessionService()
    agent = adapter(
        service,
        app_name_extractor=lambda i: i.forwarded_props["tenant"],
        user_id="user",
    )
    input = RunAgentInput(
        thread_id="wire",
        run_id="run",
        messages=[],
        state={},
        tools=[],
        context=[],
        forwarded_props={"tenant": "tenant"},
    )
    app_name = agent._get_app_name(input)
    assert app_name == "tenant" != agent._adk_agent.name
    await agent._ensure_session_exists(app_name, "user", "wire", {})
    await agent._add_pending_tool_call_with_context("wire", "call", app_name, "user")

    metadata = agent._get_session_metadata("wire", "user", app_name=app_name)
    assert metadata is not None and metadata[1] == "tenant"
    assert agent._get_backend_session_id("wire", "user", app_name=app_name) == metadata[0]
    assert await agent._get_pending_tool_call_ids("wire", "user", app_name=app_name) == ["call"]
    assert await agent._has_pending_tool_calls("wire", "user", app_name=app_name) is True

    # The agent-name scope a default would pick holds nothing for this thread.
    assert agent._get_session_metadata("wire", "user", app_name="app") is None
    assert await agent._has_pending_tool_calls("wire", "user", app_name="app") is False

    # Omitting app_name, or passing it positionally, fails instead of guessing.
    for call in (
        lambda: agent._get_session_metadata("wire", "user"),
        lambda: agent._get_backend_session_id("wire", "user"),
        lambda: agent._get_session_metadata("wire", "user", app_name),
    ):
        with pytest.raises(TypeError):
            call()
    for coro_fn in (
        lambda: agent._get_pending_tool_call_ids("wire", "user"),
        lambda: agent._has_pending_tool_calls("wire", "user"),
        lambda: agent._remove_pending_tool_call("wire", "call", "user"),
    ):
        with pytest.raises(TypeError):
            await coro_fn()

    await agent._remove_pending_tool_call("wire", "call", "user", app_name=app_name)
    assert await agent._has_pending_tool_calls("wire", "user", app_name=app_name) is False


@pytest.mark.asyncio
@pytest.mark.parametrize("direct", [False, True])
async def test_native_id_mapped_to_another_thread_is_not_adopted(direct, caplog):
    service = InMemorySessionService()
    await native(service, "wire", state={THREAD_ID_STATE_KEY: "owner", "todo": "a"})
    manager = SessionManager(
        session_service=service, use_thread_id_as_session_id=direct
    )
    with caplog.at_level(logging.WARNING, logger="ag_ui_adk.session_manager"):
        assert await manager.resolve_existing_session("wire", "app", "user") is None
    assert "belongs to AG-UI thread owner" in caplog.text
    with patch.object(manager, "_start_cleanup_task"):
        created, sid = await manager.get_or_create_session("wire", "app", "user")
        assert sid != "wire"
        assert created.state[THREAD_ID_STATE_KEY] == "wire"
        assert created.events == []
        again, again_sid = await manager.get_or_create_session("wire", "app", "user")
        owner, owner_sid = await manager.get_or_create_session("owner", "app", "user")
    assert again_sid == sid
    assert owner_sid == "wire"
    assert owner.state == {THREAD_ID_STATE_KEY: "owner", "todo": "a"}
    assert owner.events[0].id == "history"
    assert (
        len((await service.list_sessions(app_name="app", user_id="user")).sessions) == 2
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("direct", [False, True])
async def test_native_id_mapped_to_the_same_thread_is_adopted(direct):
    service = InMemorySessionService()
    await native(service, "wire", state={THREAD_ID_STATE_KEY: "wire", "todo": "a"})
    manager = SessionManager(
        session_service=service, use_thread_id_as_session_id=direct
    )
    with patch.object(manager, "_start_cleanup_task"):
        selected, sid = await manager.get_or_create_session("wire", "app", "user")
    assert sid == selected.id == "wire"
    assert selected.events[0].id == "history"
    assert (
        len((await service.list_sessions(app_name="app", user_id="user")).sessions) == 1
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("direct", [False, True])
async def test_direct_lookup_without_list_sessions_never_adopts_other_thread(direct):
    service = InMemorySessionService()
    await native(service, "wire", state={THREAD_ID_STATE_KEY: "owner"})
    manager = SessionManager(
        session_service=service, use_thread_id_as_session_id=direct
    )
    with patch.object(manager, "_list_user_sessions", return_value=None):
        assert await manager.resolve_existing_session("wire", "app", "user") is None
        with patch.object(manager, "_start_cleanup_task"):
            _, sid = await manager.get_or_create_session("wire", "app", "user")
    assert sid != "wire"


@pytest.mark.asyncio
async def test_cold_state_endpoint_does_not_read_another_threads_session():
    service = InMemorySessionService()
    await native(service, "wire", state={THREAD_ID_STATE_KEY: "owner"})
    agent = adapter(service, app_name="app", user_id="user")
    app = FastAPI()
    add_adk_fastapi_endpoint(app, agent)
    with TestClient(app) as client:
        response = client.post("/agents/state", json={"threadId": "wire"})
    assert response.status_code == 200
    assert response.json()["threadExists"] is False
    assert response.json()["messages"] == []


@pytest.mark.asyncio
async def test_cold_run_does_not_inherit_another_threads_pending_calls():
    service = InMemorySessionService()
    await native(
        service,
        "wire",
        state={THREAD_ID_STATE_KEY: "owner", "pending_tool_calls": ["owner-call"]},
    )
    agent = adapter(service, app_name="app", user_id="user")
    input = RunAgentInput(
        thread_id="wire",
        run_id="run",
        messages=[],
        state={},
        tools=[],
        context=[],
        forwarded_props={},
    )

    async def check_hydration(_input):
        assert await agent._has_pending_tool_calls("wire", "user", app_name="app") is False
        return []

    with patch.object(agent, "_get_unseen_messages", side_effect=check_hydration):
        events = [event async for event in agent.run(input)]
    assert events[-1].type == "RUN_FINISHED"
    owner = await stored(service, "wire")
    assert owner.state["pending_tool_calls"] == ["owner-call"]


# Two runs that share a thread id but differ in app (same user) or in user
# (same app). Each pair must resolve, cache, run, and record under its own scope.
SCOPE_PAIRS = [
    pytest.param(("first", "one"), ("second", "one"), id="cross-app"),
    pytest.param(("app", "one"), ("app", "two"), id="cross-user"),
]


def scoped_recording_agent(service, seen, **kwargs):
    """An adapter whose app and user come from the request, running a model-free
    agent that records the session it was handed and writes the run's scope."""
    from google.adk.agents import BaseAgent
    from google.adk.events import EventActions

    class RecordingAgent(BaseAgent):
        async def _run_async_impl(self, ctx):
            seen.append(
                {
                    "id": ctx.session.id,
                    "app": ctx.session.app_name,
                    "user": ctx.session.user_id,
                    "state": dict(ctx.session.state),
                    "texts": [
                        p.text
                        for e in ctx.session.events
                        if e.content
                        for p in e.content.parts or []
                        if p.text
                    ],
                }
            )
            owner = f"{ctx.session.app_name}/{ctx.session.user_id}"
            yield Event(
                invocation_id=ctx.invocation_id,
                author=self.name,
                content=types.Content(
                    role="model", parts=[types.Part(text=f"reply for {owner}")]
                ),
                actions=EventActions(state_delta={"owner": owner}),
            )

    return ADKAgent(
        adk_agent=RecordingAgent(name="recorder"),
        app_name_extractor=lambda i: i.forwarded_props["app"],
        user_id_extractor=lambda i: i.forwarded_props["user"],
        session_service=service,
        delete_session_on_cleanup=False,
        **kwargs,
    )


def scoped_run(app, user, run_id="run", message_id="shared-message"):
    return RunAgentInput(
        thread_id="wire",
        run_id=run_id,
        messages=[UserMessage(id=message_id, content=f"Hello from {app}/{user}")],
        state={},
        tools=[],
        context=[],
        forwarded_props={"app": app, "user": user},
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("direct", [False, True])
@pytest.mark.parametrize("first_scope,second_scope", SCOPE_PAIRS)
async def test_same_thread_in_another_scope_runs_in_its_own_session(
    first_scope, second_scope, direct
):
    service = InMemorySessionService()
    seen = []
    agent = scoped_recording_agent(
        service, seen, use_thread_id_as_session_id=direct
    )
    try:
        for app, user in (first_scope, second_scope):
            events = [e async for e in agent.run(scoped_run(app, user))]
            assert [e.type for e in events][-1] == "RUN_FINISHED", events

        assert len(seen) == 2, "the second scope's message was filtered as seen"
        first, second = seen
        for record, (app, user) in zip(seen, (first_scope, second_scope)):
            assert (record["app"], record["user"]) == (app, user)
            assert "owner" not in record["state"]
            assert record["texts"] == [f"Hello from {app}/{user}"]

        for app, user in (first_scope, second_scope):
            sessions = (
                await service.list_sessions(app_name=app, user_id=user)
            ).sessions
            assert len(sessions) == 1
            stored_session = await service.get_session(
                app_name=app, user_id=user, session_id=sessions[0].id
            )
            assert stored_session.state["owner"] == f"{app}/{user}"
            assert agent._session_lookup_cache[("wire", user, app)] == (
                sessions[0].id, app, user
            )
            assert agent._session_manager.get_processed_message_ids(
                app, "wire", user_id=user
            ) == {"shared-message"}
        assert len(agent._session_lookup_cache) == 2
        assert agent._active_executions == {}
    finally:
        await agent.close()
        if agent._session_manager._cleanup_task:
            agent._session_manager._cleanup_task.cancel()


@pytest.mark.asyncio
@pytest.mark.parametrize("first_scope,second_scope", SCOPE_PAIRS)
async def test_warm_cache_never_serves_another_scopes_session(
    first_scope, second_scope
):
    """The first scope's thread maps to a backend session; the second owns a
    native session of the thread's id. A warm cache must serve each its own."""
    service = InMemorySessionService()
    first_app, first_user = first_scope
    await native(
        service,
        "mapped",
        first_app,
        first_user,
        {THREAD_ID_STATE_KEY: "wire", "todo": f"{first_app}/{first_user}"},
    )
    await native(service, "wire", *second_scope, {"todo": "/".join(second_scope)})
    seen = []
    agent = scoped_recording_agent(service, seen)
    try:
        for run_id, (app, user) in enumerate((first_scope, second_scope)):
            events = [
                e async for e in agent.run(scoped_run(app, user, run_id=str(run_id)))
            ]
            assert [e.type for e in events][-1] == "RUN_FINISHED", events
        assert [(r["id"], r["app"], r["user"], r["state"]["todo"]) for r in seen] == [
            ("mapped", *first_scope, "/".join(first_scope)),
            ("wire", *second_scope, "/".join(second_scope)),
        ]
        assert "Native history" in seen[1]["texts"]
        for sid, (app, user) in (("mapped", first_scope), ("wire", second_scope)):
            after = await service.get_session(
                app_name=app, user_id=user, session_id=sid
            )
            assert after.state["owner"] == f"{app}/{user}"
            assert agent._session_lookup_cache[("wire", user, app)] == (sid, app, user)
    finally:
        await agent.close()
        if agent._session_manager._cleanup_task:
            agent._session_manager._cleanup_task.cancel()


@pytest.mark.parametrize("first_scope,second_scope", SCOPE_PAIRS)
def test_state_endpoint_cache_hit_is_read_under_the_requesting_scope(
    first_scope, second_scope
):
    """The endpoint's cache fast path must key on the resolved app and user.

    The first scope warms the cache; the second, which has no session for the
    thread, must see an empty thread rather than the first scope's state."""
    service = InMemorySessionService()
    asyncio.run(native(service, "wire", *first_scope, {"todo": "first-secret"}))
    agent = adapter(service)

    async def identity(request, _input):
        return {
            "app_name": request.headers["x-app"],
            "user_id": request.headers["x-user"],
        }

    app = FastAPI()
    add_adk_fastapi_endpoint(app, agent, extract_state_from_request=identity)

    def read_state(scope):
        return client.post(
            "/agents/state",
            headers={"x-app": scope[0], "x-user": scope[1]},
            json={"threadId": "wire"},
        )

    with TestClient(app) as client:
        first = read_state(first_scope)
        assert first.status_code == 200
        assert first.json()["state"]["todo"] == "first-secret"
        with patch.object(
            agent, "_get_session_metadata", wraps=agent._get_session_metadata
        ) as lookup:
            second = read_state(second_scope)
        assert second.status_code == 200
        assert second.json() == {
            "threadId": "wire",
            "threadExists": False,
            "state": {},
            "messages": [],
        }
        lookup.assert_called_once_with(
            "wire", second_scope[1], app_name=second_scope[0]
        )
        first_key = ("wire", first_scope[1], first_scope[0])
        assert agent._session_lookup_cache == {
            first_key: ("wire", first_scope[0], first_scope[1])
        }

        # The first scope's warm fast path still reads its own session.
        again = read_state(first_scope)
        assert again.json()["state"]["todo"] == "first-secret"


class RecordingMemory(InMemoryMemoryService):
    def __init__(self):
        super().__init__()
        self.saved = []

    async def add_session_to_memory(self, session):
        self.saved.append(session.id)


async def continued_sessions(service):
    """A native session and one an earlier process created for thread "old"."""
    await native(service, "n1")
    await native(service, "s1", state={THREAD_ID_STATE_KEY: "old", "todo": "keep"})
    return {"n1": "n1", "old": "s1"}


@pytest.mark.asyncio
@pytest.mark.parametrize("direct", [False, True])
async def test_new_thread_at_limit_leaves_continued_sessions_alone(direct):
    service = InMemorySessionService()
    threads = await continued_sessions(service)
    memory = RecordingMemory()
    manager = SessionManager(
        session_service=service,
        memory_service=memory,
        max_sessions_per_user=1,
        session_timeout_seconds=-1,
        use_thread_id_as_session_id=direct,
    )
    with patch.object(manager, "_start_cleanup_task"):
        for thread_id, sid in threads.items():
            _, resolved = await manager.get_or_create_session(thread_id, "app", "user")
            assert resolved == sid
        _, new = await manager.get_or_create_session("new", "app", "user")
        await manager._cleanup_expired_sessions()
    assert manager.get_session_count() == 0
    assert sorted(memory.saved) == sorted(["n1", "s1", new])
    assert await stored(service, new) is None
    # The native session is never deleted. The stamped one is the
    # middleware's, so eviction or expiry deletes it.
    assert (await stored(service, "n1")).events[0].id == "history"
    assert await stored(service, "s1") is None


def model_free_agent(service, **kwargs):
    from google.adk.agents import BaseAgent

    class ReplyAgent(BaseAgent):
        async def _run_async_impl(self, ctx):
            yield Event(
                invocation_id=ctx.invocation_id,
                author=self.name,
                content=types.Content(role="model", parts=[types.Part(text="ok")]),
            )

    return ADKAgent(
        adk_agent=ReplyAgent(name="app"),
        app_name="app",
        user_id="user",
        session_service=service,
        **kwargs,
    )


def run_input(thread_id, message_id):
    return RunAgentInput(
        thread_id=thread_id,
        run_id=f"run-{message_id}",
        messages=[UserMessage(id=message_id, content="hi")],
        state={},
        tools=[],
        context=[],
        forwarded_props={},
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("direct", [False, True])
async def test_runs_on_continued_sessions_are_not_evicted_by_a_new_thread(direct):
    service = InMemorySessionService()
    threads = await continued_sessions(service)
    memory = RecordingMemory()
    agent = model_free_agent(
        service,
        memory_service=memory,
        max_sessions_per_user=1,
        use_thread_id_as_session_id=direct,
    )
    try:
        for turn in ("a", "b"):
            for thread_id in threads:
                run = agent.run(run_input(thread_id, f"{thread_id}-{turn}"))
                events = [e async for e in run]
                assert events[-1].type == "RUN_FINISHED"
        events = [e async for e in agent.run(run_input("new", "new-a"))]
        assert events[-1].type == "RUN_FINISHED"
        assert memory.saved == []
        for sid in threads.values():
            assert (await stored(service, sid)).events[0].id == "history"
    finally:
        await agent.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("direct", [False, True])
async def test_continued_sessions_processed_ids_survive_new_thread_eviction(direct):
    # The native session stays in the backend, so clearing its processed IDs
    # would replay the thread's history into it on the next run.
    service = InMemorySessionService()
    await native(service, "n1")
    manager = SessionManager(
        session_service=service,
        max_sessions_per_user=1,
        use_thread_id_as_session_id=direct,
    )
    with patch.object(manager, "_start_cleanup_task"):
        await manager.get_or_create_session("n1", "app", "user")
        manager.mark_messages_processed("app", "n1", ["n1-seen"], user_id="user")
        await manager.get_or_create_session("new", "app", "user")
    assert ("app", "user", "n1") not in manager._session_keys
    assert (await stored(service, "n1")).events[0].id == "history"
    assert manager.get_processed_message_ids("app", "n1", user_id="user") == {"n1-seen"}


@pytest.mark.asyncio
@pytest.mark.parametrize("direct", [False, True])
async def test_created_sessions_obey_the_user_limit(direct):
    service = InMemorySessionService()
    memory = RecordingMemory()
    manager = SessionManager(
        session_service=service,
        memory_service=memory,
        max_sessions_per_user=2,
        use_thread_id_as_session_id=direct,
    )
    with patch.object(manager, "_start_cleanup_task"):
        ids = [
            (await manager.get_or_create_session(t, "app", "user"))[1]
            for t in ("t1", "t2")
        ]
        # Continuing a created session neither re-counts nor evicts.
        assert (await manager.get_or_create_session("t1", "app", "user"))[1] == ids[0]
        assert manager.get_user_session_count("user") == 2
        assert memory.saved == []
        # A third creation evicts the least recently updated session.
        _, third = await manager.get_or_create_session("t3", "app", "user")
    assert manager._session_keys == {("app", "user", ids[1]), ("app", "user", third)}
    assert memory.saved == [ids[0]]
    assert await stored(service, ids[0]) is None
    assert await stored(service, ids[1]) is not None
