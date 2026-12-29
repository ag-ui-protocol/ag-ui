# src/endpoint.py

"""FastAPI endpoint for ADK middleware."""

import logging
import uuid
import warnings
from contextlib import aclosing
from collections.abc import Sequence
from inspect import isawaitable
from typing import Any, Awaitable, Callable, Coroutine, List, Mapping, Optional

from anyio import CancelScope

from ag_ui.core import (
    AssistantMessage,
    EventType,
    Message,
    RunAgentInput,
    RunErrorEvent,
    ToolMessage,
)
from ag_ui.encoder import EventEncoder
from fastapi import APIRouter, FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse, StreamingResponse
from google.adk.sessions.state import State as _ADKState
from pydantic import BaseModel

# Use ``sse-starlette`` for the SSE response so we can return a fully-formed
# ``EventSourceResponse`` (with built-in 15 s keep-alive pings and the
# ``Cache-Control: no-cache`` / ``X-Accel-Buffering: no`` headers) from inside
# a path operation that conditionally returns a different response type for
# non-SSE Accept values. ``fastapi.sse.EventSourceResponse`` (added in FastAPI
# 0.135) is intentionally a marker class -- its SSE encoding only applies when
# used via ``response_class=EventSourceResponse`` on a generator path operation,
# which is incompatible with branching on the request's ``Accept`` header.
# Pulling in ``sse-starlette`` keeps the ``fastapi`` floor at the long-standing
# ``>=0.115.2`` and avoids the more aggressive bump originally proposed.
from sse_starlette.sse import EventSourceResponse, ServerSentEvent

from .adk_agent import ADKAgent
from .event_translator import adk_events_to_messages
from .run_guidance import without_reserved_context
from .session_manager import CONTEXT_STATE_KEY, _is_processed_message_state_key

logger = logging.getLogger(__name__)

# ADK routes state keys carrying these prefixes to app-wide and user-wide
# scope instead of to the session.
_SCOPED_STATE_PREFIXES = (_ADKState.APP_PREFIX, _ADKState.USER_PREFIX)

AgentResolver = Callable[[Request, RunAgentInput], Awaitable[ADKAgent | None]]


def resolve_agent_from_message_history(
    messages: Sequence[Message],
    agent_registry: Mapping[str, ADKAgent],
) -> ADKAgent | None:
    """Resolve a tool-result resumption to its originating agent.

    This helper treats ``AssistantMessage.name`` as an explicit agent registry
    key. It scopes routing to the latest ``ToolMessage``, matches its
    ``ToolMessage.tool_call_id`` value to prior
    ``AssistantMessage.tool_calls[].id`` values in the same message history,
    and returns the corresponding registry agent.

    ``None`` is returned when the latest message is not a tool result, the
    matching assistant message is absent, the assistant message has no
    registry key in ``name``, or the key is unknown. This keeps the helper
    conservative so the caller can safely fall back to its normal routing
    policy.
    """
    if not messages or not isinstance(messages[-1], ToolMessage):
        return None

    tool_message = messages[-1]
    for message in reversed(messages[:-1]):
        if not isinstance(message, AssistantMessage):
            continue

        tool_call_ids = {tool_call.id for tool_call in message.tool_calls or []}
        if tool_message.tool_call_id not in tool_call_ids:
            continue

        if not message.name:
            return None
        return agent_registry.get(message.name)

    return None


_SESSION_READ_ERROR_MESSAGE = (
    "Failed to read the session for this thread from the session backend."
)


def _session_read_error_response(thread_id: str) -> JSONResponse:
    """The /agents/state failure response for a session backend read.

    Backend errors can name internal resources or other users' sessions, so
    callers log the exception and the client gets this stable message.
    """
    return JSONResponse(
        status_code=500,
        content={
            "threadId": thread_id,
            "threadExists": False,
            "state": {},
            "messages": [],
            "error": _SESSION_READ_ERROR_MESSAGE,
        },
    )


_NON_OBJECT_STATE_MESSAGE = "state must be a JSON object or null."


class _NonObjectStateError(ValueError):
    """``RunAgentInput.state`` is neither a JSON object nor null."""


def _non_object_state_response() -> JSONResponse:
    """Reject run state that is not a JSON object with a 422."""
    return JSONResponse(
        status_code=422,
        content={"detail": _NON_OBJECT_STATE_MESSAGE},
    )


def _build_run_error(message: str, code: str) -> RunErrorEvent:
    """Construct a ``RunErrorEvent`` with the given message and code.

    Centralized so the SSE and legacy streaming paths build identical error
    events and so tests can patch ``ag_ui_adk.endpoint.RunErrorEvent`` to
    drive the error-encoding fallback path directly.
    """
    return RunErrorEvent(type=EventType.RUN_ERROR, message=message, code=code)


async def _merge_extractor_state(
    input_data: RunAgentInput,
    request: Request,
    extract_state_fn: Optional[
        Callable[[Request, RunAgentInput], Coroutine[dict[str, Any], Any, Any]]
    ],
) -> RunAgentInput:
    """Scope client state to the session, then merge extractor state over it.

    ``app:``/``user:``-prefixed keys in the client-supplied state are removed
    first, before the extractor runs and before anything is merged. Running the
    removal ahead of both early returns matters: most deployments configure no
    extractor at all, and a removal placed after those returns would never run
    for them. It also means any prefixed key still present once this returns
    came from ``extract_state_from_request``, which is server-side.

    Raises:
        _NonObjectStateError: ``state`` is not a JSON object or null.
            ``RunAgentInput.state`` is typed ``Any``, so an array of
            ``[key, value]`` pairs passes validation. The prefix check below
            only reads object keys, and ``dict()`` on the array would rebuild
            the prefixed keys later, so only an object (or null, for no
            state) is accepted. Only the run endpoint can raise this:
            ``/capabilities`` and ``/agents/state`` build their input with
            ``state={}``.
    """
    if input_data.state is not None and not isinstance(input_data.state, dict):
        raise _NonObjectStateError(_NON_OBJECT_STATE_MESSAGE)
    existing_state = input_data.state if isinstance(input_data.state, dict) else {}
    scoped_key_count = sum(
        1
        for key in existing_state
        if isinstance(key, str) and key.startswith(_SCOPED_STATE_PREFIXES)
    )
    if scoped_key_count:
        logger.warning(
            "Dropped %d app/user scoped key(s) from client-supplied state; "
            "state sent with a run is scoped to the session. Supply app- or "
            "user-scoped keys from extract_state_from_request instead.",
            scoped_key_count,
        )
        existing_state = {
            key: value
            for key, value in existing_state.items()
            if not (isinstance(key, str) and key.startswith(_SCOPED_STATE_PREFIXES))
        }
        input_data = input_data.model_copy(update={"state": existing_state})

    if not extract_state_fn:
        return input_data

    extracted_state_dict = await extract_state_fn(request, input_data)
    if not extracted_state_dict:
        return input_data

    merged_state = {**existing_state, **extracted_state_dict}
    return input_data.model_copy(update={"state": merged_state})


async def _resolve_agent(
    default_agent: ADKAgent,
    request: Request,
    input_data: RunAgentInput,
    agent_resolver: Optional[AgentResolver],
) -> ADKAgent:
    """Resolve the request-scoped agent, falling back to the default agent."""
    if agent_resolver is None:
        return default_agent

    resolved_agent = await agent_resolver(request, input_data)
    if resolved_agent is None:
        return default_agent
    if not isinstance(resolved_agent, ADKAgent):
        raise TypeError("agent_resolver must return an ADKAgent instance or None")
    return resolved_agent


def _sse_event(raw_data: str, *, event: Optional[str] = None) -> ServerSentEvent:
    """Build a ``ServerSentEvent`` carrying ``raw_data`` byte-for-byte.

    ``sse_starlette``'s ``ServerSentEvent`` formats ``data=<str>`` as
    ``data: <str>\\n\\n`` without JSON-re-encoding, so passing the already
    JSON-serialized event through here preserves the pre-PR wire format
    exactly (``data: {json}\\n\\n``). The ``sep="\\n"`` keeps line endings as
    ``\\n`` rather than ``\\r\\n`` to match the byte-level format the existing
    test suite (and the prior ``EventEncoder`` output) uses.
    """
    if event is None:
        return ServerSentEvent(data=raw_data, sep="\n")
    return ServerSentEvent(data=raw_data, event=event, sep="\n")


class _ClosingEventSourceResponse(EventSourceResponse):
    """Close the body in its streaming task, including a cancelled send()."""

    async def stream_response(self, send):
        # sse-starlette 2.1 uses this public hook; newer releases use the
        # underscored hook below. Preserve the declared dependency floor.
        try:
            await super().stream_response(send)
        finally:
            with CancelScope(shield=True):
                await self.body_iterator.aclose()

    async def _stream_response(self, send):
        try:
            await super()._stream_response(send)
        finally:
            # The iterator owns ContextVar tokens from this task. Closing it
            # from a disconnect listener or GC finalizer uses another Context.
            with CancelScope(shield=True):
                await self.body_iterator.aclose()


class _ClosingStreamingResponse(StreamingResponse):
    """Apply the same deterministic closure to the legacy encoded stream."""

    async def stream_response(self, send):
        try:
            await super().stream_response(send)
        finally:
            with CancelScope(shield=True):
                await self.body_iterator.aclose()


async def _sse_stream(
    agent: "ADKAgent", input_data: RunAgentInput, *, trusted_guidance: bool = False
):
    """Yield ``ServerSentEvent``s for an SSE consumer.

    Wire format is byte-identical to the pre-PR ``EventEncoder`` output: each
    event becomes ``data: {json}\\n\\n``. The encoding error branch produces a
    ``RunErrorEvent`` (``code="ENCODING_ERROR"``) which is itself JSON-encoded
    and yielded; a final fallback frames a hard-coded JSON error so the client
    always sees a structured stream tail.
    """
    try:
        run = (
            agent.run(input_data, trusted_guidance=True)
            if trusted_guidance
            else agent.run(input_data)
        )
        async with aclosing(run) as events:
            async for event in events:
                try:
                    encoded = event.model_dump_json(by_alias=True)
                    logger.debug(f"HTTP Response: {encoded}")
                    yield _sse_event(encoded)
                except Exception as encoding_error:
                    logger.error(
                        f"❌ Event encoding error: {encoding_error}", exc_info=True
                    )
                    error_event = _build_run_error(
                        message=f"Event encoding failed: {str(encoding_error)}",
                        code="ENCODING_ERROR",
                    )
                    try:
                        yield _sse_event(
                            error_event.model_dump_json(by_alias=True)
                        )
                    except Exception:
                        logger.error(
                            "Failed to encode error event, yielding basic SSE error"
                        )
                        yield _sse_event(
                            '{"error": "Event encoding failed"}', event="error"
                        )
                    return
    except Exception as agent_error:
        logger.error(f"❌ ADKAgent error: {agent_error}", exc_info=True)
        try:
            error_event = _build_run_error(
                message=f"Agent execution failed: {str(agent_error)}",
                code="AGENT_ERROR",
            )
            yield _sse_event(
                error_event.model_dump_json(by_alias=True)
            )
        except Exception:
            logger.error("Failed to encode agent error event, yielding basic SSE error")
            yield _sse_event('{"error": "Agent execution failed"}', event="error")


async def _legacy_stream(
    agent: "ADKAgent",
    input_data: RunAgentInput,
    encoder: EventEncoder,
    *,
    trusted_guidance: bool = False,
):
    """Yield encoded byte-strings for a non-SSE ``StreamingResponse`` consumer.

    Re-engages the pre-PR ``EventEncoder.encode(...)`` path so any client that
    negotiates a non-``text/event-stream`` content type (e.g. a future binary
    framing under ``application/vnd.ag-ui.event+proto``) keeps working. Today
    the Python ``EventEncoder`` is a no-op SSE/JSON encoder, but the API
    surface and the runtime branch are preserved so that adding a binary
    encoder later doesn't require a separate endpoint change.
    """
    try:
        run = (
            agent.run(input_data, trusted_guidance=True)
            if trusted_guidance
            else agent.run(input_data)
        )
        async with aclosing(run) as events:
            async for event in events:
                try:
                    encoded = encoder.encode(event)
                    logger.debug(f"HTTP Response: {encoded}")
                    yield encoded
                except Exception as encoding_error:
                    logger.error(
                        f"❌ Event encoding error: {encoding_error}", exc_info=True
                    )
                    error_event = _build_run_error(
                        message=f"Event encoding failed: {str(encoding_error)}",
                        code="ENCODING_ERROR",
                    )
                    try:
                        yield encoder.encode(error_event)
                    except Exception:
                        logger.error(
                            "Failed to encode error event, yielding basic SSE error"
                        )
                        yield 'data: {"error": "Event encoding failed"}\n\n'
                    return
    except Exception as agent_error:
        logger.error(f"❌ ADKAgent error: {agent_error}", exc_info=True)
        try:
            error_event = _build_run_error(
                message=f"Agent execution failed: {str(agent_error)}",
                code="AGENT_ERROR",
            )
            yield encoder.encode(error_event)
        except Exception:
            logger.error("Failed to encode agent error event, yielding basic SSE error")
            yield 'data: {"error": "Agent execution failed"}\n\n'


class AgentStateRequest(BaseModel):
    """Request body for /agents/state endpoint.

    EXPERIMENTAL: This endpoint is subject to change in future versions.

    ``appName`` and ``userId`` are **deprecated** as primary identity inputs
    (ag-ui-protocol/ag-ui#1646). When ``extract_state_from_request`` is
    configured on the endpoint, identity is resolved from the extractor
    pipeline (matching the chat endpoint) and these body fields are ignored
    — a ``DeprecationWarning`` is emitted to surface the mismatch. They
    remain as a fallback only when no static value and no extractor produce
    an identity.
    """
    threadId: str
    appName: Optional[str] = None  # Deprecated fallback — see class docstring
    userId: Optional[str] = None   # Deprecated fallback — see class docstring
    name: Optional[str] = None
    properties: Optional[Any] = None


class AgentStateResponse(BaseModel):
    """Response body for /agents/state endpoint."""
    threadId: str
    threadExists: bool
    state: dict
    messages: list


def _header_to_key(header_name: str) -> str:
    """Convert header name to state key.

    Strips 'x-' prefix and converts hyphens to underscores.
    Example: 'x-user-id' -> 'user_id', 'x-tenant-id' -> 'tenant_id'
    """
    key = header_name.lower()
    if key.startswith("x-"):
        key = key[2:]
    return key.replace("-", "_")

def make_extract_headers(headers_to_extract: list[str]) -> Callable[[Request, RunAgentInput], Coroutine[dict[str,Any], Any, Any]]:
    """
    Replicate original extract_headers functionality via custom extractor
    Create an async function to extract specified headers into state.

    Args:
        headers_to_extract: List of HTTP header names to extract into state.
    Returns:
        Async function that extracts headers into state.
    """
    async def extract_headers(request: Request, input_data: RunAgentInput) -> dict[str, Any]:
        # Extract headers into state.headers if list provided
        if headers_to_extract:
            headers_dict = {}
            configured_keys = set()
            for header_name in headers_to_extract:
                state_key = _header_to_key(header_name)
                configured_keys.add(state_key)
                value = request.headers.get(header_name)
                if value is not None:
                    headers_dict[state_key] = value

            existing_state = (
                input_data.state if isinstance(input_data.state, dict) else {}
            )
            existing_headers = existing_state.get("headers")
            if not isinstance(existing_headers, dict):
                existing_headers = {}
            # A configured header is the server's to set. The request header
            # decides its key, and a value the run body put in
            # ``state.headers`` under that key is dropped, also when the
            # header is absent: extractors read identity from here
            # (``user_id``, ``tenant_id``), so a body value that survived
            # would let a client name another user.
            client_headers = {
                key: value
                for key, value in existing_headers.items()
                if key not in configured_keys
            }
            if headers_dict or len(client_headers) != len(existing_headers):
                merged_headers = {**client_headers, **headers_dict}
                merged_state = {**existing_state, "headers": merged_headers}
                return merged_state

        return {}

    return extract_headers

def add_adk_fastapi_endpoint(
    app: FastAPI | APIRouter,
    agent: ADKAgent,
    path: str = "/",
    extract_headers: Optional[List[str]] = None,
    extract_state_from_request: Optional[Callable[[Request, RunAgentInput], Coroutine[dict[str,Any], Any, Any]]] = None,
    agent_resolver: Optional[AgentResolver] = None,
    *,
    authorize_guidance: Optional[Callable[[Request], bool | Awaitable[bool]]] = None,
    trusted_ingress: bool = False,
    **kwargs: Any,
):
    """Add ADK middleware endpoint to FastAPI app.

    Args:
        app: FastAPI application instance
        agent: Configured ADKAgent instance
        path: API endpoint path
        extract_headers: Optional list of HTTP header names to extract into state. Cannot be used with extract_state_from_request.
        extract_state_from_request: Optional async function to extract values mapped from the request into state.
            State values returned from this function will override any existing state values. 
            The RunAgentInput is provided so conflicts can be identified and resolved appropriately.
            Cannot be used with extract_headers.
        agent_resolver: Optional async function that can select an ``ADKAgent``
            for the request after state extraction. Returning ``None`` uses
            the default agent.
        authorize_guidance: Host authorization for run, capabilities, and state
            requests. Return True to authorize instruction-level run guidance,
            False for anonymous handling, or raise HTTPException to reject the
            request. Takes precedence over ``trusted_ingress``.
        trusted_ingress: Set only when deployment access controls restrict this
            endpoint to authorized callers.
        **kwargs: Forwarded to ``app.post`` for the agent route (``name``,
            ``tags``, ``operation_id``, ``dependencies``, ``include_in_schema``,
            ...). ``dependencies`` also guards ``/capabilities`` and
            ``/agents/state``. The other kwargs apply to the agent route only,
            because values such as ``operation_id`` and ``name`` must stay
            unique per operation.

            ``/agents/state`` is registered at a fixed path, and FastAPI uses
            only the first registration of a path. If you call this helper
            several times on one app, give every call the same
            ``dependencies``. Otherwise the guard of the first call (or the
            absence of a guard) applies to ``/agents/state`` for all agents.
            The same applies to ``/capabilities`` when calls share a ``path``.

    Note:
        This function also adds an experimental POST /agents/state endpoint for
        consumption by front-end frameworks that need to retrieve thread state and
        message history. This endpoint is subject to change in future versions.
        When ``agent_resolver`` is configured, routing is applied to the run
        endpoint, ``/capabilities``, and ``/agents/state`` after request state
        extraction. Routed agents should share a session backend when continuity
        across route switches is expected. During HITL or long-running tool
        resumption, the resolver is responsible for returning the same agent
        that originated the open tool call.

        A resolver can pin tool-result resumptions to the agent that emitted
        the matching tool call by treating ``AssistantMessage.name`` as the
        agent registry key. For this convention to work, the inbound message
        history must preserve the assistant message that created the tool call,
        with ``name`` set to that registry key. Histories built only from live
        reducer events may not include that key unless the client preserves it.

        .. code-block:: python

            from ag_ui_adk import resolve_agent_from_message_history

            AGENT_REGISTRY = {
                "supervisor": supervisor_agent,
                "subagent1": subagent1_agent,
            }

            async def agent_resolver(request, input_data):
                history_agent = resolve_agent_from_message_history(
                    input_data.messages,
                    AGENT_REGISTRY,
                )
                if history_agent is not None:
                    return history_agent

                state = input_data.state if isinstance(input_data.state, dict) else {}
                return AGENT_REGISTRY.get(state.get("to_agent"))
    """
    extract_state_fn = extract_state_from_request
    if extract_headers is not None:
        if extract_state_from_request is None:
            warnings.warn(
                "The 'extract_headers' parameter is deprecated and will be removed in future versions. "
                "Please use 'extract_state_from_request' instead. Example: extract_state_from_request = make_extract_headers(extract_headers)",
                DeprecationWarning
            )
            # Create extractor from headers list
            extract_state_fn = make_extract_headers(extract_headers)
        else:
            raise ValueError("Cannot use both 'extract_headers' and 'extract_state_from_request' parameters together.")

    default_agent = agent

    # Route dependencies are how applications attach authentication, so they
    # must guard every route this helper registers, not only the agent route.
    # Identity kwargs such as ``name`` and ``operation_id`` stay on the agent
    # route because they must be unique per operation.
    guard_kwargs: dict[str, Any] = {}
    if "dependencies" in kwargs:
        guard_kwargs["dependencies"] = kwargs["dependencies"]

    async def guidance_is_trusted(request: Request) -> bool:
        if authorize_guidance is None:
            return trusted_ingress is True
        authorized = authorize_guidance(request)
        if isawaitable(authorized):
            authorized = await authorized
        return authorized is True

    @app.post(path, **kwargs)
    async def adk_endpoint(input_data: RunAgentInput, request: Request):
        """ADK middleware endpoint.

        Negotiates the response framing on the request's ``Accept`` header via
        ``EventEncoder.get_content_type()``:

        * ``text/event-stream`` (the default for browsers / ``EventSource``
          consumers) is served via ``EventSourceResponse``, which adds a 15 s
          ``: ping`` keep-alive comment and sets ``Cache-Control: no-cache`` /
          ``X-Accel-Buffering: no`` headers so proxies (Cloud Run, AWS API
          Gateway, nginx ingress) and Node ``undici`` sockets don't drop idle
          streams during long-running tool calls.
        * Any other content type negotiated by ``EventEncoder`` (e.g. a future
          ``application/vnd.ag-ui.event+proto``) keeps the legacy
          ``StreamingResponse(encoder.encode(...))`` framing so binary clients
          continue to work without keep-alive pings (which are SSE-specific).
        """

        trusted = await guidance_is_trusted(request)
        try:
            input_data = await _merge_extractor_state(
                input_data, request, extract_state_fn
            )
        except _NonObjectStateError:
            return _non_object_state_response()
        agent = await _resolve_agent(
            default_agent, request, input_data, agent_resolver
        )
        trusted = trusted and getattr(agent, "_enable_run_guidance", False) is True

        # ``EventEncoder`` types ``accept`` as ``str`` (not ``Optional[str]``);
        # pass an empty string when the client didn't send an ``Accept`` header
        # so we still hit the default ``text/event-stream`` content type.
        accept_header = request.headers.get("accept", "")
        encoder = EventEncoder(accept=accept_header)
        content_type = encoder.get_content_type()

        if content_type == "text/event-stream":
            return _ClosingEventSourceResponse(
                _sse_stream(agent, input_data, trusted_guidance=trusted)
            )
        return _ClosingStreamingResponse(
            _legacy_stream(agent, input_data, encoder, trusted_guidance=trusted),
            media_type=content_type,
        )

    capabilities_path = f"{path.rstrip('/')}/capabilities" if path != "/" else "/capabilities"

    @app.get(capabilities_path, **guard_kwargs)
    async def capabilities_endpoint(request: Request):
        """Return the agent's declared capabilities.

        Allows frontend clients to discover what features the agent supports
        before initiating a run (e.g., predictive chips, suggested questions).
        The request extractor and resolver are applied with a fixed synthetic
        input so selection only depends on request/extractor context. Returns
        an empty object when no capabilities are configured.
        """
        await guidance_is_trusted(request)
        try:
            synthetic_input = RunAgentInput(
                thread_id="capabilities",
                run_id="capabilities",
                state={},
                messages=[],
                tools=[],
                context=[],
                forwarded_props=None,
            )
            synthetic_input = await _merge_extractor_state(
                synthetic_input, request, extract_state_fn
            )
            agent = await _resolve_agent(
                default_agent, request, synthetic_input, agent_resolver
            )
            caps = agent.get_capabilities()
            if caps is None:
                logger.debug("Capabilities endpoint called but no capabilities configured on agent")
                return JSONResponse(content={})
            return JSONResponse(content=caps)
        except HTTPException:
            raise
        except Exception as e:
            logger.error(f"Error in capabilities endpoint: {e}", exc_info=True)
            return JSONResponse(
                status_code=500,
                content={"error": f"Failed to retrieve capabilities: {str(e)}"}
            )

    @app.post("/agents/state", **guard_kwargs)
    async def agents_state_endpoint(request_data: AgentStateRequest, request: Request):
        """EXPERIMENTAL: Retrieve thread state and message history.

        This endpoint allows front-end frameworks to retrieve the current state
        and message history for a thread without initiating a new agent run.

        WARNING: This is an experimental endpoint and is subject to change in
        future versions. It is provided to support front-end frameworks that
        require on-demand access to thread state.

        Identity resolution mirrors the chat endpoint so that
        ``extract_state_from_request`` (and the legacy ``extract_headers``)
        is not bypassed when used as an auth hook (#1646). A synthetic
        ``RunAgentInput`` is constructed from the request body and threaded
        through the same extractor pipeline; the resulting state is then
        consulted for ``app_name``/``user_id`` alongside the agent-level
        static values and extractors. Body ``appName``/``userId`` are kept
        as a documented fallback for deployments that configure neither.

        Args:
            request_data: Request containing threadId and optional name/properties
            request: Underlying FastAPI ``Request`` (used by the extractor pipeline)

        Returns:
            JSON response with threadId, threadExists, state, and messages
        """
        thread_id = request_data.threadId

        await guidance_is_trusted(request)
        try:
            synthetic_input = RunAgentInput(
                thread_id=thread_id,
                run_id=f"agents-state-{uuid.uuid4()}",
                state={},
                messages=[],
                tools=[],
                context=[],
                forwarded_props=None,
            )

            if extract_state_fn:
                synthetic_input = await _merge_extractor_state(
                    synthetic_input, request, extract_state_fn
                )

            agent = await _resolve_agent(
                default_agent, request, synthetic_input, agent_resolver
            )

            extractor_state = (
                synthetic_input.state if isinstance(synthetic_input.state, dict) else {}
            )

            # Identity precedence (matches chat endpoint, then falls back to body):
            #   1. ADKAgent static value
            #   2. ADKAgent-level extractor against post-extractor state
            #   3. state["app_name"] / state["user_id"] written by extract_state_fn
            #      (so JWT-style hooks work without also wiring an ADKAgent extractor)
            #   4. Body field (deprecated when an extractor is configured)
            if agent._static_app_name:
                app_name = agent._static_app_name
            elif getattr(agent, "_app_name_extractor", None):
                app_name = agent._app_name_extractor(synthetic_input)
            elif "app_name" in extractor_state:
                app_name = extractor_state["app_name"]
            else:
                app_name = request_data.appName

            if agent._static_user_id:
                user_id = agent._static_user_id
            elif getattr(agent, "_user_id_extractor", None):
                user_id = agent._user_id_extractor(synthetic_input)
            elif "user_id" in extractor_state:
                user_id = extractor_state["user_id"]
            else:
                user_id = request_data.userId

            if extract_state_fn and (request_data.appName or request_data.userId):
                warnings.warn(
                    "appName/userId in the /agents/state request body are "
                    "deprecated when extract_state_from_request is configured. "
                    "Identity is resolved from the extractor pipeline; body "
                    "values are ignored unless the extractor produces neither. "
                    "See ag-ui-protocol/ag-ui#1646.",
                    DeprecationWarning,
                    stacklevel=2,
                )

            if not app_name or not user_id:
                return JSONResponse(content={
                    "threadId": thread_id,
                    "threadExists": False,
                    "state": "{}",
                    "messages": "[]",
                    "error": "appName and userId are required (either in request or as agent static values)"
                })

            session = None
            session_id = None

            # Fast path: check cache first
            metadata = agent._get_session_metadata(thread_id, user_id, app_name=app_name)
            if metadata:
                session_id, cached_app_name, cached_user_id = metadata
                try:
                    service = agent._session_manager._session_service
                    session = await service.get_session(
                        session_id=session_id,
                        app_name=cached_app_name,
                        user_id=cached_user_id
                    )
                except Exception:
                    logger.exception(
                        "Cached session read failed in /agents/state "
                        "for thread %s",
                        thread_id,
                    )
                    return _session_read_error_response(thread_id)
                # Use cached values for subsequent operations
                app_name = cached_app_name
                user_id = cached_user_id

            # Both cold history reads and runs use the same scoped identity policy.
            if not session:
                try:
                    session = await agent._session_manager.resolve_existing_session(
                        thread_id=thread_id, app_name=app_name, user_id=user_id
                    )
                except Exception:
                    logger.exception(
                        "Session lookup failed in /agents/state for thread %s",
                        thread_id,
                    )
                    return _session_read_error_response(thread_id)
                if session:
                    session_id = session.id
                    agent._session_lookup_cache[(thread_id, user_id, app_name)] = (
                        session_id, app_name, user_id
                    )

            thread_exists = session is not None

            # A failed read must surface as an error, not as an empty thread.
            state = {}
            if thread_exists:
                try:
                    state = await agent._session_manager.get_session_state(
                        session_id=session_id,
                        app_name=app_name,
                        user_id=user_id,
                        raise_on_error=True,
                    ) or {}
                except Exception:
                    logger.exception(
                        "State read failed in /agents/state for thread %s",
                        thread_id,
                    )
                    return _session_read_error_response(thread_id)

            if (
                CONTEXT_STATE_KEY in state
                and getattr(agent, "_enable_run_guidance", False) is True
            ):
                state = {
                    **state,
                    CONTEXT_STATE_KEY: without_reserved_context(
                        state[CONTEXT_STATE_KEY]
                    ),
                }

            # Get messages from session events
            messages = []
            if thread_exists and hasattr(session, 'events') and session.events:
                messages = adk_events_to_messages(session.events)

            # Convert messages to dict format for JSON serialization
            messages_dict = [msg.model_dump(by_alias=True) for msg in messages]

            return JSONResponse(content={
                "threadId": thread_id,
                "threadExists": thread_exists,
                "state": {
                    key: value for key, value in state.items()
                    if not _is_processed_message_state_key(key)
                },
                "messages": messages_dict
            })

        except HTTPException:
            raise
        except Exception as e:
            logger.error(f"Error in /agents/state endpoint: {e}", exc_info=True)
            return JSONResponse(
                status_code=500,
                content={
                    "threadId": thread_id,
                    "threadExists": False,
                    "state": {},
                    "messages": [],
                    "error": str(e)
                }
            )


def create_adk_app(
    agent: ADKAgent,
    path: str = "/",
    extract_headers: Optional[List[str]] = None,
    extract_state_from_request: Optional[Callable[[Request, RunAgentInput], Coroutine[dict[str,Any], Any, Any]]] = None,
    agent_resolver: Optional[AgentResolver] = None,
    **kwargs: Any,
) -> FastAPI:
    """Create a FastAPI app with ADK middleware endpoint.

    Args:
        agent: Configured ADKAgent instance
        path: API endpoint path
        extract_headers: Optional list of HTTP header names to extract into state. Cannot be used with extract_state_from_request.
        extract_state_from_request: Optional async function to extract values mapped from the request into state.
            State values returned from this function will override any existing state values. 
            The RunAgentInput is provided so conflicts can be identified and resolved appropriately.
            Cannot be used with extract_headers.
        agent_resolver: Optional async function that can select an ``ADKAgent``
            for the request after state extraction. Returning ``None`` uses
            the default agent.
        **kwargs: Forwarded to ``app.post`` for the agent route (``name``,
            ``tags``, ``operation_id``, ``dependencies``, ``include_in_schema``,
            ...). ``dependencies`` also guards ``/capabilities`` and
            ``/agents/state``, so authentication applies to every route this
            helper registers. The other kwargs apply to the agent route only,
            because values such as ``operation_id`` and ``name`` must stay
            unique per operation.

    Returns:
        FastAPI application instance
    """
    app = FastAPI(title="ADK Middleware for AG-UI Protocol")
    add_adk_fastapi_endpoint(
        app,
        agent,
        path,
        extract_headers=extract_headers,
        extract_state_from_request=extract_state_from_request,
        agent_resolver=agent_resolver,
        **kwargs,
    )
    return app
