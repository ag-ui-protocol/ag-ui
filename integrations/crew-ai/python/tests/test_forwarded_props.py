"""Reading the request's ``forwardedProps`` from Flow and crew code."""

import asyncio
import json
import threading
from contextvars import copy_context
from unittest.mock import patch

import httpx
import pytest
from crewai import Agent, Crew, Task
from crewai.flow.flow import Flow, listen, start
from crewai.flow.persistence import persist
from crewai.flow.persistence.sqlite import SQLiteFlowPersistence
from crewai.llms.base_llm import BaseLLM
from crewai.tools import tool
from fastapi import FastAPI
from litellm import ModelResponse
from starlette.requests import ClientDisconnect

import ag_ui_crewai
from ag_ui_crewai import crews as crews_module
from ag_ui_crewai.context import forwarded_props_context
from ag_ui_crewai.endpoint import (
    _ClosingStreamingResponse,
    add_crewai_crew_fastapi_endpoint,
    add_crewai_flow_fastapi_endpoint,
)
from ag_ui_crewai.sdk import CopilotKitState
from tests.test_checkpointing import _isolate_checkpoint_bus
from tests.test_crew_chat import _stub_llm_network
from tests.test_persisted_state_input import _body

_MARKER = "forwarded-value"
_PROPS = {
    "modelTier": _MARKER,
    "uiTheme": "dark",
    "page_options": {"pageSize": [10, 20], "sortBy": None},
}


class _State(CopilotKitState):
    ui_theme: str = "light"
    page_options: dict = {}


def _flow(store, step, *, conversational):
    """A persisted Flow that runs ``step(state)`` in a sync and an async method."""

    class _Reader(Flow[_State]):
        @start()
        def read(self):
            step(self.state)

        @listen(read)
        async def read_again(self):
            step(self.state)

    if not conversational:
        return persist(persistence=store)(_Reader)(persistence=store)

    from crewai.experimental.conversational import ConversationConfig

    @persist(persistence=store)
    @ConversationConfig(defer_trace_finalization=False)
    class _Conversation(Flow[_State]):
        conversational = True

        @start()
        def read(self):
            step(self.state)

        def route_turn(self, _context):
            return "ag_ui_complete"

        @listen("ag_ui_complete")
        async def read_again(self):
            step(self.state)

    return _Conversation(persistence=store)


@pytest.fixture(params=["regular", "conversational"])
def serve(request, tmp_path):
    """Build an app around one persisted Flow that runs ``step``."""
    store = SQLiteFlowPersistence(str(tmp_path / "flows.db"))
    conversational = request.param == "conversational"

    def _serve(step, **options):
        app = FastAPI()
        add_crewai_flow_fastapi_endpoint(
            app,
            _flow(store, step, conversational=conversational),
            "/flow",
            conversational=conversational,
            **options,
        )
        return app, store

    return _serve


async def _post(app, props, thread_id="thread-1"):
    body = {
        **_body(f"run-{thread_id}"),
        "threadId": thread_id,
        "forwardedProps": props,
    }
    # As over a real connection: a failure in the stream only ends the response.
    transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        response = await client.post("/flow", json=body)
    return [
        json.loads(line.removeprefix("data:").strip())
        for line in response.text.splitlines()
        if line.startswith("data:")
    ]


async def _run(app, props, thread_id="thread-1"):
    events = await _post(app, props, thread_id)
    assert events[-1]["type"] == "RUN_FINISHED", events[-1]
    return events


async def test_flow_reads_props_without_them_entering_state(serve, tmp_path):
    seen = []

    def step(state):
        # No state field carries the custom property.
        assert _MARKER not in state.model_dump_json()
        props = ag_ui_crewai.get_forwarded_props()
        seen.append(json.loads(json.dumps(props)))
        # The caller owns what it gets: the next read is not affected.
        props["page_options"]["pageSize"].clear()
        props.clear()

    app, store = serve(step)
    events = await _run(app, _PROPS)

    assert seen == [_PROPS, _PROPS]
    assert any(event["type"] == "STATE_SNAPSHOT" for event in events)
    assert _MARKER not in json.dumps(events)
    saved = store.load_state("thread-1")
    assert (saved["ui_theme"], saved["page_options"]) == ("light", {})
    for path in tmp_path.glob("flows.db*"):
        assert _MARKER.encode() not in path.read_bytes()


async def test_null_props_read_as_an_empty_dict(serve):
    seen = []

    app, _store = serve(lambda _state: seen.append(ag_ui_crewai.get_forwarded_props()))
    await _run(app, None)

    assert seen == [{}, {}]


async def test_props_nested_too_deeply_to_copy_end_the_run_with_an_error(serve):
    nested = []
    for _ in range(600):
        nested = [nested]
    seen = []

    app, _store = serve(lambda _state: seen.append(ag_ui_crewai.get_forwarded_props()))
    events = await _post(app, {"tree": nested})

    assert [event["type"] for event in events][-1:] == ["RUN_ERROR"]
    assert events[-1]["code"] == "AGUI_CREWAI_FLOW_ERROR_RECURSIONERROR"
    # The next request is not affected.
    await _run(app, _PROPS)
    assert seen == [_PROPS, _PROPS]


# CrewAI's conversational ``stream_turn`` takes no checkpoint arguments.
@pytest.mark.parametrize("serve", ["regular"], indirect=True)
async def test_checkpoints_do_not_contain_props(serve, monkeypatch, tmp_path):
    _isolate_checkpoint_bus(monkeypatch)
    checkpoints = tmp_path / "checkpoints"
    monkeypatch.setenv("CREWAI_CHECKPOINT", "1")
    monkeypatch.setenv("CREWAI_CHECKPOINT_DIR", str(checkpoints))
    seen = []

    app, _store = serve(lambda _state: seen.append(ag_ui_crewai.get_forwarded_props()))
    await _run(app, _PROPS)

    assert seen == [_PROPS, _PROPS]
    files = [path for path in checkpoints.rglob("*") if path.is_file()]
    assert files
    assert all(_MARKER.encode() not in path.read_bytes() for path in files)


async def test_a_listed_prop_is_written_and_stays_readable_unchanged(serve):
    seen = []

    def step(state):
        state.page_options["pageSize"] = "changed in state"
        seen.append(ag_ui_crewai.get_forwarded_props())

    app, store = serve(step, client_state_keys=["ui_theme", "page_options"])
    await _run(app, _PROPS)

    assert seen == [_PROPS, _PROPS]
    saved = store.load_state("thread-1")
    assert saved["ui_theme"] == "dark"
    assert saved["page_options"]["pageSize"] == "changed in state"


async def test_concurrent_requests_read_their_own_props(serve):
    # Both requests are inside ``read`` at the same time before either one reads.
    both_running = threading.Barrier(2, timeout=30)
    waited = set()
    seen = {"thread-a": [], "thread-b": []}

    def step(state):
        if state.id not in waited:
            waited.add(state.id)
            both_running.wait()
        seen[state.id].append(ag_ui_crewai.get_forwarded_props())

    app, _store = serve(step)
    await asyncio.gather(
        *(_run(app, {"requestName": name}, thread_id=name) for name in seen)
    )

    assert seen == {name: [{"requestName": name}] * 2 for name in seen}
    # Outside a request there is nothing to read.
    assert ag_ui_crewai.get_forwarded_props() == {}


async def test_copied_context_expires_after_run(serve):
    contexts = []

    def step(_state):
        assert ag_ui_crewai.get_forwarded_props() == _PROPS
        contexts.append(copy_context())

    app, _store = serve(step)
    await _run(app, _PROPS)

    assert len(contexts) == 2
    for context in contexts:
        assert context.run(ag_ui_crewai.get_forwarded_props) == {}


async def _post_with_failing_body_write(app, error):
    """Call the ASGI app in this task and fail its first response body write."""
    body = json.dumps({**_body("run-1"), "forwardedProps": _PROPS}).encode()
    scope = {
        "type": "http",
        # From 2.4 on, Starlette streams the body in the task that called the app.
        "asgi": {"version": "3.0", "spec_version": "2.4"},
        "http_version": "1.1",
        "method": "POST",
        "scheme": "http",
        "path": "/flow",
        "raw_path": b"/flow",
        "root_path": "",
        "query_string": b"",
        "headers": [(b"content-type", b"application/json")],
        "client": ("test", 1),
        "server": ("test", 80),
    }
    failed_writes = []

    async def receive():
        return {"type": "http.request", "body": body, "more_body": False}

    async def send(message):
        if message["type"] == "http.response.body":
            failed_writes.append(message)
            raise error

    try:
        await app(scope, receive, send)
    finally:
        assert len(failed_writes) == 1


# Starlette reports a failed write as ``ClientDisconnect``.
_FAILED_WRITES = pytest.mark.parametrize(
    ("error", "raised"),
    [
        (OSError("closed"), ClientDisconnect),
        (asyncio.CancelledError(), asyncio.CancelledError),
    ],
    ids=["os-error", "cancelled"],
)


@_FAILED_WRITES
async def test_failed_body_write_restores_the_previous_props(serve, error, raised):
    app, _store = serve(lambda _state: None)
    forwarded_props_context.set({"caller": "previous"})

    with pytest.raises(raised):
        await _post_with_failing_body_write(app, error)

    assert ag_ui_crewai.get_forwarded_props() == {"caller": "previous"}


@_FAILED_WRITES
async def test_failed_body_write_with_run_guidance_restores_the_previous_props(
    error, raised
):
    class _Guided(Flow[_State]):
        @start()
        def read(self):
            return None

    app = FastAPI()
    add_crewai_flow_fastapi_endpoint(app, _Guided(), "/flow", enable_run_guidance=True)
    forwarded_props_context.set({"caller": "previous"})

    with pytest.raises(raised):
        await _post_with_failing_body_write(app, error)

    assert ag_ui_crewai.get_forwarded_props() == {"caller": "previous"}


class _Frames:
    """A response body iterator without ``aclose``."""

    def __aiter__(self):
        return self

    async def __anext__(self):
        return "frame"


class _FramesFailingToClose(_Frames):
    async def aclose(self):
        raise RuntimeError("close failed")


@pytest.mark.parametrize("frames", [_Frames, _FramesFailingToClose])
async def test_closing_the_stream_keeps_the_write_error(frames):
    async def send(message):
        if message["type"] == "http.response.body":
            raise OSError("closed")

    with pytest.raises(OSError, match="closed"):
        await _ClosingStreamingResponse(frames()).stream_response(send)


class _ToolCallingLLM(BaseLLM):
    """Calls the crew's tool once, then answers. No network."""

    def call(self, messages, *_args, **_kwargs):
        if "Observation:" in json.dumps(messages, default=str).split("Begin!")[-1]:
            return "Thought: I know the answer.\nFinal Answer: done"
        return "Thought: I need the tool.\nAction: read_props\nAction Input: {}"


@pytest.fixture
def crew_app():
    """An app around a real crew whose tool reads the props, and what it read."""
    seen = []

    @tool("read_props")
    def read_props() -> str:
        """Read the forwarded properties."""
        seen.append(ag_ui_crewai.get_forwarded_props())
        return "read"

    class _PropsCrew:
        name = "PropsCrew"

        def crew(self):
            agent = Agent(
                role="reader",
                goal="read",
                backstory="reads",
                tools=[read_props],
                llm=_ToolCallingLLM(model="offline"),
            )
            task = Task(description="Read", expected_output="done", agent=agent)
            return Crew(agents=[agent], tasks=[task], chat_llm="gpt-4o")

    crew_call = {
        "id": "call-1",
        "type": "function",
        "function": {"name": "PropsCrew", "arguments": "{}"},
    }
    replies = [
        {"role": "assistant", "content": None, "tool_calls": [crew_call]},
        {"role": "assistant", "content": "finished"},
    ]

    async def _completion(**_kwargs):
        return ModelResponse(choices=[{"message": replies.pop(0)}])

    app = FastAPI()
    with _stub_llm_network(), patch.object(crews_module, "acompletion", _completion):
        add_crewai_crew_fastapi_endpoint(app, _PropsCrew(), "/flow")
        yield app, seen


async def test_tool_inside_the_crew_endpoint_reads_props(crew_app):
    app, seen = crew_app
    events = await _run(app, _PROPS)

    assert seen == [_PROPS]
    assert _MARKER not in json.dumps(events)


@_FAILED_WRITES
async def test_failed_crew_body_write_restores_the_previous_props(
    crew_app, error, raised
):
    app, _seen = crew_app
    forwarded_props_context.set({"caller": "previous"})

    with pytest.raises(raised):
        await _post_with_failing_body_write(app, error)

    assert ag_ui_crewai.get_forwarded_props() == {"caller": "previous"}
