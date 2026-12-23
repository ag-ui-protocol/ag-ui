"""The default Anthropic client and redirects, over real HTTP on two origins."""

import json
import threading
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from ag_ui.core import RunAgentInput, UserMessage
from anthropic import AsyncAnthropic

from ag_ui_claude_managed_agents import ManagedAgentsAgent

API_KEY = "test-key-not-real"
RUN_INPUT = "made-up run input"


@dataclass
class Received:
    method: str
    path: str
    api_key: str | None
    body: str


@dataclass
class Api:
    """Answers like the Managed Agents API, for a turn that ends at once.

    Requests that `redirected` picks get a `status` redirect to `target`.
    """

    target: str = ""
    status: int = 307
    redirected: Callable[[Received], bool] = lambda _request: False
    requests: list[Received] = field(default_factory=list)
    port: int = 0


def _handler(api: Api) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        def _answer(self) -> None:
            length = int(self.headers.get("content-length") or 0)
            request = Received(
                method=self.command,
                path=self.path.split("?")[0],
                api_key=self.headers.get("x-api-key"),
                body=self.rfile.read(length).decode(),
            )
            api.requests.append(request)
            if api.redirected(request):
                self._send(api.status, "text/plain", "", location=api.target + self.path)
            elif request.path.endswith("/events/stream"):
                idle = {
                    "type": "session.status_idle",
                    "id": "idle",
                    "stop_reason": {"type": "end_turn"},
                }
                self._send(
                    200,
                    "text/event-stream",
                    f"event: session.status_idle\ndata: {json.dumps(idle)}\n\n",
                )
            else:
                self._send(
                    200,
                    "application/json",
                    json.dumps({"id": "native", "data": [], "tools": []}),
                )

        do_GET = do_POST = _answer

        def _send(
            self, status: int, content_type: str, body: str, location: str | None = None
        ) -> None:
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            if location is not None:
                self.send_header("Location", location)
            self.end_headers()
            self.wfile.write(body.encode())

        def log_message(self, format: str, *args: object) -> None:  # noqa: A002
            pass

    return Handler


@pytest.fixture
def start() -> Iterator[Callable[[Api], Api]]:
    servers: list[ThreadingHTTPServer] = []

    def _start(api: Api) -> Api:
        server = ThreadingHTTPServer(("127.0.0.1", 0), _handler(api))
        servers.append(server)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        api.port = server.server_port
        return api

    yield _start
    for server in servers:
        server.shutdown()
        server.server_close()


@pytest.fixture(autouse=True)
def _environment(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ANTHROPIC_API_KEY", API_KEY)
    monkeypatch.delenv("ANTHROPIC_AUTH_TOKEN", raising=False)
    monkeypatch.setenv("NO_PROXY", "127.0.0.1,localhost")


async def _run(agent: ManagedAgentsAgent) -> str:
    """Run one turn and return the type of its last event."""
    run_input = RunAgentInput(
        thread_id="t",
        run_id="r",
        messages=[UserMessage(id="u1", role="user", content=RUN_INPUT)],
        tools=[],
        context=[],
        state={},
        forwarded_props={},
    )
    return [event.type.value async for event in agent.run(run_input)][-1]


def _entry(api: Api) -> str:
    return f"http://127.0.0.1:{api.port}"


def _other_host(api: Api) -> str:
    return f"http://localhost:{api.port}"


@pytest.mark.parametrize("status", [302, 307])
async def test_the_api_key_does_not_reach_a_redirect_target(
    start: Callable[[Api], Api], monkeypatch: pytest.MonkeyPatch, status: int
) -> None:
    target = start(Api())
    entry = start(
        Api(target=_other_host(target), status=status, redirected=lambda _r: True)
    )
    monkeypatch.setenv("ANTHROPIC_BASE_URL", _entry(entry))
    errors: list[str] = []
    agent = ManagedAgentsAgent(
        managed_agent_id="a",
        environment_id="e",
        on_error=lambda error, _context: errors.append(str(error)),
    )

    last = await _run(agent)

    assert target.requests == []
    # Refused at once: the SDK does not retry it.
    assert len(entry.requests) == 1
    assert last == "RUN_ERROR"
    assert any(str(status) in error for error in errors)


async def test_the_run_input_does_not_reach_a_redirect_target(
    start: Callable[[Api], Api], monkeypatch: pytest.MonkeyPatch
) -> None:
    target = start(Api())
    entry = start(
        Api(
            target=_other_host(target),
            redirected=lambda r: r.method == "POST" and r.path.endswith("/events"),
        )
    )
    monkeypatch.setenv("ANTHROPIC_BASE_URL", _entry(entry))

    last = await _run(ManagedAgentsAgent(managed_agent_id="a", environment_id="e"))

    # The input was sent to the configured API, and only there.
    assert any(RUN_INPUT in request.body for request in entry.requests)
    assert target.requests == []
    assert last == "RUN_ERROR"


async def test_a_run_that_is_not_redirected_completes(
    start: Callable[[Api], Api], monkeypatch: pytest.MonkeyPatch
) -> None:
    api = start(Api())
    monkeypatch.setenv("ANTHROPIC_BASE_URL", _entry(api))

    last = await _run(ManagedAgentsAgent(managed_agent_id="a", environment_id="e"))

    assert last == "RUN_FINISHED"
    assert all(request.api_key == API_KEY for request in api.requests)
    assert any(RUN_INPUT in request.body for request in api.requests)


async def test_a_client_the_caller_passes_is_used_as_it_is(
    start: Callable[[Api], Api],
) -> None:
    target = start(Api())
    entry = start(Api(target=_other_host(target), redirected=lambda _r: True))
    client = AsyncAnthropic(api_key="callers-key", base_url=_entry(entry))

    last = await _run(
        ManagedAgentsAgent(managed_agent_id="a", environment_id="e", client=client)
    )

    assert last == "RUN_FINISHED"
    # The SDK's own client follows, and takes both to the target.
    assert target.requests[0].api_key == "callers-key"
    assert any(RUN_INPUT in request.body for request in target.requests)


def test_the_default_client_keeps_the_sdk_defaults() -> None:
    client = ManagedAgentsAgent(managed_agent_id="a", environment_id="e").client
    sdk = AsyncAnthropic()

    assert client.timeout == sdk.timeout
    assert client.max_retries == sdk.max_retries
    assert client._client.timeout == sdk._client.timeout
