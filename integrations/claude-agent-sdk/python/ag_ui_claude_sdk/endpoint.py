from collections.abc import Awaitable, Callable
from inspect import isawaitable
from typing import Any

from fastapi import APIRouter, FastAPI, Request
from fastapi.responses import StreamingResponse

from ag_ui.core.types import RunAgentInput
from ag_ui.encoder import EventEncoder

from .adapter import ClaudeAgentAdapter


def add_claude_fastapi_endpoint(
    app: FastAPI | APIRouter,
    adapter: ClaudeAgentAdapter,
    path: str = "/",
    *,
    authorize_guidance: Callable[[Request], bool | Awaitable[bool]] | None = None,
    trusted_ingress: bool = False,
    **kwargs: Any,
):
    """Adds a Claude Agent SDK endpoint to the FastAPI app.

    Args:
        app: FastAPI application or APIRouter to register the routes on.
        adapter: Claude Agent SDK adapter to serve.
        path: Path of the agent route.
        authorize_guidance: Verify instruction authority on each request. A host
            can raise an HTTP error here to reject invalid credentials.
        trusted_ingress: Enable authority when deployment access controls restrict
            the listener to authorized callers. The authorizer takes precedence.
        **kwargs: Forwarded to ``app.post`` for the agent route (``name``,
            ``tags``, ``operation_id``, ``dependencies``, ``include_in_schema``,
            ...). They do not apply to the other routes this helper registers,
            because values such as ``operation_id`` and ``name`` must stay
            unique per operation.
    """

    @app.post(path, **kwargs)
    async def claude_agent_endpoint(input_data: RunAgentInput, request: Request):
        trusted = trusted_ingress
        if authorize_guidance is not None:
            authorized = authorize_guidance(request)
            trusted = await authorized if isawaitable(authorized) else authorized
        accept_header = request.headers.get("accept")
        encoder = EventEncoder(accept=accept_header)

        async def event_generator():
            events = (
                adapter.run(input_data, trusted_guidance=True)
                if trusted is True else adapter.run(input_data)
            )
            async for event in events:
                yield encoder.encode(event)

        return StreamingResponse(
            event_generator(),
            media_type=encoder.get_content_type()
        )

    @app.get(f"{path}/health")
    def health():
        """Health check."""
        return {
            "status": "ok",
            "agent": {
                "name": adapter.name,
            }
        }
