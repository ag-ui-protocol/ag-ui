"""FastAPI endpoint helper."""

from collections.abc import Awaitable, Callable
from typing import Any

from anthropic import APIError
from fastapi import APIRouter, FastAPI, Request, Response
from fastapi.responses import StreamingResponse

from ag_ui.core.types import RunAgentInput
from ag_ui.encoder import EventEncoder

from ._util import get, maybe_await
from .agent import ManagedAgentsAgent

_GUIDANCE_DESCRIPTIONS = {"OpenBot standing role", "OpenBot granted tools guidance"}
# https://platform.claude.com/docs/en/managed-agents/events-and-streaming#supported-models
_SYSTEM_MESSAGE_MODELS = {
    "claude-fable-5-2",
    "claude-mythos-5-2",
    "claude-fable-5-1",
    "claude-mythos-5-1",
    "claude-fable-5",
    "claude-mythos-5",
    "claude-opus-5-5",
    "claude-opus-5",
    "claude-opus-4-8",
    "claude-sonnet-5-5",
    "claude-haiku-5-5",
}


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

    async def accepts_guidance(request: Request) -> bool:
        if not enable_run_guidance or authorize_guidance is None:
            return False
        if await maybe_await(authorize_guidance(request)) is not True:
            return False

        try:
            definition = await agent._retrieve_managed_agent()
        except APIError as exc:
            await agent._report("run_guidance_model_lookup", exc)
            return False
        model = get(definition, "model")
        model_id = model if isinstance(model, str) else get(model, "id")
        return isinstance(model_id, str) and model_id in _SYSTEM_MESSAGE_MODELS

    @app.post(path, **kwargs)
    async def managed_agents_endpoint(input_data: RunAgentInput, request: Request):
        ordinary_context = [
            entry
            for entry in input_data.context
            if entry.description not in _GUIDANCE_DESCRIPTIONS
        ]
        if (
            len(ordinary_context) != len(input_data.context)
            and not await accepts_guidance(request)
        ):
            input_data = input_data.model_copy(update={"context": ordinary_context})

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
        if await accepts_guidance(request):
            return {"custom": {"openbot.runGuidance": {"version": 1}}}
        return {}

    @app.get(f"{route_prefix}/health")
    def health():
        """Liveness probe. Returns no identifiers: see the note above."""
        return {"status": "ok"}
