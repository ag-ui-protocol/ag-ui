"""Which Flow state fields a request can write, through the real endpoints."""

import json
import logging
from pathlib import Path
from unittest.mock import patch

import httpx
import litellm
import pytest
from crewai.flow.flow import Flow, listen, start
from crewai.flow.persistence import persist
from crewai.flow.persistence.sqlite import SQLiteFlowPersistence
from fastapi import FastAPI

from ag_ui.core import RunAgentInput
from ag_ui_crewai import crews as crews_module
from ag_ui_crewai._checkpoint import build_checkpoint_kwargs
from ag_ui_crewai.endpoint import (
    add_crewai_crew_fastapi_endpoint,
    add_crewai_flow_fastapi_endpoint,
)
from ag_ui_crewai.sdk import CopilotKitState


class _RecipeState(CopilotKitState):
    ui_theme: str = "light"
    servings: int = 2
    category: str = "soup"
    result: str = ""


def _describe(state):
    state.result = f"{state.category} for {state.servings}"


def _regular_flow(store):
    @persist(persistence=store)
    class _RecipeFlow(Flow[_RecipeState]):
        @start()
        def describe(self):
            _describe(self.state)

    return _RecipeFlow(persistence=store)


def _conversational_flow(store):
    from crewai.experimental.conversational import ConversationConfig

    @persist(persistence=store)
    @ConversationConfig(defer_trace_finalization=False)
    class _RecipeConversation(Flow[_RecipeState]):
        conversational = True

        @start()
        def describe(self):
            _describe(self.state)

        def route_turn(self, _context):
            return "ag_ui_complete"

        @listen("ag_ui_complete")
        def finish(self):
            return None

    return _RecipeConversation(persistence=store)


@pytest.fixture(params=["regular", "conversational"])
def serve(request, tmp_path):
    """Build an app around one persisted Flow, with the given endpoint options."""
    store = SQLiteFlowPersistence(str(tmp_path / "flows.db"))
    conversational = request.param == "conversational"
    build = _conversational_flow if conversational else _regular_flow

    def _serve(**options):
        app = FastAPI()
        add_crewai_flow_fastapi_endpoint(
            app, build(store), "/flow", conversational=conversational, **options
        )
        return app, store

    return _serve


def _body(run_id, *, state=None, forwarded_props=None):
    return {
        "threadId": "thread-1",
        "runId": run_id,
        "state": state or {},
        "messages": [{"id": run_id, "role": "user", "content": "check"}],
        "tools": [],
        "context": [],
        "forwardedProps": forwarded_props or {},
    }


async def _turn(app, run_id, **channels):
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        response = await client.post("/flow", json=_body(run_id, **channels))
    assert response.status_code == 200
    events = [
        json.loads(line.removeprefix("data:").strip())
        for line in response.text.splitlines()
        if line.startswith("data:")
    ]
    assert events[-1]["type"] == "RUN_FINISHED", events[-1]
    return [e["snapshot"] for e in events if e["type"] == "STATE_SNAPSHOT"]


def _fields(record):
    return {key: record[key] for key in ("ui_theme", "servings", "category", "result")}


_FIRST = {
    "ui_theme": "light",
    "servings": 2,
    "category": "soup",
    "result": "soup for 2",
}
_UNLISTED = {"servings": 6, "category": "dessert"}


@pytest.mark.parametrize(
    ("options", "channel"),
    [
        ({"client_state_keys": ["ui_theme"]}, "state"),
        ({"client_state_keys": ["ui_theme"]}, "forwarded_props"),
        ({}, "forwarded_props"),
    ],
    ids=["listed-state", "listed-forwarded_props", "unset-forwarded_props"],
)
async def test_request_leaves_other_fields_as_stored(serve, options, channel):
    app, store = serve(**options)
    await _turn(app, "run-1")
    assert _fields(store.load_state("thread-1")) == _FIRST

    await _turn(app, "run-2", **{channel: _UNLISTED})

    assert _fields(store.load_state("thread-1")) == _FIRST


async def test_request_updates_any_field_through_state_by_default(serve):
    app, store = serve()
    snapshots = await _turn(app, "run-1")
    # The client is shown every field of the state, not only the shared one.
    assert _fields(snapshots[-1]) == _FIRST

    await _turn(app, "run-2", state={"ui_theme": "dark"})

    assert _fields(store.load_state("thread-1")) == {**_FIRST, "ui_theme": "dark"}


@pytest.mark.parametrize(
    "channels",
    [{"state": {"ui_theme": "dark"}}, {"forwarded_props": {"uiTheme": "dark"}}],
    ids=["state", "forwarded_props"],
)
async def test_request_updates_a_listed_field(serve, channels):
    app, store = serve(client_state_keys=["ui_theme"])
    await _turn(app, "run-1")

    await _turn(app, "run-2", **channels)

    assert _fields(store.load_state("thread-1")) == {**_FIRST, "ui_theme": "dark"}


@pytest.mark.parametrize(
    "props",
    [
        {"ui_theme": "exact", "uiTheme": "converted"},
        {"uiTheme": "converted", "ui_theme": "exact"},
    ],
    ids=["exact-first", "exact-last"],
)
async def test_the_exact_name_wins_over_a_converted_one(serve, props):
    app, store = serve(client_state_keys=["ui_theme"])

    await _turn(app, "run-1", forwarded_props=props)

    assert store.load_state("thread-1")["ui_theme"] == "exact"


async def test_an_empty_list_leaves_every_field_as_stored(serve):
    app, store = serve(client_state_keys=[])
    await _turn(app, "run-1")

    changed = {"ui_theme": "dark", **_UNLISTED}
    await _turn(app, "run-2", state=changed, forwarded_props=changed)

    assert _fields(store.load_state("thread-1")) == _FIRST


async def test_checkpoint_restore_applies_the_listed_fields_only(monkeypatch, tmp_path):
    from crewai.state.runtime import RuntimeState

    monkeypatch.setenv("CREWAI_CHECKPOINT", "1")
    monkeypatch.setenv("CREWAI_CHECKPOINT_DIR", str(tmp_path))
    seen = []

    class _RestoredFlow(Flow):
        @start()
        def observe(self):
            seen.append({k: self.state.get(k) for k in ("ui_theme", "category")})

    source = _RestoredFlow()
    source.state.update({"id": "thread-1", "ui_theme": "light", "category": "soup"})
    request = RunAgentInput.model_validate(_body("run-1"))
    location = build_checkpoint_kwargs(source, request)["from_checkpoint"].location
    saved = RuntimeState(root=[source]).checkpoint(location)

    app = FastAPI()
    add_crewai_flow_fastapi_endpoint(
        app, _RestoredFlow(), "/flow", client_state_keys=["ui_theme"]
    )
    await _turn(
        app,
        "run-2",
        state={"ui_theme": "dark", "category": "dessert"},
        forwarded_props={"checkpoint_id": Path(saved).stem, "category": "dessert"},
    )

    assert seen == [{"ui_theme": "dark", "category": "soup"}]


@pytest.mark.parametrize(
    ("options", "channel", "reaches_prompt"),
    [
        ({}, "state", True),
        ({}, "forwarded_props", False),
        ({"client_state_keys": []}, "state", False),
        ({"client_state_keys": ["inputs"]}, "state", True),
    ],
    ids=["unset-state", "unset-forwarded_props", "empty-state", "listed-state"],
)
async def test_crew_endpoint_applies_the_same_rule(options, channel, reaches_prompt):
    from tests.test_crew_chat import _make_real_crewbase, _stub_llm_network

    prompts = []

    async def _completion(**kwargs):
        prompts.append(kwargs["messages"][0]["content"])
        return await litellm.acompletion(**{**kwargs, "mock_response": "hello"})

    app = FastAPI()
    with _stub_llm_network(), patch.object(crews_module, "acompletion", _completion):
        add_crewai_crew_fastapi_endpoint(
            app, _make_real_crewbase(cls_name="InputCrew"), "/flow", **options
        )
        await _turn(app, "run-1", **{channel: {"inputs": {"topic": "tides"}}})

    assert len(prompts) == 1
    assert ("tides" in prompts[0]) is reaches_prompt


async def test_shared_state_example_reads_client_state_by_default():
    from agents import shared_state

    prompts = []

    async def _completion(**kwargs):
        prompts.append(kwargs["messages"][0]["content"])
        return await litellm.acompletion(**{**kwargs, "mock_response": "done"})

    recipe = {
        "title": "Harbor soup",
        "skill_level": "Beginner",
        "cooking_time": "15 min",
    }
    app = FastAPI()
    add_crewai_flow_fastapi_endpoint(app, shared_state.SharedStateFlow(), "/flow")
    with patch.object(shared_state, "acompletion", _completion):
        snapshots = await _turn(app, "run-1", state={"recipe": recipe})

    assert "Harbor soup" in prompts[0]
    assert snapshots[-1]["recipe"]["title"] == "Harbor soup"


async def test_dropped_fields_are_logged_by_name_only(serve, caplog):
    app, _store = serve(client_state_keys=["ui_theme"])
    with caplog.at_level(logging.DEBUG, logger="ag_ui_crewai._client_state"):
        await _turn(
            app,
            "run-1",
            state={"category": "value-one", "ui_theme": "dark", "copilotkit": {}},
            forwarded_props={"servings": "value-two", "injectA2UITool": False},
        )
        await _turn(app, "run-2", forwarded_props={"x" * 101: "value-two"})

    records = [r for r in caplog.records if r.name == "ag_ui_crewai._client_state"]
    assert [r.levelno for r in records] == [logging.WARNING, logging.DEBUG]
    first = records[0].getMessage()
    assert "state=['category'] forwardedProps=['servings']" in first
    assert "value-" not in first
    assert f"['{'x' * 100}']" in records[1].getMessage()


@pytest.mark.parametrize("keys", ["category", b"category", 3, [1]])
def test_a_wrong_typed_list_fails_at_registration(keys):
    with pytest.raises(ValueError, match="client_state_keys"):
        add_crewai_flow_fastapi_endpoint(
            FastAPI(), Flow(), "/flow", client_state_keys=keys
        )
