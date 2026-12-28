"""Tests for route metadata passthrough on the FastAPI endpoint helper.

The agent route used to be registered with a bare decorator, so an
application embedding the agent could not set its ``name``, ``tags``,
``operation_id``, ``dependencies`` or ``include_in_schema``. Extra keyword
arguments now reach ``app.post`` for the agent route only: the health route keeps its own
identity, because FastAPI requires a unique ``operation_id`` and ``name``
per operation.
"""

import os
import runpy
import unittest
from pathlib import Path
from unittest.mock import MagicMock

import pytest
from ag_ui.core import RunFinishedEvent
from fastapi import APIRouter, Depends, FastAPI, HTTPException, Request
from fastapi.testclient import TestClient

from ag_ui_claude_sdk.adapter import ClaudeAgentAdapter
from ag_ui_claude_sdk.endpoint import add_claude_fastapi_endpoint


def _make_agent():
    adapter = MagicMock(spec=ClaudeAgentAdapter)
    adapter.name = "test"
    return adapter


def _register(app, **kwargs):
    return add_claude_fastapi_endpoint(app, _make_agent(), "/agent", **kwargs)


@pytest.mark.parametrize("credential, trusted, status", [
    ("Bearer valid", True, 200),
    (None, False, 200),
    ("Bearer invalid", False, 401),
])
def test_endpoint_sets_guidance_authority_from_verified_request(credential, trusted, status, make_input):
    app = FastAPI()
    calls = []

    class Agent:
        run_guidance_enabled = True

        async def run(self, input_data, *, trusted_guidance=False):
            calls.append(trusted_guidance)
            yield RunFinishedEvent(thread_id=input_data.thread_id, run_id=input_data.run_id)

    async def authorize(request: Request):
        authorization = request.headers.get("Authorization")
        if authorization and authorization != "Bearer valid":
            raise HTTPException(status_code=401)
        return authorization == "Bearer valid"

    add_claude_fastapi_endpoint(
        app, Agent(), "/agent", authorize_guidance=authorize, trusted_ingress=True,
    )
    headers = {"X-Forwarded-For": "127.0.0.1"}
    if credential:
        headers["Authorization"] = credential
    input_data = make_input(forwarded_props={"trusted_guidance": True})
    client = TestClient(app)
    response = client.post("/agent", json=input_data.model_dump(by_alias=True), headers=headers)
    assert response.status_code == status
    assert calls == ([trusted] if status == 200 else [])
    discovery_status = 404 if status == 200 and not trusted else status
    assert client.get("/agent/capabilities", headers=headers).status_code == discovery_status


@pytest.mark.parametrize("enabled, trusted_ingress, authorizer_result, status", [
    (True, True, None, 200),
    (True, False, True, 200),
    (True, False, None, 404),
    (True, True, False, 404),
    (True, True, 1, 404),
    (False, True, True, 404),
])
def test_capabilities_require_enabled_guidance_and_trust(enabled, trusted_ingress, authorizer_result, status):
    app = FastAPI()

    def authorize(request: Request):
        return authorizer_result

    add_claude_fastapi_endpoint(
        app, ClaudeAgentAdapter("test", run_guidance=enabled), "/agent/",
        authorize_guidance=authorize if authorizer_result is not None else None,
        trusted_ingress=trusted_ingress,
    )
    response = TestClient(app).get("/agent/capabilities", headers={"X-Forwarded-For": "127.0.0.1"})
    assert response.status_code == status
    if status == 200:
        assert response.json() == {"custom": {"openbot.runGuidance": {"version": 1}}}
        assert response.headers["Cache-Control"] == "no-store"
    else:
        assert "openbot.runGuidance" not in response.text
        if enabled:
            assert response.headers["Cache-Control"] == "no-store"


def test_example_keeps_the_guidance_token_out_of_worker_environment(monkeypatch, make_input):
    examples = Path(__file__).resolve().parents[1] / "examples"
    monkeypatch.syspath_prepend(str(examples))
    monkeypatch.setenv("AG_UI_GUIDANCE_TOKEN", "synthetic-guidance-token")

    server = runpy.run_path(str(examples / "server.py"))

    assert os.getenv("AG_UI_GUIDANCE_TOKEN") is None
    client = TestClient(server["app"])
    payload = make_input().model_dump(by_alias=True)
    assert client.post("/agentic_chat", json=payload).status_code == 401
    assert client.post("/backend_tool_rendering", json=payload).status_code == 401
    assert client.get("/agentic_chat/capabilities").status_code == 401

    async def run(input_data, *, trusted_guidance):
        assert trusted_guidance is True
        yield RunFinishedEvent(thread_id=input_data.thread_id, run_id=input_data.run_id)

    monkeypatch.setattr(server["adapters"]["agentic_chat"], "run", run)
    headers = {"Authorization": "Bearer synthetic-guidance-token"}
    response = client.post("/agentic_chat", json=payload, headers=headers)
    assert response.status_code == 200
    assert "RUN_FINISHED" in response.text
    assert client.get("/agentic_chat/capabilities", headers=headers).json() == {
        "custom": {"openbot.runGuidance": {"version": 1}},
    }
    assert client.get("/backend_tool_rendering/capabilities", headers=headers).status_code == 404


def test_capabilities_respect_route_dependencies_and_schema_visibility():
    def deny():
        raise HTTPException(status_code=403)

    router = APIRouter()
    add_claude_fastapi_endpoint(
        router, ClaudeAgentAdapter("test", run_guidance=True), "/agent",
        trusted_ingress=True, dependencies=[Depends(deny)], include_in_schema=False,
    )
    app = FastAPI()
    app.include_router(router, prefix="/v1")
    client = TestClient(app)

    assert client.get("/v1/agent/capabilities").status_code == 403
    assert "/v1/agent/capabilities" not in app.openapi()["paths"]


class TestEndpointRouteKwargs(unittest.TestCase):
    def test_metadata_lands_on_the_agent_route(self):
        app = FastAPI()
        _register(
            app,
            name="agent_run",
            tags=["Agent"],
            summary="AG-UI agent endpoint",
            operation_id="run_agent",
        )

        operation = app.openapi()["paths"]["/agent"]["post"]
        self.assertEqual(operation["tags"], ["Agent"])
        self.assertEqual(operation["summary"], "AG-UI agent endpoint")
        self.assertEqual(operation["operationId"], "run_agent")

        # ``name`` makes the route reachable by reverse lookup.
        self.assertEqual(app.url_path_for("agent_run"), "/agent")

    def test_include_in_schema_hides_the_agent_route(self):
        app = FastAPI()
        _register(app, include_in_schema=False)

        self.assertNotIn("/agent", app.openapi()["paths"])

    def test_health_route_keeps_its_own_identity(self):
        """Metadata must not be copied onto the second route: a duplicated
        ``operation_id`` is what breaks OpenAPI client generators."""
        app = FastAPI()
        _register(app, tags=["Agent"], operation_id="run_agent")

        health = app.openapi()["paths"]["/agent/health"]["get"]
        self.assertNotEqual(health["operationId"], "run_agent")
        self.assertNotIn("tags", health)

    def test_dependencies_guard_the_agent_route_only(self):
        def deny():
            raise HTTPException(status_code=401, detail="nope")

        app = FastAPI()
        _register(app, dependencies=[Depends(deny)])
        client = TestClient(app)

        # The dependency runs before the body is parsed, so the agent is
        # never invoked.
        self.assertEqual(client.post("/agent", json={}).status_code, 401)
        # A health probe stays reachable without the dependency.
        self.assertEqual(client.get("/agent/health").status_code, 200)

    def test_registers_on_an_api_router(self):
        router = APIRouter()
        _register(router, name="agent_run")

        app = FastAPI()
        app.include_router(router, prefix="/v1")

        self.assertEqual(app.url_path_for("agent_run"), "/v1/agent")

    def test_default_registration_is_unchanged(self):
        app = FastAPI()
        _register(app)

        self.assertNotIn("tags", app.openapi()["paths"]["/agent"]["post"])


if __name__ == "__main__":
    unittest.main()
