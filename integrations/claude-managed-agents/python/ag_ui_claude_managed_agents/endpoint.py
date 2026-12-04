"""FastAPI endpoint helper."""

from collections.abc import Awaitable, Callable
from typing import Any

from anthropic import APIError
from fastapi import APIRouter, FastAPI, Request, Response
from fastapi.responses import StreamingResponse

from ag_ui.core.types import RunAgentInput
from ag_ui.encoder import EventEncoder

from ._util import maybe_await
from .agent import ManagedAgentsAgent
from .context import primary_model_id, strip_openbot_guidance, supports_system_messages


def add_managed_agents_fastapi_endpoint(
    app: FastAPI | APIRouter,
    agent: ManagedAgentsAgent,
    path: str = "/",
    *,
    enable_run_guidance: bool = False,
    authorize_guidance: Callable[[Request], bool | Awaitable[bool]] | None = None,
    **kwargs: Any,
) -> None:
    """Add a Managed Agents endpoint to the FastAPI app.

    POST `path` runs one turn and streams the encoded AG-UI events. Closing
    the response (a client disconnect) cancels the run, which interrupts the
    managed session. GET `{path}/health` is a liveness probe and deliberately
    says nothing else: it is reachable by whoever can reach the endpoint, and
    the managed agent id it used to return is an internal identifier probes have
    no use for.

    Args:
        app: FastAPI application or APIRouter to register the routes on.
        agent: Managed Agents agent to serve.
        path: Path of the agent route.
        enable_run_guidance: Opt in to OpenBot run guidance on supported models.
        authorize_guidance: Sync or async request check for privileged guidance.
            Only a return value of True grants authority. The check runs during
            discovery and on POSTs containing either reserved context entry.
        **kwargs: Forwarded to ``app.post`` for the agent route (``name``,
            ``tags``, ``operation_id``, ``dependencies``, ``include_in_schema``,
            ...). ``dependencies`` and ``include_in_schema`` also apply to
            discovery. The liveness route stays independent.
    """
    route_prefix = path.rstrip("/")

    async def guidance_is_trusted(request: Request) -> bool:
        if not enable_run_guidance or authorize_guidance is None:
            return False
        return await maybe_await(authorize_guidance(request)) is True

    @app.post(path, **kwargs)
    async def managed_agents_endpoint(input_data: RunAgentInput, request: Request):
        ordinary_input = strip_openbot_guidance(input_data)
        if ordinary_input is not input_data and not await guidance_is_trusted(request):
            input_data = ordinary_input

        accept_header = request.headers.get("accept")
        encoder = EventEncoder(accept=accept_header)

        async def event_generator():
            async for event in agent.run(input_data):
                yield encoder.encode(event)

        return StreamingResponse(
            event_generator(), media_type=encoder.get_content_type()
        )

    @app.get(
        f"{route_prefix}/capabilities",
        dependencies=kwargs.get("dependencies"),
        include_in_schema=kwargs.get("include_in_schema", True),
    )
    async def capabilities(request: Request, response: Response):
        response.headers["Cache-Control"] = "no-store"
        if not await guidance_is_trusted(request):
            return {}
        # Discovery has no thread ID, so describe the configured hosted agent.
        try:
            definition = await agent._retrieve_managed_agent()
        except APIError as exc:
            await agent._report("run_guidance_model_lookup", exc)
            return {}
        if supports_system_messages(primary_model_id(definition)):
            return {"custom": {"openbot.runGuidance": {"version": 1}}}
        return {}

    @app.get(f"{route_prefix}/health")
    def health():
        """Liveness probe. Returns no identifiers: see the note above."""
        return {"status": "ok"}
