"""A2UI subagent tool factory for Google ADK agents (OSS-158).

Adapter over ``ag-ui-a2ui-toolkit``: it reuses op builders, prompt assembly,
history lookup and the 0.9 recovery loop. Native 1.0 validation/recovery lives
in ``a2ui_protocol`` until the published toolkit supports that protocol.
ADK glue includes the ``BaseTool`` decorator, runtime/state access, model invocation,
and — unlike LangGraph, which gets it free via langchain's ``astream_events`` —
explicit emission of the nested ``render_a2ui`` tool-call stream onto the run's
event queue so the middleware paint gate and client see progressive components.

Mirrors the LangGraph ``get_a2ui_tools`` factory: it takes the shared
``A2UIToolParams`` so a new toolkit knob reaches this adapter with no signature
change.
"""

from __future__ import annotations

import asyncio
import copy
import json
import logging
import threading
import uuid
from contextlib import aclosing
from functools import partial
from typing import Any, Optional

from google.adk.models.llm_request import LlmRequest
from google.adk.tools import BaseTool
from google.genai import types

from ag_ui.core import (
    ActivitySnapshotEvent,
    EventType,
    RunAgentInput,
    ToolCallArgsEvent,
    ToolCallEndEvent,
    ToolCallStartEvent,
    ToolMessage,
)

from ag_ui_a2ui_toolkit import (
    A2UIGenerationError,
    A2UI_OPERATIONS_KEY,
    A2UIToolParams,
    GENERATE_A2UI_TOOL_NAME,
    RENDER_A2UI_TOOL_DEF,
    build_a2ui_envelope,
    prepare_a2ui_request,
    resolve_a2ui_tool_params,
    run_a2ui_generation_with_recovery,
    validate_a2ui_components,
    wrap_error_envelope,
)

from .a2ui_google_sdk import (
    catalog_protocol_version,
    create_express_processor,
    heal_json_arg,
    normalize_catalog_dict,
    render_catalog_instructions,
)
from .a2ui_partial_snapshot import prune_partial_components
from .a2ui_protocol import (
    run_v1_generation_with_recovery,
    v1_binding_errors,
    v1_guidelines,
    validate_v1_components,
)
from .event_translator import adk_events_to_messages
from .session_manager import CONTEXT_STATE_KEY

logger = logging.getLogger("ag_ui_adk")

# The inner structured-output tool the subagent is forced to call.
_RENDER_A2UI_NAME = "render_a2ui"

#: Default name of the render tool the A2UI middleware injects as a frontend
#: tool (and that auto-injection drops, so the model calls ``generate_a2ui``
#: directly instead of the bare render proxy). Sourced from the shared toolkit
#: contract so a rename upstream propagates here.
RENDER_A2UI_TOOL_NAME: str = RENDER_A2UI_TOOL_DEF["function"]["name"]

#: Attribute marking a ``generate_a2ui`` tool this adapter auto-injected, so the
#: per-run wiring can tell its OWN injection apart from a dev-wired tool (which
#: always wins — see the USER-PREVAILS branch in ``plan_a2ui_injection``).
_A2UI_AUTOINJECT_ATTR = "_a2ui_auto_injected"


class _ExpressOutputError(ValueError):
    """The compiled output cannot be represented by this single-surface tool."""


def _versioned_envelope(version: str, **kwargs: Any) -> str:
    """Reuse toolkit assembly while selecting the catalog's wire protocol."""
    envelope = json.loads(build_a2ui_envelope(**kwargs))
    for operation in envelope[A2UI_OPERATIONS_KEY]:
        operation["version"] = version
    return json.dumps(envelope)


def _prior_surface_configuration(messages: list, surface_id: str) -> tuple[str, dict]:
    """Read the protocol and creation attributes of the current surface lifetime.

    The toolkit reconstructs components/data/catalog ID but discards versions.
    Prefer the create operation, stopping at a deletion so older lifetimes
    cannot supply the version. Sparse histories can fall back to an update;
    legacy history without version declarations retains the 0.9 default. Retain
    creation attributes so an update activity can recreate the same surface.
    """
    latest_version = None
    for message in reversed(messages):
        if getattr(message, "role", None) != "tool":
            continue
        envelope = A2UISubAgentTool._extract_envelope(message.content)
        if envelope is None:
            continue
        operations = envelope.get(A2UI_OPERATIONS_KEY)
        if not isinstance(operations, list):
            continue
        for operation in reversed(operations):
            if not isinstance(operation, dict):
                continue
            for action in (
                "createSurface",
                "updateComponents",
                "updateDataModel",
                "deleteSurface",
            ):
                body = operation.get(action)
                if not isinstance(body, dict) or body.get("surfaceId") != surface_id:
                    continue
                if action == "deleteSurface":
                    return latest_version or "v0.9", {}
                version = operation.get("version")
                if version is not None:
                    version = catalog_protocol_version(
                        {"protocolVersion": version}
                    ).value
                    if latest_version is None:
                        latest_version = version
                if action == "createSurface":
                    version = version or "v0.9"
                    keys = (
                        "sendDataModel",
                        "theme" if version == "v0.9" else "metadata",
                    )
                    attributes = {
                        key: copy.deepcopy(body[key]) for key in keys if key in body
                    }
                    return version, attributes
    return latest_version or "v0.9", {}


# Description the A2UI middleware stamps on the schema context entry. MUST stay
# byte-identical to the middleware's exported A2UI_SCHEMA_CONTEXT_DESCRIPTION
# (middlewares/a2ui-middleware/src/index.ts) and the LangGraph adapter's copy —
# exact-equality match routes the schema into state["ag-ui"]["a2ui_schema"]
# instead of leaking it into generic context. Any drift silently misroutes it.
A2UI_SCHEMA_CONTEXT_DESCRIPTION = (
    "A2UI Component Schema — available components for generating UI surfaces. "
    "Use these component names and properties when creating A2UI operations."
)


def validate_inference_format(value: Any, *, field: str = "inference_format") -> str:
    """Reject malformed format selections rather than silently switching modes."""
    if not isinstance(value, str) or value not in ("express", "direct_json"):
        raise ValueError(f"{field} must be 'express' or 'direct_json'; got {value!r}")
    return value


def run_inference_format(input: RunAgentInput, config: Optional[dict]) -> Optional[str]:
    """Resolve a run override without mutating the backend's tool defaults."""
    forwarded = input.forwarded_props if isinstance(input.forwarded_props, dict) else {}
    if "a2ui" in forwarded:
        a2ui = forwarded["a2ui"]
        if not isinstance(a2ui, dict):
            raise ValueError("forwarded_props.a2ui must be an object")
        if "inferenceFormat" in a2ui:
            return validate_inference_format(
                a2ui["inferenceFormat"], field="forwarded_props.a2ui.inferenceFormat"
            )
    if config is not None and "inference_format" in config:
        return validate_inference_format(config["inference_format"])
    return None


class A2UISubAgentTool(BaseTool):
    """ADK tool that delegates A2UI surface generation to a forced-tool-call
    subagent invocation and drives the toolkit recovery loop.

    The recovery loop (``run_a2ui_generation_with_recovery``) is synchronous; the
    model stream and event-queue emission are async. ``run_async`` bridges the
    two by running the loop on a worker thread (``asyncio.to_thread``) whose
    synchronous ``invoke_subagent`` callback drives the async per-attempt stream
    back on the run's event loop (``run_coroutine_threadsafe``). This keeps the
    published toolkit untouched.
    """

    def __init__(self, cfg: dict):
        super().__init__(
            name=cfg["tool_name"],
            description=cfg["tool_description"],
            is_long_running=False,
        )
        self._cfg = cfg
        self._model = cfg["model"]
        self._guidelines = cfg["guidelines"]
        self._default_surface_id = cfg["default_surface_id"]
        # True when the host set no default_surface_id: then each new surface
        # gets an id of its own (see run_async).
        self._unique_surface_ids = cfg.get("unique_surface_ids", False)
        self._default_catalog_id = cfg["default_catalog_id"]
        self._catalog = cfg["catalog"]
        self._recovery = cfg["recovery"]
        self._on_a2ui_attempt = cfg["on_a2ui_attempt"]
        self._inference_format = validate_inference_format(
            cfg.get("inference_format", "direct_json")
        )
        # Injected per-run by ADKAgent so the tool can emit nested tool-call
        # events onto the active run's stream.
        self.event_queue: Any = None

    def for_run(
        self, event_queue: Any, *, inference_format: Optional[str] = None
    ) -> "A2UISubAgentTool":
        """Return a per-run clone bound to ``event_queue``.

        The construction-time tool is shared across concurrent runs; ADKAgent
        swaps in this clone per run so each emits onto its own stream without
        mutating the shared instance (mirrors the ClientProxyToolset swap).
        """
        cfg = dict(self._cfg)
        if inference_format is not None:
            cfg["inference_format"] = validate_inference_format(inference_format)
        clone = A2UISubAgentTool(cfg)
        clone.event_queue = event_queue
        # Preserve the auto-inject marker so a per-run clone of an auto-injected
        # tool is still recognized as auto-injected (parity with the dev-wired
        # path, which carries no marker).
        if getattr(self, _A2UI_AUTOINJECT_ATTR, False):
            setattr(clone, _A2UI_AUTOINJECT_ATTR, True)
        return clone

    def _get_declaration(self) -> Optional[types.FunctionDeclaration]:
        """Declare ``generate_a2ui`` to the parent agent's planner."""
        return types.FunctionDeclaration(
            name=self.name,
            description=self.description,
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "intent": types.Schema(
                        type=types.Type.STRING,
                        description=(
                            "'create' to render a new surface, or 'update' to "
                            "modify a surface already rendered in this conversation."
                        ),
                    ),
                    "target_surface_id": types.Schema(
                        type=types.Type.STRING,
                        description="Surface id to modify when intent='update'.",
                    ),
                    "changes": types.Schema(
                        type=types.Type.STRING,
                        description="Natural-language changes to apply on update.",
                    ),
                },
            ),
        )

    async def run_async(self, *, args: dict[str, Any], tool_context: Any) -> Any:
        """Generate or edit an A2UI surface, returning the operations envelope."""
        intent = args.get("intent", "create")
        target_surface_id = args.get("target_surface_id")
        changes = args.get("changes")
        # Without a host default_surface_id, a new surface gets an id of its
        # own. A client that keys surfaces by id (CopilotKit 2.x) otherwise
        # replaces the previous dashboard with each new one, because every
        # create shares the toolkit default. The id comes from the tool call,
        # so a replayed run (a recorded fixture) gets the same id. An update
        # keeps the surface it targets; a host default_surface_id keeps its
        # meaning.
        if target_surface_id:
            surface_id = target_surface_id
        elif self._unique_surface_ids and intent != "update":
            call_id = getattr(tool_context, "function_call_id", None)
            surface_id = f"{self._default_surface_id}-{call_id or uuid.uuid4().hex[:8]}"
        else:
            surface_id = self._default_surface_id

        events = self._session_events(tool_context)
        # AG-UI messages drive prepare_a2ui_request's prior-surface lookup
        # (intent="update"); the genai conversation drives the subagent call.
        messages = self._normalize_a2ui_tool_results(adk_events_to_messages(events))
        conversation = self._conversation_contents(events)
        state, schema_value = self._state_view(tool_context)
        is_express = self._inference_format == "express"
        processor: Any = None
        guidelines = self._guidelines

        # Single catalog, client-sourced (no drift): prefer a host-supplied catalog
        # param, else the middleware-injected schema. Render it via Google's
        # Direct JSON catalog instructions (protocol envelope + common-types
        # DEFINITIONS the injected catalog only references + components) into the
        # prompt slot — richer than dumping the raw catalog. Render is best-effort
        # and tolerates the client's non-conformant catalog; on failure we leave the
        # raw schema text in the slot (today's behavior).
        catalog_source = self._catalog if self._catalog is not None else schema_value
        from a2ui.core.schema import ProtocolVersion

        try:
            protocol = catalog_protocol_version(catalog_source)
            if protocol not in (ProtocolVersion.V0_9, ProtocolVersion.V1_0):
                raise ValueError("ADK A2UI requires protocol version 0.9 or 1.0")
        except ValueError as error:
            return self._as_tool_return(wrap_error_envelope(str(error)))
        version = protocol.value
        validation_catalog = normalize_catalog_dict(
            catalog_source, default_catalog_id=self._default_catalog_id
        )
        catalog_id = (validation_catalog or {}).get(
            "catalogId", self._default_catalog_id
        )
        if is_express:
            from a2ui.core import A2uiError

            try:
                processor = create_express_processor(
                    catalog_source,
                    default_catalog_id=self._default_catalog_id,
                    surface_id=surface_id,
                )
                guidelines = (
                    v1_guidelines(self._guidelines, direct_json=False)
                    if protocol == ProtocolVersion.V1_0
                    else dict(self._guidelines or {})
                )
                custom_generation = guidelines.get("generation_guidelines") or ""
                guidelines["generation_guidelines"] = (
                    processor.prompt_snippet + "\n\n" + custom_generation
                )
                state.setdefault("ag-ui", {}).pop("a2ui_schema", None)
            except (A2uiError, ValueError) as error:
                return self._as_tool_return(
                    wrap_error_envelope(f"Invalid Express catalog: {error}")
                )
        else:
            if protocol == ProtocolVersion.V1_0:
                guidelines = v1_guidelines(self._guidelines, direct_json=True)
            instructions = render_catalog_instructions(
                catalog_source, default_catalog_id=self._default_catalog_id
            )
            if instructions is not None:
                state.setdefault("ag-ui", {})["a2ui_schema"] = instructions

        prep = prepare_a2ui_request(
            intent=intent,
            target_surface_id=target_surface_id,
            changes=changes,
            messages=messages,
            state=state,
            guidelines=guidelines,
        )
        if prep.get("error"):
            return self._as_tool_return(wrap_error_envelope(prep["error"]))
        if prep.get("prior"):
            try:
                prior_version, creation_attributes = _prior_surface_configuration(
                    messages, surface_id
                )
                if prior_version != version:
                    raise ValueError(
                        f"Cannot change surface protocol version from {prior_version} "
                        f"to {version}; create a new surface instead"
                    )
                prep["prior_creation_attributes"] = creation_attributes
            except ValueError as error:
                return self._as_tool_return(wrap_error_envelope(str(error)))
        if is_express and prep.get("prior"):
            prior_catalog_id = prep["prior"].get("catalogId")
            if (
                prior_catalog_id
                and prior_catalog_id != processor.active_catalogs[0].catalog_id
            ):
                return self._as_tool_return(
                    wrap_error_envelope(
                        "The Express catalog must match the existing "
                        "surface's catalogId"
                    )
                )

        # One stable nested tool-call id is reused across recovery attempts so
        # the middleware/client swap the in-progress surface in place rather than
        # stacking N tool calls.
        surface_tool_call_id = f"a2ui-render-{uuid.uuid4().hex[:8]}"
        activity_key = (
            getattr(tool_context, "function_call_id", None) or surface_tool_call_id
        )
        loop = asyncio.get_running_loop()
        pending = set()
        # Loop-side tasks running each attempt's model stream. Cancelling the
        # cross-thread future only schedules their cancellation, so they are
        # tracked here and awaited before a cancelled run is allowed to finish.
        attempt_tasks: set[asyncio.Task] = set()
        cancelled = threading.Event()

        async def _tracked(invoke):
            task = asyncio.current_task()
            attempt_tasks.add(task)
            try:
                return await invoke
            finally:
                attempt_tasks.discard(task)

        def _invoke_subagent(prompt: str, attempt: int) -> Optional[dict]:
            if cancelled.is_set():
                raise asyncio.CancelledError()
            invoke = (
                self._stream_express_attempt(
                    prompt,
                    conversation,
                    processor,
                    prep,
                    activity_key,
                    surface_id,
                    validation_catalog,
                )
                if is_express
                else self._stream_one_attempt(
                    prompt, attempt, surface_tool_call_id, conversation
                )
            )
            future = asyncio.run_coroutine_threadsafe(_tracked(invoke), loop)
            pending.add(future)
            if cancelled.is_set():
                future.cancel()
            try:
                return future.result()
            finally:
                pending.discard(future)

        def _build_envelope(generated: dict) -> str:
            if is_express:
                return json.dumps({A2UI_OPERATIONS_KEY: generated["_operations"]})
            return _versioned_envelope(
                version,
                args=generated,
                is_update=prep["is_update"],
                target_surface_id=target_surface_id,
                prior=prep.get("prior"),
                default_surface_id=surface_id,
                default_catalog_id=catalog_id,
            )

        def on_attempt(record: dict) -> None:
            if cancelled.is_set():
                return
            record["inference_format"] = self._inference_format
            if self._on_a2ui_attempt:
                self._on_a2ui_attempt(record)
            if is_express and not record["ok"]:
                max_attempts = (self._recovery or {}).get("maxAttempts", 3)
                content = {
                    "status": (
                        "retrying" if record["attempt"] < max_attempts else "failed"
                    ),
                    "attempt": record["attempt"] + 1,
                    "maxAttempts": max_attempts,
                    "errors": record["errors"],
                }
                asyncio.run_coroutine_threadsafe(
                    self._emit_express_activity(activity_key, content), loop
                ).result()

        try:
            result = await asyncio.to_thread(
                (
                    partial(
                        run_v1_generation_with_recovery, validate_schema=not is_express
                    )
                    if protocol == ProtocolVersion.V1_0
                    else run_a2ui_generation_with_recovery
                ),
                base_prompt=prep["prompt"],
                catalog=validation_catalog,
                config=self._recovery,
                invoke_subagent=_invoke_subagent,
                build_envelope=_build_envelope,
                on_attempt=on_attempt,
            )
        except asyncio.CancelledError:
            cancelled.set()
            # Cancelling each future schedules exactly one cancellation of its
            # loop-side task (a task not yet started never runs). Do not cancel
            # the tasks again: a second cancel would interrupt their cleanup.
            for future in list(pending):
                future.cancel()
            # Stop/disconnect must not return while a model stream still runs:
            # wait for the started attempt tasks to finish unwinding.
            while attempt_tasks:
                await asyncio.gather(*attempt_tasks, return_exceptions=True)
            raise
        return self._as_tool_return(result["envelope"])

    async def _emit_express_activity(self, key: str, content: dict) -> None:
        """Use the middleware's existing stable, replacing A2UI activity contract."""
        if self.event_queue is not None:
            await self.event_queue.put(
                ActivitySnapshotEvent(
                    type=EventType.ACTIVITY_SNAPSHOT,
                    activity_type="a2ui-surface",
                    message_id=f"a2ui-surface-{key}",
                    content={**content, "inferenceFormat": "express"},
                    replace=True,
                )
            )

    async def _stream_express_attempt(
        self,
        prompt: str,
        conversation: list,
        processor: Any,
        prep: dict,
        activity_key: str,
        surface_id: str,
        validation_catalog: Optional[dict],
    ) -> dict:
        """Forward text to the upstream SDK stream and publish validated snapshots.

        The SDK owns parsing, progressive healing, state transactions and errors.
        Already-published valid snapshots cannot be rolled back; a rejected
        attempt is replaced by the normal retry/failure lifecycle activity.
        """
        from a2ui.core import A2uiError
        from a2ui.parser import A2uiPart
        from a2ui.parser.messages import to_message_dicts
        from a2ui.utils import validate_payload

        state = processor.create_state()
        catalog_id = processor.active_catalogs[0].catalog_id
        version = catalog_protocol_version(processor.active_catalogs[0].to_json()).value
        validate_components = (
            partial(validate_v1_components, validate_schema=False)
            if version == "1.0"
            else validate_a2ui_components
        )

        def bindings_ready(value: dict, data: dict) -> bool:
            if version == "1.0":
                return not v1_binding_errors(value, data, location="components[0]")
            # The shared toolkit owns 0.9 binding readiness. Topology diagnostics
            # for this isolated wire value do not determine its readiness.
            result = validate_a2ui_components(components=[value], data=data)
            return all(
                error["code"] != "unresolved_binding" for error in result["errors"]
            )

        prior = prep.get("prior")
        prior_components = {}
        if prior:
            seed_ops = json.loads(
                _versioned_envelope(
                    version,
                    args={
                        "surfaceId": surface_id,
                        "components": prior["components"],
                        "data": prior.get("data"),
                    },
                    is_update=False,
                    target_surface_id=None,
                    prior=None,
                    default_catalog_id=catalog_id,
                )
            )[A2UI_OPERATIONS_KEY]
            seed_ops[0]["createSurface"].update(
                copy.deepcopy(prep.get("prior_creation_attributes", {}))
            )
            state.apply(seed_ops)
            prior_components = {
                component.id: component.component_tree
                for component in state.get_surface(surface_id).components_model.values
            }
        stream = processor.open_stream(state=state)
        last_generated = None
        last_content = None
        generated_operations = False

        async def publish(parts: list, *, final: bool = False) -> None:
            nonlocal last_generated, last_content, generated_operations
            if not any(isinstance(part, A2uiPart) for part in parts) and not final:
                return
            for part in parts:
                if isinstance(part, A2uiPart):
                    messages = to_message_dicts(part.a2ui)
                    generated_operations = generated_operations or bool(messages)
                    for op in messages:
                        for action, body in op.items():
                            if action == "version":
                                continue
                            if action not in (
                                "createSurface",
                                "updateComponents",
                                "updateDataModel",
                            ):
                                raise _ExpressOutputError(
                                    f"ADK Express does not support {action}"
                                )
                            if body.get("surfaceId") != surface_id:
                                raise _ExpressOutputError(
                                    f"Express must target surface {surface_id!r}"
                                )
            if final and not generated_operations:
                raise _ExpressOutputError(
                    "Express response did not contain generated UI operations"
                )
            if state.surface_ids != [surface_id]:
                if not state.surface_ids and not final:
                    return
                raise _ExpressOutputError("Express must produce exactly one UI surface")
            surface = state.get_surface(surface_id)
            data = copy.deepcopy(surface.data_model.get("/"))
            if data is None:
                data = {}
            if not isinstance(data, dict):
                raise _ExpressOutputError(
                    "The Express surface data model root must be an object"
                )
            if final:
                components = copy.deepcopy(
                    [
                        component.component_tree
                        for component in surface.components_model.values
                    ]
                )
            else:
                components = prune_partial_components(
                    surface,
                    bindings_ready=partial(bindings_ready, data=data),
                    prior_components=prior_components,
                )
                if not components:
                    return

            create_body = {"surfaceId": surface_id, "catalogId": catalog_id}
            if surface.send_data_model:
                create_body["sendDataModel"] = True
            if surface.theme:
                create_body["theme"] = surface.theme
            if surface.metadata is not None:
                create_body["metadata"] = surface.metadata
            full_ops = [
                {"version": version, "createSurface": create_body},
                {
                    "version": version,
                    "updateComponents": {
                        "surfaceId": surface_id,
                        "components": components,
                    },
                },
                {
                    "version": version,
                    "updateDataModel": {
                        "surfaceId": surface_id,
                        "path": "/",
                        "value": data,
                    },
                },
            ]
            try:
                validate_payload(processor.active_catalogs, full_ops)
            except A2uiError as error:
                if final:
                    raise
                logger.debug(
                    "Skipping invalid Express partial snapshot: %s",
                    ", ".join(detail.code for detail in error.details)
                    or error.code
                    or type(error).__name__,
                )
                return
            if final:
                # Only the full graph can reach the recovery loop as a result.
                last_generated = {
                    "surfaceId": surface_id,
                    "components": components,
                    "data": data,
                    "_operations": full_ops[1:] if prep["is_update"] else full_ops,
                }
            if not validate_components(
                components=components, data=data, catalog=validation_catalog
            )["valid"]:
                return
            # Each activity owns an independent renderer state. Its snapshot
            # must include creation even when the final protocol result is an
            # update to a surface established by an earlier tool call.
            content = {A2UI_OPERATIONS_KEY: full_ops}
            if content != last_content:
                await self._emit_express_activity(activity_key, content)
                last_content = content

        prompt += (
            f"\n\nGenerate exactly one surface with id {surface_id!r}. "
            "Do not delete surfaces or call standalone renderer functions."
        )
        if prep["is_update"]:
            prompt += (
                "\nBegin the Express block with "
                f"surface({json.dumps(surface_id)}, update=true)."
            )
        request = self._build_llm_request(prompt, conversation)
        saw_partial = False
        try:
            # aclosing: a cancelled run (Stop, disconnect) must close the model
            # stream on this task, not later via the loop's async-gen finalizer.
            async with aclosing(
                self._model.generate_content_async(request, stream=True)
            ) as responses:
                async for response in responses:
                    text = "".join(
                        part.text
                        for part in (
                            getattr(getattr(response, "content", None), "parts", None)
                            or []
                        )
                        if getattr(part, "text", None)
                        and not getattr(part, "thought", False)
                    )
                    if not text:
                        continue
                    if getattr(response, "partial", False):
                        saw_partial = True
                    elif saw_partial:
                        # ADK's terminal response repeats the entire accumulated
                        # turn after its partial chunks. Never feed that text twice.
                        continue
                    try:
                        await publish(stream.feed(text))
                    except A2uiError as error:
                        await publish(getattr(error, "partial_results", []))
                        raise
            await publish(stream.close(), final=True)
            if last_generated is None:
                raise _ExpressOutputError(
                    "Express response did not contain a complete UI surface"
                )
            return last_generated
        except (A2uiError, _ExpressOutputError) as error:
            help_message = getattr(error, "help_message", None)
            line = getattr(error, "line", None)
            raise A2UIGenerationError(
                [
                    {
                        "code": "express_compilation_error",
                        "path": f"express line {line}" if line else "express",
                        "message": str(error)
                        + (f"\n{help_message}" if help_message else ""),
                    }
                ]
            ) from error

    @staticmethod
    def _as_tool_return(envelope: str) -> Any:
        """Return the toolkit envelope in the shape the A2UI middleware can read.

        The toolkit hands back a JSON *string* (an ``a2ui_operations`` envelope on
        success, or an ``a2ui_recovery_exhausted`` / ``error`` envelope otherwise).
        ADK wraps a non-dict tool return as ``{"result": <string>}``, which buries
        those top-level keys so the middleware's ``tryParseA2UIOperations`` /
        ``tryParseRecoveryFailure`` never see them — silently dropping the
        hard-failure UI on exhaustion. Returning the parsed dict makes ADK
        serialize the bare envelope JSON, matching how LangGraph delivers the
        tool result. Valid surfaces still paint via the streamed render_a2ui
        events; the middleware dedups the outer result against the inner surface
        by tool-call id, so this does not double-paint.
        """
        try:
            parsed = json.loads(envelope)
        except (ValueError, TypeError):
            return envelope
        return parsed if isinstance(parsed, dict) else envelope

    async def _stream_one_attempt(
        self, prompt: str, attempt: int, tool_call_id: str, conversation: list
    ) -> Optional[dict]:
        """Invoke the subagent once, streaming its ``render_a2ui`` call onto the
        run queue as nested ``TOOL_CALL_*`` events; return the generated args."""
        await self.event_queue.put(
            ToolCallStartEvent(
                type=EventType.TOOL_CALL_START,
                tool_call_id=tool_call_id,
                tool_call_name=_RENDER_A2UI_NAME,
            )
        )

        llm_request = self._build_llm_request(prompt, conversation)
        final_args: Optional[dict] = None
        async with aclosing(
            self._model.generate_content_async(llm_request, stream=True)
        ) as responses:
            async for response in responses:
                fc = self._extract_render_fc(response)
                if fc is not None and getattr(fc, "args", None):
                    final_args = self._coerce_freeform_args(dict(fc.args))

        # Atomic per-attempt paint: emit the complete args once. (Real per-delta
        # streaming for Gemini-3 partial_args is layered on separately.)
        if final_args is not None:
            await self.event_queue.put(
                ToolCallArgsEvent(
                    type=EventType.TOOL_CALL_ARGS,
                    tool_call_id=tool_call_id,
                    delta=json.dumps(final_args),
                )
            )

        await self.event_queue.put(
            ToolCallEndEvent(
                type=EventType.TOOL_CALL_END,
                tool_call_id=tool_call_id,
            )
        )
        return final_args

    def _build_llm_request(self, prompt: str, conversation: list) -> LlmRequest:
        """Build the forced-``render_a2ui`` request, mirroring the LangGraph
        adapter's ``[SystemMessage(prompt), *messages]``: the assembled subagent
        prompt rides as ``system_instruction`` and the real conversation turns are
        the request ``contents``.
        """
        if self._inference_format == "express":
            return LlmRequest(
                model=getattr(self._model, "model", None),
                contents=(
                    list(conversation)
                    if conversation
                    else [types.Content(role="user", parts=[types.Part(text=prompt)])]
                ),
                config=types.GenerateContentConfig(
                    system_instruction=prompt, response_modalities=["TEXT"]
                ),
            )
        # Free-form payload schema (vs the shared RENDER_A2UI_TOOL_DEF's typed
        # `components: array<object>`): Gemini's function-calling fills typed args
        # STRICTLY and emits empty `{}` for a property-less array-of-object. So we
        # declare components/data as STRING — the model writes the full A2UI JSON
        # free-form (guided by the system prompt), exactly the payload shape the
        # ADK reference (a2ui rizzcharts) uses. _coerce_freeform_args parses it back
        # into the structured dict the toolkit validates. The shared
        # RENDER_A2UI_TOOL_DEF stays typed for LangGraph/OpenAI, which fill loose
        # schemas from the prose; this string shape is ADK/Gemini-specific glue.
        declaration = types.FunctionDeclaration(
            name=_RENDER_A2UI_NAME,
            description=(
                "Render a dynamic A2UI surface using the supplied catalog. "
                "The root component must have id 'root'."
            ),
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "surfaceId": types.Schema(
                        type=types.Type.STRING,
                        description="Unique surface identifier.",
                    ),
                    "components": types.Schema(
                        type=types.Type.STRING,
                        description=(
                            "The A2UI component array as a JSON string, e.g. "
                            '\'[{"id":"root","component":"Text","text":"Hi"}]\'. '
                            "The root component must have id 'root'."
                        ),
                    ),
                    "data": types.Schema(
                        type=types.Type.STRING,
                        description=(
                            "Optional surface data model as a JSON string, e.g. "
                            "'{\"items\":[...]}'. Use '{}' when there is none."
                        ),
                    ),
                },
                required=["surfaceId", "components"],
            ),
        )
        config = types.GenerateContentConfig(
            system_instruction=prompt,
            tools=[types.Tool(function_declarations=[declaration])],
            tool_config=types.ToolConfig(
                function_calling_config=types.FunctionCallingConfig(
                    mode=types.FunctionCallingConfigMode.ANY,
                    allowed_function_names=[_RENDER_A2UI_NAME],
                )
            ),
        )
        # Fall back to carrying the prompt as the user turn only when there is no
        # conversation (defensive — a real run always has the triggering message).
        contents = (
            list(conversation)
            if conversation
            else [types.Content(role="user", parts=[types.Part(text=prompt)])]
        )
        return LlmRequest(
            model=getattr(self._model, "model", None),
            contents=contents,
            config=config,
        )

    @staticmethod
    def _coerce_freeform_args(args: dict) -> dict:
        """Heal + parse the free-form JSON-string ``components``/``data`` Gemini
        returns into the structured list/dict the toolkit validates and emits.

        Uses the Google SDK's ``read_json`` (curly quotes, trailing commas, raw
        line breaks) via ``heal_json_arg`` rather than a bare ``json.loads`` — Gemini's
        free-form JSON often needs that healing. A model may also return them
        already-structured (inline) — those are left untouched. On a hard parse
        failure the value is left as the original string, so the toolkit validator
        rejects it (non-list / non-dict) and the recovery loop retries rather than
        committing garbage."""
        for key, expect in (("components", "list"), ("data", "dict")):
            value = args.get(key)
            if isinstance(value, str):
                try:
                    args[key] = heal_json_arg(value, expect=expect)
                except ValueError:
                    pass
        return args

    @staticmethod
    def _extract_render_fc(response: Any) -> Any:
        """Return the ``render_a2ui`` FunctionCall part of an LlmResponse, if any."""
        content = getattr(response, "content", None)
        if content is None:
            return None
        for part in getattr(content, "parts", None) or []:
            fc = getattr(part, "function_call", None)
            if fc is not None and getattr(fc, "name", None) == _RENDER_A2UI_NAME:
                return fc
        return None

    @staticmethod
    def _session_events(tool_context: Any) -> list:
        """The ADK session's event list, accessed defensively across context shapes."""
        session = getattr(tool_context, "session", None)
        if session is None:
            ctx = getattr(tool_context, "_invocation_context", None)
            session = getattr(ctx, "session", None)
        return list(getattr(session, "events", None) or [])

    @staticmethod
    def _extract_envelope(content: str) -> Optional[dict]:
        """Pull an ``a2ui_operations`` envelope out of an ADK tool-result string,
        unwrapping the layers ADK adds.

        ``run_async`` now returns the envelope as a dict, which the translator
        ``json.dumps`` straight into the canonical ``{"a2ui_operations": ...}``
        string. Older sessions (or a string-returning tool) can still have the
        envelope nested under ``result`` (ADK wraps a string tool return as
        ``{"result": <string>}``) and/or double-encoded — so peel up to a few
        layers until an envelope dict surfaces, staying backward compatible."""
        payload: Any = content
        for _ in range(3):
            if isinstance(payload, str):
                try:
                    payload = json.loads(payload)
                except (ValueError, TypeError):
                    return None
            if isinstance(payload, dict):
                if A2UI_OPERATIONS_KEY in payload:
                    return payload
                inner = payload.get("result")
                if isinstance(inner, (str, dict)):
                    payload = inner
                    continue
            return None
        return None

    @classmethod
    def _normalize_a2ui_tool_results(cls, messages: list) -> list:
        """Rewrite A2UI tool-result messages so their content is the canonical
        envelope JSON string the toolkit's ``find_prior_surface`` expects (it does
        ``json.loads(content)`` and looks for ``a2ui_operations``). Non-A2UI tool
        results pass through unchanged."""
        out: list = []
        for msg in messages:
            role = getattr(msg, "role", None)
            content = getattr(msg, "content", None)
            if role == "tool" and isinstance(content, str):
                envelope = cls._extract_envelope(content)
                if envelope is not None:
                    # Native 1.0 can initialize state in createSurface. The
                    # published toolkit history walker only reads update ops;
                    # expand a private history view without changing the ADK
                    # event or the envelope sent to the renderer.
                    operations = envelope.get(A2UI_OPERATIONS_KEY)
                    if isinstance(operations, list):
                        expanded = []
                        for operation in operations:
                            expanded.append(operation)
                            if not isinstance(operation, dict):
                                continue
                            create = operation.get("createSurface")
                            if operation.get("version") != "1.0" or not isinstance(
                                create, dict
                            ):
                                continue
                            for source_key, action, value_key in (
                                ("components", "updateComponents", "components"),
                                ("dataModel", "updateDataModel", "value"),
                            ):
                                if source_key in create:
                                    body = {
                                        "surfaceId": create.get("surfaceId"),
                                        value_key: create[source_key],
                                    }
                                    if action == "updateDataModel":
                                        body["path"] = "/"
                                    expanded.append({"version": "1.0", action: body})
                        envelope[A2UI_OPERATIONS_KEY] = expanded
                    msg = ToolMessage(
                        id=getattr(msg, "id", None) or str(uuid.uuid4()),
                        role="tool",
                        content=json.dumps(envelope),
                        tool_call_id=getattr(msg, "tool_call_id", None) or "",
                    )
            out.append(msg)
        return out

    @staticmethod
    def _conversation_contents(events: list) -> list:
        """The conversational genai ``Content`` turns to forward to the subagent.

        Mirrors LangGraph's ``*messages``: user/model text turns in order, skipping
        partial chunks and the tool-call/function-response machinery (the in-flight
        generate_a2ui call and any tool results) so the subagent sees the request,
        not the plumbing."""
        contents: list = []
        for ev in events:
            if getattr(ev, "partial", False):
                continue
            content = getattr(ev, "content", None)
            parts = getattr(content, "parts", None)
            if not parts:
                continue
            has_text = any(getattr(p, "text", None) for p in parts)
            has_calls = (
                bool(ev.get_function_calls())
                if hasattr(ev, "get_function_calls")
                else False
            )
            has_responses = (
                bool(ev.get_function_responses())
                if hasattr(ev, "get_function_responses")
                else False
            )
            if has_text and not has_calls and not has_responses:
                contents.append(content)
        return contents

    def _state_view(self, tool_context: Any) -> tuple[dict, Optional[str]]:
        """Remap ADK session context into the ``state['ag-ui']`` shape the
        toolkit's ``build_context_prompt`` expects, and return the raw A2UI schema
        value alongside it.

        The ADK middleware stores AG-UI context (a flat ``{description, value}``
        list) under ``CONTEXT_STATE_KEY``. The A2UI schema entry (matched by its
        exact description) is routed to ``ag-ui.a2ui_schema`` so it renders as
        the "Available Components" section rather than generic context — mirrors
        the LangGraph adapter's remap. The raw schema value is also returned so
        ``run_async`` can try to build a Google SDK catalog from it (the hybrid
        path overrides ``a2ui_schema`` with the rendered schema block).
        """
        state = getattr(tool_context, "state", None)
        raw_context: Any = []
        if state is not None:
            try:
                raw_context = state.get(CONTEXT_STATE_KEY) or []
            except Exception:
                raw_context = []

        regular_context: list = []
        schema_value: Optional[str] = None
        for entry in raw_context:
            if isinstance(entry, dict):
                desc = entry.get("description", "")
                value = entry.get("value", "")
            else:
                desc = getattr(entry, "description", "")
                value = getattr(entry, "value", "")
            if desc == A2UI_SCHEMA_CONTEXT_DESCRIPTION:
                schema_value = value
            else:
                regular_context.append(entry)

        ag_ui: dict = {"context": regular_context}
        if schema_value is not None:
            ag_ui["a2ui_schema"] = schema_value
        return {"ag-ui": ag_ui}, schema_value


def get_a2ui_tool(params: A2UIToolParams) -> BaseTool:
    """Build an ADK tool that delegates A2UI surface generation to a subagent.

    Args:
        params: Shared ``A2UIToolParams`` (``model`` + behavior knobs). The
            toolkit owns the shape and fills defaults via
            ``resolve_a2ui_tool_params``; every framework adapter takes this
            exact params type, so a new knob reaches this adapter with no
            signature change. ``model`` is the ADK ``BaseLlm`` the subagent
            invokes for structured A2UI output.

    Returns:
        An ADK ``BaseTool`` ready to add to an ``LlmAgent``'s ``tools`` list.
    """
    cfg = resolve_a2ui_tool_params(params)
    cfg["unique_surface_ids"] = not params.get("default_surface_id")
    return A2UISubAgentTool(cfg)


def is_auto_injected_a2ui_tool(tool: Any) -> bool:
    """True if ``tool`` is a ``generate_a2ui`` this adapter auto-injected."""
    return getattr(tool, _A2UI_AUTOINJECT_ATTR, False) is True


# ---------------------------------------------------------------------------
# Auto-inject decision
# ---------------------------------------------------------------------------


def _resolve_catalog_from_context(input: RunAgentInput) -> Optional[dict]:
    """Pull the A2UI catalog the middleware stamped into ``RunAgentInput.context``.

    Matches the schema entry by its exact description (the same byte-identical
    contract ``_state_view`` uses) and parses its JSON value. Returns ``None``
    when absent/unparseable — auto-injection then proceeds with a ``None``
    catalog (the tool also resolves the catalog from live session state at
    run time, so this is parity glue with the Strands adapter rather than the
    sole catalog source).
    """
    for entry in input.context or []:
        # Entries are pydantic Context models on the validated path, but this is
        # exported API — tolerate dict-shaped entries too (mirrors the adapter's
        # own context normalization).
        if isinstance(entry, dict):
            description = entry.get("description")
            value = entry.get("value")
        else:
            description = getattr(entry, "description", None)
            value = getattr(entry, "value", None)
        if description != A2UI_SCHEMA_CONTEXT_DESCRIPTION:
            continue
        if not value:
            logger.warning(
                "A2UI schema context entry has an empty value; "
                "catalog-aware recovery disabled."
            )
            continue
        if isinstance(value, dict):
            return value
        try:
            parsed = json.loads(value)
        except (TypeError, ValueError) as err:
            logger.warning(
                "A2UI schema context entry present but unparseable; "
                "catalog-aware recovery disabled: %s",
                err,
            )
            continue
        if isinstance(parsed, dict):
            return parsed
        logger.warning(
            "A2UI schema context entry is valid JSON but not an object; "
            "catalog-aware recovery disabled (got %s)",
            type(parsed).__name__,
        )
    return None


def plan_a2ui_injection(
    *,
    model: Any,
    input: RunAgentInput,
    existing_tool_names: list,
    config: Optional[dict] = None,
    log: Optional[logging.Logger] = None,
) -> Optional[dict]:
    """Decide whether to auto-inject ``generate_a2ui`` for this run.

    Mirrors the Strands adapter's ``plan_a2ui_injection`` (and the LangGraph
    "no injectA2UITool, no injection" contract):

    1. Off unless the runtime forwarded ``injectA2UITool`` (``True``, or a
       string naming the injected RENDER tool to drop) OR a backend
       ``config["inject_a2ui_tool"]`` override.
    2. USER PREVAILS — a dev-wired ``generate_a2ui`` (already in
       ``existing_tool_names``) is never double-injected.
    3. No inferable model (e.g. a non-LlmAgent orchestrator root) -> warn + skip.
    4. Otherwise build the tool (threading the catalog + guidelines) and report
       the injected render proxy to drop from the frontend tools.

    ``model`` is the already-resolved framework model the sub-agent invokes (the
    ADKAgent passes the root ``LlmAgent.canonical_model``) — kept out of this
    pure decision so it stays framework-agnostic.

    Returns ``{"tool", "tool_name", "drop_tool_names", "catalog"}`` or ``None``.
    """
    log = log or logger
    config = config or {}

    # `forwarded_props` is Any on the wire; tolerate non-dict shapes.
    forwarded = input.forwarded_props if isinstance(input.forwarded_props, dict) else {}
    flag = forwarded.get("injectA2UITool")
    if flag is None:
        # Nullish fallback, mirroring the TS adapter's `??`: an explicit runtime
        # `injectA2UITool: false` disables injection even when the backend
        # config opts in.
        flag = config.get("inject_a2ui_tool")
    if not flag:
        return None

    tool_name = GENERATE_A2UI_TOOL_NAME
    # USER PREVAILS: explicit dev wiring wins — never double-inject.
    if tool_name in existing_tool_names:
        return None

    if model is None:
        log.warning(
            "A2UI tool injection requested but no model could be inferred from "
            "the agent (a non-LlmAgent orchestrator root has no model). Skipping "
            "auto-injection — wire get_a2ui_tool() onto an LlmAgent explicitly."
        )
        return None

    render_tool_name = flag if isinstance(flag, str) else RENDER_A2UI_TOOL_NAME
    # Nullish (not falsy) fallback, mirroring the TS adapter's `??`.
    catalog = config.get("catalog")
    if catalog is None:
        catalog = _resolve_catalog_from_context(input)

    tool = get_a2ui_tool(
        {
            "model": model,
            "tool_name": tool_name,
            "catalog": catalog,
            "default_catalog_id": config.get("default_catalog_id"),
            "guidelines": config.get("guidelines"),
            "recovery": config.get("recovery"),
            "inference_format": config.get("inference_format", "direct_json"),
        }
    )
    setattr(tool, _A2UI_AUTOINJECT_ATTR, True)

    return {
        "tool": tool,
        "tool_name": tool_name,
        "drop_tool_names": [render_tool_name],
        "catalog": catalog,
    }
