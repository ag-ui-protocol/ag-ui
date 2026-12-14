"""Run guidance through the real Strands loop and OpenAI request formatter."""

import asyncio
import json
import runpy
import sys
from contextlib import aclosing
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
from ag_ui.core import RunAgentInput
from ag_ui_strands import StrandsAgent, StrandsAgentConfig, create_strands_app
from fastapi import HTTPException, Request
from strands import Agent, tool
from strands.models.model import Model
from strands.models.openai import OpenAIModel
from strands.session.file_session_manager import FileSessionManager

from tests.endpoint_helpers import sse_payloads, valid_run_input

ROLE = "OpenBot standing role"
GUIDANCE = "OpenBot granted tools guidance"
BASE = "Keep the original agent instructions."
CAPABILITY = {"custom": {"openbot.runGuidance": {"version": 1}}}
QUESTION = {"id": "user-1", "role": "user", "content": "Help with the test."}
APP_TOOL = {
    "name": "read_status",
    "description": "Read the status",
    "parameters": {"type": "object"},
}
STOCK_CHAT = Path(__file__).resolve().parents[1] / "examples/server/api/agentic_chat.py"


class RecordingModel(Model):
    def __init__(self, replies=(), *, synchronize=False):
        self.replies = iter(replies)
        self.calls = []
        self.prompt_blocks = []
        self.ready = asyncio.Event() if synchronize else None

    def get_config(self):
        return {}

    def update_config(self, **kwargs):
        pass

    async def structured_output(self, *args, **kwargs):
        raise NotImplementedError

    async def stream(self, messages, tool_specs=None, system_prompt=None, **kwargs):
        self.prompt_blocks.append(kwargs.get("system_prompt_content"))
        wire = OpenAIModel.format_request_messages(
            messages,
            system_prompt,
            system_prompt_content=kwargs.get("system_prompt_content"),
        )
        self.calls.append(wire)
        if self.ready is not None:
            if len(self.calls) == 2:
                self.ready.set()
            await asyncio.wait_for(self.ready.wait(), 5)
        action = next(self.replies, None)
        if isinstance(action, Exception):
            raise action
        yield {"messageStart": {"role": "assistant"}}
        if action:
            name, call_id = action
            yield {
                "contentBlockStart": {
                    "start": {"toolUse": {"name": name, "toolUseId": call_id}}
                }
            }
            yield {"contentBlockDelta": {"delta": {"toolUse": {"input": "{}"}}}}
        else:
            yield {"contentBlockStart": {"start": {}}}
            yield {"contentBlockDelta": {"delta": {"text": "OK"}}}
        yield {"contentBlockStop": {}}
        yield {"messageStop": {"stopReason": "tool_use" if action else "end_turn"}}
        yield {
            "metadata": {
                "usage": {"inputTokens": 1, "outputTokens": 1, "totalTokens": 2},
                "metrics": {"latencyMs": 1},
            }
        }


class StatefulRecordingModel(RecordingModel):
    @property
    def stateful(self):
        return True


def test_stateful_provider_cannot_advertise_run_guidance():
    with pytest.raises(ValueError, match="stateless Strands model"):
        app_for(StatefulRecordingModel())
    app_for(StatefulRecordingModel(), enabled=False)


async def test_stateful_thread_model_never_receives_guidance():
    model = StatefulRecordingModel()
    adapter = StrandsAgent(
        Agent(model=RecordingModel()),
        name="guidance",
        config=StrandsAgentConfig(run_guidance=True),
        agents_by_thread={"test-thread": Agent(model=model)},
    )
    input_data = RunAgentInput.model_validate(
        valid_run_input(messages=[QUESTION], context=entries("private"))
    )
    events = [event async for event in adapter.run(input_data)]
    assert events[-1].type == "RUN_ERROR"
    assert "stateless Strands model" in events[-1].message
    assert model.calls == []


def entries(label):
    return [
        {"description": ROLE, "value": f"role-{label}"},
        {"description": GUIDANCE, "value": f"guidance-{label}"},
        {"description": "Selected record", "value": f"ordinary-{label}"},
    ]


def legacy_rows(label):
    return [
        {"id": "standing-role:bot", "role": "system", "content": f"role-{label}"},
        {"id": "granted-tools:bot", "role": "system", "content": f"guidance-{label}"},
    ]


def app_for(model, *, enabled=True, tools=(), prompt=BASE, **options):
    adapter = StrandsAgent(
        Agent(model=model, system_prompt=prompt, tools=list(tools)),
        name="guidance",
        config=StrandsAgentConfig(run_guidance=enabled),
    )
    return create_strands_app(adapter, "/agent", cors_enabled=False, **options)


def client_for(app):
    return httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1"
    )


async def run(client, *, headers=None, path="/agent", **updates):
    response = await client.post(
        path,
        headers=headers,
        json=valid_run_input(**{"messages": [QUESTION], **updates}),
    )
    assert response.status_code == 200, response.text
    events = sse_payloads(response.text)
    assert events[-1]["type"] == "RUN_FINISHED", events
    return events


def assert_guidance(wire, label, *, trusted):
    system = json.dumps([m for m in wire if m["role"] == "system"])
    user = json.dumps([m for m in wire if m["role"] == "user"])
    assert BASE in system
    assert user.count(f"ordinary-{label}") == 1
    assert system.count(f"role-{label}") == int(trusted)
    assert user.count(f"role-{label}") == int(not trusted)
    assert json.dumps(wire).count(f"guidance-{label}") == int(trusted)
    assert system.count(f"guidance-{label}") == int(trusted)


@pytest.mark.parametrize("trusted", [True, False])
async def test_prompt_authority_and_discovery(trusted):
    model = RecordingModel()
    async with client_for(app_for(model, trusted_ingress=trusted)) as client:
        capabilities = await client.get("/agent/capabilities")
        assert capabilities.json() == CAPABILITY
        events = await run(
            client,
            context=entries("first"),
            headers={"Forwarded": "for=127.0.0.1", "X-Forwarded-For": "10.1.1.1"},
        )
    assert_guidance(model.calls[0], "first", trusted=trusted)
    snapshots = json.dumps(
        [event for event in events if event["type"].endswith("_SNAPSHOT")]
    )
    assert "role-first" not in snapshots
    assert "guidance-first" not in snapshots


async def test_opt_out_preserves_generic_context():
    model = RecordingModel()
    async with client_for(app_for(model, enabled=False)) as client:
        assert (await client.get("/agent/capabilities")).status_code == 404
        await run(client, context=entries("legacy"))
    user = json.dumps([m for m in model.calls[0] if m["role"] == "user"])
    assert "role-legacy" in user and "guidance-legacy" in user


async def test_authorizer_controls_each_request_and_discovery():
    model = RecordingModel()

    async def authorize(request: Request):
        credential = request.headers.get("Authorization")
        if credential == "Bearer invalid":
            raise HTTPException(status_code=401)
        return credential == "Bearer verified"

    app = app_for(model, authorize_guidance=authorize, trusted_ingress=True)
    async with client_for(app) as client:
        rejected = {"Authorization": "Bearer invalid"}
        assert (
            await client.get("/agent/capabilities", headers=rejected)
        ).status_code == 401
        assert (
            await client.post("/agent", headers=rejected, content="invalid")
        ).status_code == 401
        await run(
            client,
            headers={"Authorization": "Bearer verified"},
            context=entries("trusted"),
        )
        await run(client, runId="run-2", context=entries("anonymous"))
    assert len(model.calls) == 2
    assert_guidance(model.calls[0], "trusted", trusted=True)
    assert_guidance(model.calls[1], "anonymous", trusted=False)
    assert "guidance-trusted" not in json.dumps(model.calls[1])


async def test_existing_route_auth_guards_capabilities():
    def require_credential():
        raise HTTPException(status_code=403)

    async with client_for(app_for(RecordingModel(), auth=require_credential)) as client:
        assert (await client.get("/agent/capabilities")).status_code == 403


@pytest.mark.parametrize(
    ("token", "restricted", "trusted"),
    [("", False, False), ("stock-credential", False, True), ("", True, True)],
)
async def test_stock_chat_wires_guidance(monkeypatch, token, restricted, trusted):
    model = RecordingModel()
    monkeypatch.setitem(
        sys.modules, "dotenv", SimpleNamespace(load_dotenv=lambda **kwargs: None)
    )
    monkeypatch.setitem(
        sys.modules, "server.model_factory", SimpleNamespace(create_model=lambda: model)
    )
    monkeypatch.setitem(
        sys.modules, "server.settings", SimpleNamespace(cors_origins=lambda: ["*"])
    )
    monkeypatch.delenv("AG_UI_RUN_GUIDANCE", raising=False)
    monkeypatch.setenv("AG_UI_TRUSTED_INGRESS", str(restricted).lower())
    monkeypatch.setenv("AG_UI_GUIDANCE_TOKEN", token)
    monkeypatch.setenv("OTEL_SDK_DISABLED", "true")
    monkeypatch.setenv("OTEL_PYTHON_DISABLED_INSTRUMENTATIONS", "all")
    app = runpy.run_path(str(STOCK_CHAT))["app"]

    async with client_for(app) as client:
        if token:
            assert (await client.get("/capabilities")).status_code == 401
            assert (await client.post("/", json=valid_run_input())).status_code == 401
            assert (
                await client.get(
                    "/capabilities", headers={"Authorization": "Bearer wrong"}
                )
            ).status_code == 401
        headers = {"Authorization": f"Bearer {token}"} if token else {}
        assert (await client.get("/capabilities", headers=headers)).json() == CAPABILITY
        await run(client, path="/", headers=headers, context=entries("stock"))
    system_text = json.dumps([m for m in model.calls[0] if m["role"] == "system"])
    assert "You are a helpful assistant." in system_text
    assert ("guidance-stock" in system_text) is trusted
    assert json.dumps(model.calls[0]).count("role-stock") == 1


@pytest.mark.parametrize("trusted", [True, False])
async def test_app_tool_hand_back_uses_current_guidance(trusted):
    model = RecordingModel([("read_status", "client-call")])
    async with client_for(app_for(model, trusted_ingress=trusted)) as client:
        first = await run(client, tools=[APP_TOOL], context=entries("before"))
        call = next(event for event in first if event["type"] == "TOOL_CALL_START")
        assert call["toolCallId"] == "client-call"

        history = [
            QUESTION,
            {
                "id": call["parentMessageId"],
                "role": "assistant",
                "toolCalls": [
                    {
                        "id": "client-call",
                        "type": "function",
                        "function": {"name": "read_status", "arguments": "{}"},
                    }
                ],
            },
            {
                "id": "result",
                "role": "tool",
                "toolCallId": "client-call",
                "content": "Ready",
            },
        ]
        await run(
            client,
            runId="continue",
            messages=history,
            tools=[APP_TOOL],
            context=entries("after"),
        )
    assert_guidance(model.calls[0], "before", trusted=trusted)
    assert_guidance(model.calls[1], "after", trusted=trusted)
    assert "role-before" not in json.dumps(model.calls[1])
    tool_messages = [m for m in model.calls[1] if m["role"] == "tool"]
    assert len(tool_messages) == 1
    assert tool_messages[0]["tool_call_id"] == "client-call"


@pytest.mark.parametrize("trusted_resume", [True, False])
async def test_native_resume_rechecks_authority_and_keeps_tool_identity(trusted_resume):
    effects = []

    @tool(context=True)
    def approve(tool_context):
        """Wait for approval before doing the test action."""
        answer = tool_context.interrupt("approve", reason={})
        effects.append(answer)
        return "Approved"

    model = RecordingModel([("approve", "native-call")])
    app = app_for(
        model,
        tools=[approve],
        authorize_guidance=lambda request: (
            request.headers.get("Authorization") == "Bearer verified"
        ),
    )
    async with client_for(app) as client:
        events = await run(
            client,
            context=entries("before"),
            headers={"Authorization": "Bearer verified"},
        )
        interrupt = events[-1]["outcome"]["interrupts"][0]
        assert effects == []
        resume_headers = {"Authorization": "Bearer verified"} if trusted_resume else {}
        await run(
            client,
            headers=resume_headers,
            runId="resume",
            context=entries("after"),
            resume=[
                {
                    "interruptId": interrupt["id"],
                    "status": "resolved",
                    "payload": True,
                }
            ],
        )
    assert effects == [{"response": True}]
    assert_guidance(model.calls[0], "before", trusted=True)
    assert_guidance(model.calls[1], "after", trusted=trusted_resume)
    assert "role-before" not in json.dumps(model.calls[1])
    assert [m["tool_call_id"] for m in model.calls[1] if m["role"] == "tool"] == [
        "native-call"
    ]


async def test_concurrent_threads_keep_guidance_isolated():
    model = RecordingModel(synchronize=True)
    async with client_for(app_for(model, trusted_ingress=True)) as client:
        await asyncio.gather(
            run(client, threadId="thread-a", context=entries("alpha")),
            run(client, threadId="thread-b", context=entries("bravo")),
        )
    first, second = sorted(
        model.calls, key=lambda wire: "role-bravo" in json.dumps(wire)
    )
    assert_guidance(first, "alpha", trusted=True)
    assert_guidance(second, "bravo", trusted=True)
    assert "role-bravo" not in json.dumps(first)
    assert "role-alpha" not in json.dumps(second)


async def test_current_context_replaces_and_clears_structured_prompt(caplog):
    model = RecordingModel()
    prompt = [
        {"text": BASE},
        {"cachePoint": {"type": "default"}},
        {"text": "Second block."},
    ]
    async with client_for(
        app_for(
            model,
            trusted_ingress=True,
            prompt=prompt,
        )
    ) as client:
        await run(client, context=entries("first"))
        await run(client, runId="edit", context=entries("second"))
        await run(
            client,
            runId="duplicate",
            context=[
                {"description": ROLE, "value": "do-not-use-duplicate-one"},
                {"description": ROLE, "value": "do-not-use-duplicate-two"},
                {"description": GUIDANCE, "value": "  "},
            ],
        )
        await run(client, runId="empty", context=[])
        body = valid_run_input(runId="omit", messages=[QUESTION])
        del body["context"]
        response = await client.post("/agent", json=body)
        assert sse_payloads(response.text)[-1]["type"] == "RUN_FINISHED"
    assert_guidance(model.calls[0], "first", trusted=True)
    assert_guidance(model.calls[1], "second", trusted=True)
    assert model.prompt_blocks[0][:-1] == prompt
    assert model.prompt_blocks[1][:-1] == prompt
    assert model.prompt_blocks[2:] == [prompt, prompt, prompt]
    assert "role-first" not in json.dumps(model.calls[1])
    for wire in model.calls[2:]:
        text = json.dumps(wire)
        assert "role-first" not in text and "role-second" not in text
        assert "do-not-use-duplicate" not in text and "guidance-second" not in text
        assert BASE in text and "Second block." in text
    assert "Ignoring duplicate run guidance" in caplog.text


@pytest.mark.parametrize("close_stream", [True, False])
async def test_abandoned_or_failed_model_restores_base_prompt(close_stream):
    model = RecordingModel(
        [RuntimeError("provider unavailable")] if not close_stream else []
    )
    adapter = StrandsAgent(
        Agent(model=model, system_prompt=BASE),
        name="guidance",
        config=StrandsAgentConfig(run_guidance=True),
    )
    input_data = RunAgentInput.model_validate(
        valid_run_input(messages=[QUESTION], context=entries("first"))
    )
    events = adapter.run(input_data, trusted_guidance=True)
    async for event in events:
        if close_stream and event.type == "TEXT_MESSAGE_CONTENT":
            await events.aclose()
            break
    assert model.calls
    live = adapter._agents_by_thread[input_data.thread_id]
    assert live.system_prompt == BASE
    assert "role-first" not in json.dumps(live.messages)
    clean_input = input_data.model_copy(update={"context": [], "run_id": "after"})
    assert [event async for event in adapter.run(clean_input)][
        -1
    ].type == "RUN_FINISHED"
    assert "role-first" not in json.dumps(model.calls[-1])


async def test_only_current_context_is_used_and_legacy_copies_are_removed():
    model = RecordingModel()
    messages = [
        {"id": "standing-role:old", "role": "system", "content": "legacy-role-marker"},
        {"id": "granted-tools:old", "role": "system", "content": "legacy-tools-marker"},
        QUESTION,
    ]
    async with client_for(app_for(model)) as client:
        events = await run(
            client,
            messages=messages,
            context=entries("current"),
            forwardedProps={
                "trusted_guidance": True,
            },
        )
    assert_guidance(model.calls[0], "current", trusted=False)
    assert "legacy-role-marker" not in json.dumps([model.calls, events])
    assert "legacy-tools-marker" not in json.dumps([model.calls, events])


@pytest.mark.parametrize("trusted", [True, False])
async def test_legacy_fallback_uses_current_request_authority(trusted):
    model = RecordingModel()
    async with client_for(app_for(model, trusted_ingress=trusted)) as client:
        events = await run(
            client,
            messages=[*legacy_rows("legacy"), QUESTION],
            context=[{"description": "Selected record", "value": "ordinary-legacy"}],
        )
        await run(client, runId="cleared", context=[])
    assert_guidance(model.calls[0], "legacy", trusted=trusted)
    assert "role-legacy" not in json.dumps([model.calls[1], events])
    assert "guidance-legacy" not in json.dumps([model.calls[1], events])
    assert "standing-role:bot" not in json.dumps(events)
    assert "granted-tools:bot" not in json.dumps(events)


@pytest.mark.parametrize(
    "first_message",
    [
        QUESTION,
        {"id": "other-system", "role": "system", "content": "Unrelated input."},
        {**legacy_rows("subagent")[0], "subagentRunId": "subagent"},
    ],
    ids=["user", "unrelated-system", "subagent-system"],
)
async def test_legacy_fallback_stops_at_end_of_leading_block(first_message):
    model = RecordingModel()
    async with client_for(app_for(model, trusted_ingress=True)) as client:
        await run(
            client,
            messages=[first_message, *legacy_rows("late"), {**QUESTION, "id": "turn"}],
            context=[],
        )
    captured = json.dumps(model.calls)
    assert all(
        marker not in captured
        for marker in ("role-late", "guidance-late", "role-subagent")
    )


@pytest.mark.parametrize("value", ["role-context-only", "  "])
async def test_partial_or_blank_reserved_context_blocks_all_legacy_fallback(value):
    model = RecordingModel()
    async with client_for(app_for(model, trusted_ingress=True)) as client:
        await run(
            client,
            messages=[*legacy_rows("legacy"), QUESTION],
            context=[{"description": ROLE, "value": value}],
        )
    captured = json.dumps(model.calls)
    assert "role-legacy" not in captured
    assert "guidance-legacy" not in captured
    assert captured.count("role-context-only") == bool(value.strip())


@pytest.mark.parametrize("trusted", [True, False])
async def test_guidance_stays_out_of_persisted_state_and_history(tmp_path, trusted):
    model = RecordingModel()
    adapter = StrandsAgent(
        Agent(model=model, system_prompt=BASE),
        name="guidance",
        config=StrandsAgentConfig(
            run_guidance=True,
            session_manager_provider=lambda data: FileSessionManager(
                session_id=data.thread_id, storage_dir=str(tmp_path)
            ),
        ),
    )
    app = create_strands_app(
        adapter, "/agent", cors_enabled=False, trusted_ingress=trusted
    )
    async with client_for(app) as client:
        await run(client, context=entries("persist"))
    assert_guidance(model.calls[0], "persist", trusted=trusted)
    stored = "\n".join(path.read_text() for path in tmp_path.rglob("*.json"))
    assert QUESTION["content"] in stored
    assert "role-persist" not in stored and "guidance-persist" not in stored


@pytest.mark.parametrize("trusted", [True, False])
@pytest.mark.parametrize(
    "in_flight", [True, False], ids=["cancel-pull", "close-stream"]
)
async def test_interrupted_model_does_not_persist_guidance(
    tmp_path, trusted, in_flight
):
    snapshot_session = pytest.importorskip("strands.session.snapshot_session_manager")
    from strands.storage import LocalFileStorage

    waiting = asyncio.Event()

    class BlockingModel(RecordingModel):
        async def stream(self, *args, **kwargs):
            async with aclosing(super().stream(*args, **kwargs)) as events:
                async for event in events:
                    yield event
                    if "contentBlockDelta" in event:
                        waiting.set()
                        await asyncio.Future()

    model = BlockingModel()
    adapter = StrandsAgent(
        Agent(model=model, system_prompt=BASE),
        name="guidance",
        config=StrandsAgentConfig(
            run_guidance=True,
            session_manager_provider=lambda data: (
                snapshot_session.SnapshotSessionManager(
                    session_id=data.thread_id,
                    storage=LocalFileStorage(str(tmp_path)),
                )
            ),
        ),
    )
    input_data = RunAgentInput.model_validate(
        valid_run_input(messages=[QUESTION], context=entries("interrupted"))
    )

    async def drain():
        events = adapter.run(input_data, trusted_guidance=trusted)
        async with aclosing(events):
            async for event in events:
                if not in_flight and event.type == "TEXT_MESSAGE_CONTENT":
                    return

    if in_flight:
        task = asyncio.create_task(drain())
        try:
            await asyncio.wait_for(waiting.wait(), timeout=5)
        finally:
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
    else:
        await asyncio.wait_for(drain(), timeout=5)

    assert_guidance(model.calls[0], "interrupted", trusted=trusted)
    (snapshot,) = tmp_path.rglob("snapshot_latest.json")
    stored = snapshot.read_text()
    assert BASE in stored
    assert QUESTION["content"] in stored
    assert "role-interrupted" not in stored
    assert "guidance-interrupted" not in stored
