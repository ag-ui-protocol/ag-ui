from collections.abc import Awaitable, Callable
from inspect import isawaitable
from typing import Any

from fastapi import APIRouter, FastAPI, HTTPException, Request, Response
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
        authorize_guidance: Verify instruction authority on run and capability
            requests. A host can raise an HTTP error to reject invalid credentials.
        trusted_ingress: Enable authority when deployment access controls restrict
            the listener to authorized callers. The authorizer takes precedence.
        **kwargs: Forwarded to ``app.post`` for the agent route (``name``,
            ``tags``, ``operation_id``, ``dependencies``, ``include_in_schema``,
            ...). The capability route also uses ``dependencies`` and
            ``include_in_schema``. Each route has its own name and operation ID.
    """

    async def guidance_is_trusted(request: Request) -> bool:
        if authorize_guidance is None:
            return trusted_ingress is True
        authorized = authorize_guidance(request)
        if isawaitable(authorized):
            authorized = await authorized
        return authorized is True

    if getattr(adapter, "run_guidance_enabled", False) is True:

        @app.get(
            f"{path.rstrip('/')}/capabilities",
            dependencies=kwargs.get("dependencies"),
            include_in_schema=kwargs.get("include_in_schema", True),
        )
        async def guidance_capabilities(request: Request, response: Response):
            headers = {"Cache-Control": "no-store"}
            if not await guidance_is_trusted(request):
                raise HTTPException(status_code=404, headers=headers)
            response.headers.update(headers)
            return {"custom": {"openbot.runGuidance": {"version": 1}}}

    @app.post(path, **kwargs)
    async def claude_agent_endpoint(input_data: RunAgentInput, request: Request):
        trusted = await guidance_is_trusted(request)
        accept_header = request.headers.get("accept")
        encoder = EventEncoder(accept=accept_header)

        async def event_generator():
            events = (
                adapter.run(input_data, trusted_guidance=True)
                if trusted else adapter.run(input_data)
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
