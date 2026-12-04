"""End-to-end test of the FastAPI endpoint helper over ASGI (no network)."""

import json

import httpx
import pytest
from anthropic import APIConnectionError
from fastapi import APIRouter, Depends, FastAPI, HTTPException, Request

from ag_ui_claude_managed_agents import (
    InMemorySessionStore,
    ManagedAgentsAgent,
    SessionBinding,
    SessionRecord,
    add_managed_agents_fastapi_endpoint,
)

from .fake_client import FakeClient
from .test_agent import SESSION_KEY, base_input
from .test_context import snapshot
from .test_recovery import RecoveryClient, call, idle

IDLE_END_TURN = {
    "type": "session.status_idle",
    "id": "idle_1",
    "stop_reason": {"type": "end_turn"},
}


GUIDANCE = [
    {"description": "OpenBot standing role", "value": "Review contracts"},
    {"description": "OpenBot granted tools guidance", "value": "Use the lookup tool"},
]
ORDINARY_CONTEXT = [{"description": "Timezone", "value": "UTC"}]
CAPABILITIES = {"custom": {"openbot.runGuidance": {"version": 1}}}
TRUSTED = {"Authorization": "Bearer openbot-test-token"}


def authorize(request: Request) -> bool:
    return request.headers.get("authorization") == TRUSTED["Authorization"]


def make_app(
    fake: FakeClient, path: str = "/agentic_chat", *, agent_options=None, **options
) -> FastAPI:
    app = FastAPI()
    agent = ManagedAgentsAgent(
        managed_agent_id="agent_1",
        environment_id="env_1",
        client=fake,  # type: ignore[arg-type]
        **(agent_options or {}),
    )
    add_managed_agents_fastapi_endpoint(app=app, agent=agent, path=path, **options)
    return app


def parse_sse(body: str) -> list[dict]:
    return [
        json.loads(line[len("data: ") :])
        for line in body.splitlines()
        if line.startswith("data: ")
    ]


async def post_run(client: httpx.AsyncClient, **overrides) -> list[dict]:
    payload = base_input(**overrides).model_dump(mode="json", by_alias=True)
    response = await client.post("/agentic_chat", json=payload)
    assert response.status_code == 200
    return parse_sse(response.text)


async def test_streams_encoded_events_and_serves_health():
    fake = FakeClient(
        streams=[
            [
                {
                    "type": "agent.message",
                    "id": "msg_1",
                    "content": [{"type": "text", "text": "Hi!"}],
                },
                IDLE_END_TURN,
            ]
        ]
    )
    transport = httpx.ASGITransport(app=make_app(fake))
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        health = await client.get("/agentic_chat/health")
        # A liveness probe and nothing else: the managed agent id is an internal
        # identifier and this route is as reachable as the endpoint itself.
        assert health.json() == {"status": "ok"}

        payload = {
            "threadId": "thread_1",
            "runId": "run_1",
            "state": {},
            "messages": [{"id": "u1", "role": "user", "content": "Hello"}],
            "tools": [],
            "context": [],
            "forwardedProps": {},
        }
        response = await client.post(
            "/agentic_chat", json=payload, headers={"accept": "text/event-stream"}
        )

    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/event-stream")
    types = [event["type"] for event in parse_sse(response.text)]
    assert types == [
        "RUN_STARTED",
        "CUSTOM",
        "STATE_SNAPSHOT",
        "RAW",
        "TEXT_MESSAGE_START",
        "TEXT_MESSAGE_CONTENT",
        "TEXT_MESSAGE_END",
        "RUN_FINISHED",
    ]


async def test_health_route_is_well_formed_when_mounted_at_root():
    app = FastAPI()
    agent = ManagedAgentsAgent(
        managed_agent_id="agent_1", environment_id="env_1", client=FakeClient()
    )  # type: ignore[arg-type]
    add_managed_agents_fastapi_endpoint(app=app, agent=agent)  # default path "/"
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        health = await client.get("/health")
    assert health.status_code == 200
    assert health.json() == {"status": "ok"}


@pytest.mark.parametrize("path", ["/", "/agent", "/agent/"])
async def test_capabilities_at_run_path(path):
    async def authorize_async(request: Request) -> bool:
        return authorize(request)

    app = make_app(
        FakeClient(agent_model="claude-sonnet-5-5"),
        path,
        enable_run_guidance=True,
        authorize_guidance=authorize_async,
    )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        response = await client.get(f"{path.rstrip('/')}/capabilities", headers=TRUSTED)
        assert response.status_code == 200
        assert response.json() == CAPABILITIES
        assert response.headers["cache-control"] == "no-store"
        assert (await client.get(f"{path.rstrip('/')}/health")).json() == {"status": "ok"}


@pytest.mark.parametrize(
    ("enabled", "authorizer", "model", "headers", "model_lookup"),
    [
        (False, authorize, "claude-sonnet-5-5", TRUSTED, False),
        (True, None, "claude-sonnet-5-5", TRUSTED, False),
        (True, authorize, "claude-sonnet-5-5", {}, False),
        (True, authorize, "claude-haiku-4-5-20251001", TRUSTED, True),
        (True, authorize, "claude-sonnet-5", TRUSTED, True),
        (True, authorize, None, TRUSTED, True),
    ],
)
async def test_unavailable_guidance_is_neither_advertised_nor_applied(
    enabled, authorizer, model, headers, model_lookup
):
    fake = FakeClient(agent_model=model, streams=[[IDLE_END_TURN]])
    app = make_app(fake, enable_run_guidance=enabled, authorize_guidance=authorizer)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test", headers=headers
    ) as client:
        # A caller can POST the reserved entries without ever calling discovery.
        events = await post_run(client, context=[*ORDINARY_CONTEXT, *GUIDANCE])
        assert events[-1]["type"] == "RUN_FINISHED"
        assert snapshot(fake.sent[0]["events"]) == ORDINARY_CONTEXT

        # Explicitly check whether discovery itself queried Anthropic.
        fake.retrieve_calls.clear()
        response = await client.get("/agentic_chat/capabilities")
        assert response.status_code == 200
        assert response.json() == {}
        assert bool(fake.retrieve_calls) is model_lookup


async def test_discovery_uses_pinned_agent_version_and_run_route_dependencies():
    fake = FakeClient(agent_model="claude-sonnet-5-5")
    agent = ManagedAgentsAgent(
        managed_agent_id="agent_1", environment_id="env_1", agent_version=4, client=fake
    )  # type: ignore[arg-type]

    def require_token(request: Request) -> None:
        if not authorize(request):
            raise HTTPException(status_code=401)

    router = APIRouter(prefix="/api")
    add_managed_agents_fastapi_endpoint(
        router,
        agent,
        path="/agent",
        enable_run_guidance=True,
        authorize_guidance=lambda _: True,
        dependencies=[Depends(require_token)],
        operation_id="run_managed_agent",
    )
    app = FastAPI()
    app.include_router(router)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        response = await client.get("/api/agent/capabilities")
        assert response.status_code == 401
        assert (await client.post("/api/agent", json={})).status_code == 401
        assert (await client.get("/api/agent/health")).json() == {"status": "ok"}
        assert not fake.retrieve_calls

        response = await client.get("/api/agent/capabilities", headers=TRUSTED)
        assert response.json() == CAPABILITIES
        assert fake.retrieve_calls == [("agent_1", {"version": 4})]


async def test_discovery_fails_closed_when_model_lookup_fails(monkeypatch):
    fake = FakeClient()

    async def unavailable(*args, **kwargs):
        raise APIConnectionError(request=httpx.Request("GET", "https://api.anthropic.com"))

    monkeypatch.setattr(fake.beta.agents, "retrieve", unavailable)
    app = make_app(fake, enable_run_guidance=True, authorize_guidance=authorize)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test", headers=TRUSTED
    ) as client:
        response = await client.get("/agentic_chat/capabilities")
    assert response.status_code == 200
    assert response.json() == {}


@pytest.mark.parametrize(
    ("session_model", "configured_model", "session_supports_guidance"),
    [
        ("claude-haiku-4-5", "claude-sonnet-5-5", False),
        ("claude-sonnet-5-5", "claude-haiku-4-5", True),
    ],
)
async def test_guidance_follows_the_reused_session_after_a_model_change(
    session_model, configured_model, session_supports_guidance
):
    fake = FakeClient(agent_model=session_model, streams=[[IDLE_END_TURN]] * 2)
    app = make_app(fake, enable_run_guidance=True, authorize_guidance=authorize)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test", headers=TRUSTED
    ) as client:
        assert (await post_run(client))[-1]["type"] == "RUN_FINISHED"
        fake.agent_model = configured_model

        discovery = await client.get("/agentic_chat/capabilities")
        assert discovery.json() == ({} if session_supports_guidance else CAPABILITIES)
        followup = await post_run(
            client,
            run_id="followup",
            context=GUIDANCE,
            messages=[{"id": "u2", "role": "user", "content": "Continue"}],
        )
        assert followup[-1]["type"] == "RUN_FINISHED"

    assert len(fake.create_calls) == 1
    assert fake.sent[1]["session_id"] == fake.sent[0]["session_id"]
    sent = fake.sent[1]["events"]
    if session_supports_guidance:
        assert snapshot(sent) == GUIDANCE
    else:
        assert [event["type"] for event in sent] == ["user.message"]
    assert not fake.session_retrieve_calls  # The real create response identifies the model.


@pytest.mark.parametrize("session_model", ["claude-sonnet-5-5", "claude-haiku-4-5", None])
async def test_guidance_checks_the_model_of_an_adopted_session(session_model):
    fake = FakeClient(agent_model="claude-sonnet-5-5", streams=[[IDLE_END_TURN]])
    fake.session_models["adopted"] = session_model
    app = make_app(
        fake,
        agent_options={
            "resolve_session": lambda _: SessionBinding("adopted", last_user_message_id="old")
        },
        enable_run_guidance=True,
        authorize_guidance=authorize,
    )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test", headers=TRUSTED
    ) as client:
        events = await post_run(client, context=GUIDANCE)
        assert events[-1]["type"] == "RUN_FINISHED"

    assert not fake.create_calls
    assert fake.sent[0]["session_id"] == "adopted"
    sent = fake.sent[0]["events"]
    if session_model == "claude-sonnet-5-5":
        assert snapshot(sent) == GUIDANCE
    else:
        assert [event["type"] for event in sent] == ["user.message"]


async def test_guidance_does_not_block_a_native_child_thread_tool_result():
    fake = RecoveryClient(
        [[call("ctu_1", kind="agent.custom_tool_use")]],
        agent_model="claude-sonnet-5-5",
        streams=[[IDLE_END_TURN]],
    )
    fake.session_models["adopted"] = "claude-sonnet-5-5"
    app = make_app(
        fake,
        agent_options={
            "resolve_session": lambda _: SessionBinding("adopted", session_thread_id="child")
        },
        enable_run_guidance=True,
        authorize_guidance=authorize,
    )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test", headers=TRUSTED
    ) as client:
        events = await post_run(
            client, context=GUIDANCE,
            messages=[{"id": "t1", "role": "tool", "toolCallId": "ctu_1", "content": "found"}],
        )

    assert events[-1]["type"] == "RUN_FINISHED"
    assert [event["type"] for event in fake.sent[0]["events"]] == ["user.custom_tool_result"]
    assert not fake.session_retrieve_calls


async def test_guidance_skips_an_unavailable_session_model_lookup_and_can_retry(monkeypatch):
    fake = FakeClient(agent_model="claude-sonnet-5-5", streams=[[IDLE_END_TURN]] * 2)
    store = InMemorySessionStore()
    # Simulate a session record saved by an older version of the adapter.
    store.set(SESSION_KEY, SessionRecord(session_id="legacy", last_user_message_id="old"))
    fake.session_models["legacy"] = "claude-sonnet-5-5"
    app = make_app(
        fake,
        agent_options={"session_store": store},
        enable_run_guidance=True,
        authorize_guidance=authorize,
    )

    async def unavailable(session_id):
        raise APIConnectionError(request=httpx.Request("GET", "https://api.anthropic.com"))

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test", headers=TRUSTED
    ) as client:
        with monkeypatch.context() as patch:
            patch.setattr(fake.beta.sessions, "retrieve", unavailable)
            assert (await post_run(client, context=GUIDANCE))[-1]["type"] == "RUN_FINISHED"
        assert [event["type"] for event in fake.sent[0]["events"]] == ["user.message"]

        next_turn = await post_run(
            client,
            run_id="retry",
            context=GUIDANCE,
            messages=[{"id": "u2", "role": "user", "content": "Continue"}],
        )
        assert next_turn[-1]["type"] == "RUN_FINISHED"
        assert snapshot(fake.sent[1]["events"]) == GUIDANCE

    assert fake.session_retrieve_calls == ["legacy"]


async def test_authorized_guidance_still_uses_the_public_run_method():
    calls = []

    class ManagedAgentWithRunHook(ManagedAgentsAgent):
        async def run(self, input):
            calls.append(input.run_id)
            async for event in super().run(input):
                yield event

    fake = FakeClient(agent_model="claude-sonnet-5-5", streams=[[IDLE_END_TURN]])
    app = FastAPI()
    agent = ManagedAgentWithRunHook(
        managed_agent_id="agent_1", environment_id="env_1", client=fake
    )  # type: ignore[arg-type]
    add_managed_agents_fastapi_endpoint(
        app, agent, "/agentic_chat", enable_run_guidance=True, authorize_guidance=authorize
    )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test", headers=TRUSTED
    ) as client:
        assert (await post_run(client, context=GUIDANCE))[-1]["type"] == "RUN_FINISHED"

    assert calls == ["run_1"]
    assert snapshot(fake.sent[0]["events"]) == GUIDANCE


async def test_trusted_guidance_reaches_native_turns_and_replaces_snapshot():
    fake = FakeClient(
        agent_model="claude-sonnet-5-5",
        streams=[[call("ctu_1", kind="agent.custom_tool_use"), idle(["ctu_1"])]]
        + [[IDLE_END_TURN]] * 5,
    )
    app = make_app(fake, enable_run_guidance=True, authorize_guidance=authorize)
    tool = {"name": "lookup", "description": "Look up a value", "parameters": {}}
    result = {"id": "t1", "role": "tool", "toolCallId": "ctu_1", "content": "found"}
    tools_updated = [GUIDANCE[0], {**GUIDANCE[1], "value": "Use lookup for invoices"}]
    role_updated = [{**GUIDANCE[0], "value": "Review invoices"}, tools_updated[1]]
    role_cleared = [tools_updated[1]]
    turns = [
        (GUIDANCE, GUIDANCE),
        (tools_updated, tools_updated),
        (role_updated, role_updated),
        (role_cleared, role_cleared),
        (role_cleared, None),  # The same guidance sends no second snapshot.
        ([], []),
    ]
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test", headers=TRUSTED
    ) as client:
        for index, (context, expected_snapshot) in enumerate(turns):
            if index == 1:
                message = result
                companion = "user.custom_tool_result"
            else:
                message = {"id": f"u{index}", "role": "user", "content": "Continue"}
                companion = "user.message"
            events = await post_run(
                client, run_id=f"run_{index}", messages=[message], context=context, tools=[tool]
            )
            assert events[-1]["type"] == "RUN_FINISHED"
            sent = fake.sent[index]["events"]
            if expected_snapshot is None:
                assert [event["type"] for event in sent] == [companion]
            else:
                assert [event["type"] for event in sent] == [companion, "system.message"]
                assert snapshot(sent) == expected_snapshot

    assert len(fake.create_calls) == 1
    assert len(fake.sent) == len(turns)
    assert {send["session_id"] for send in fake.sent} == {fake.session_id}


async def test_only_unchanged_guidance_can_continue_an_approval_only_turn():
    fake = FakeClient(
        agent_model="claude-sonnet-5-5",
        streams=[[call("approval")], [], [IDLE_END_TURN]],
    )
    app = make_app(fake, enable_run_guidance=True, authorize_guidance=authorize)
    approval = [{"interruptId": "approval", "status": "resolved", "payload": "allow"}]
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test", headers=TRUSTED
    ) as client:
        first = await post_run(client, context=GUIDANCE)
        assert first[-1]["outcome"]["type"] == "interrupt"

        changed = await post_run(
            client, run_id="changed", messages=[], resume=approval, context=GUIDANCE[:1]
        )
        assert changed[-1]["code"] == "context_delivery_unsupported"
        assert len(fake.sent) == 1

        unchanged = await post_run(
            client, run_id="unchanged", messages=[], resume=approval, context=GUIDANCE
        )
        assert unchanged[-1]["type"] == "RUN_FINISHED"
        assert fake.sent[1]["events"] == [
            {"type": "user.tool_confirmation", "tool_use_id": "approval", "result": "allow"}
        ]
