# src/event_translator.py

"""Event translator for converting ADK events to AG-UI protocol events."""

import base64
import dataclasses
from collections.abc import Callable, Iterable, Mapping
from typing import AsyncGenerator, Optional, Dict, Any, List
import uuid

from google.genai import types

from ag_ui.core import (
    BaseEvent, EventType,
    TextMessageStartEvent, TextMessageContentEvent, TextMessageEndEvent,
    ToolCallStartEvent, ToolCallArgsEvent, ToolCallEndEvent,
    ToolCallResultEvent, StateSnapshotEvent, StateDeltaEvent,
    CustomEvent, Message, UserMessage, AssistantMessage, ToolMessage, ReasoningMessage,
    ToolCall, FunctionCall,
    ImageInputContent, AudioInputContent, VideoInputContent,
    DocumentInputContent, InputContentDataSource, InputContentUrlSource, TextInputContent,
    ReasoningStartEvent, ReasoningEndEvent,
    ReasoningMessageStartEvent, ReasoningMessageContentEvent, ReasoningMessageEndEvent,
    ReasoningEncryptedValueEvent,
    Interrupt,
)
import json
import re
from google.adk.events import Event as ADKEvent

from .config import PredictStateMapping, normalize_predict_state
from .serialization import serialize_tool_args
from .session_manager import _is_processed_message_state_key
from .utils.converters import _escape_json_pointer_token

import logging
logger = logging.getLogger(__name__)

# ADK's built-in long-running tool that pauses a run for a tool confirmation
# (``tool_context.request_confirmation``).
REQUEST_CONFIRMATION_TOOL_NAME = "adk_request_confirmation"
# Synthetic tool the predictive-state flow emits to ask the user to review changes.
CONFIRM_CHANGES_TOOL_NAME = "confirm_changes"


ResponseScope = tuple[Optional[str], Optional[str], Optional[str]]


def _normalize_scope_field(value: Any) -> Optional[str]:
    return value if isinstance(value, str) and value else None


def _event_response_scope(adk_event: Any) -> ResponseScope:
    return (
        _normalize_scope_field(getattr(adk_event, "invocation_id", None)),
        _normalize_scope_field(getattr(adk_event, "author", None)),
        _normalize_scope_field(getattr(adk_event, "branch", None)),
    )


@dataclasses.dataclass
class _CompletedStreamingFC:
    """Metadata for a completed streamed function call awaiting confirmation."""

    name: str
    streamed_id: str
    provider_ids: set[str]
    args_snapshot: Optional[Dict[str, Any]] = None
    legacy_args_snapshot: Optional[Dict[str, Any]] = None
    response_scope: ResponseScope = (None, None, None)


def _json_values_equal(left: Any, right: Any) -> bool:
    """Compare JSON values while keeping booleans distinct from numbers."""
    if isinstance(left, bool) != isinstance(right, bool):
        return False
    if isinstance(left, dict) and isinstance(right, dict):
        if left.keys() != right.keys():
            return False
        return all(_json_values_equal(left[k], right[k]) for k in left)
    if isinstance(left, list) and isinstance(right, list):
        if len(left) != len(right):
            return False
        return all(_json_values_equal(a, b) for a, b in zip(left, right))
    return left == right


def _args_snapshots_compatible(streamed: Any, confirmed: Any) -> bool:
    """Return True when streamed arguments can describe the confirmed call."""
    if isinstance(streamed, bool) != isinstance(confirmed, bool):
        return False
    if isinstance(streamed, dict) and isinstance(confirmed, dict):
        for key, s_val in streamed.items():
            if key not in confirmed:
                if s_val not in ({}, [], None):
                    return False
                continue
            if not _args_snapshots_compatible(s_val, confirmed[key]):
                return False
        return True
    if isinstance(streamed, list) and isinstance(confirmed, list):
        if len(streamed) != len(confirmed):
            return False
        return all(
            _args_snapshots_compatible(s_item, c_item)
            for s_item, c_item in zip(streamed, confirmed)
        )
    return _json_values_equal(streamed, confirmed)


def _as_mapping(value: Any) -> Optional[Dict[str, Any]]:
    """Return ``value`` as a plain dict when it is mapping-like, else None."""
    if isinstance(value, Mapping):
        return dict(value)
    model_dump = getattr(value, "model_dump", None)
    if callable(model_dump):
        dumped = model_dump(exclude_none=True, by_alias=True)
        if isinstance(dumped, dict):
            return dumped
    return None


def confirmation_interrupt(function_call: Any) -> Interrupt:
    """Build the AG-UI interrupt for an ``adk_request_confirmation`` call.

    ADK's args are ``{"originalFunctionCall": {...}, "toolConfirmation": {"hint",
    "confirmed", "payload"?}}``; missing or malformed keys are tolerated.
    """
    args = _as_mapping(getattr(function_call, "args", None)) or {}
    original_call = _as_mapping(args.get("originalFunctionCall"))
    tool_confirmation = _as_mapping(args.get("toolConfirmation"))
    hint = tool_confirmation.get("hint") if tool_confirmation else None
    return Interrupt(
        id=function_call.id,
        reason="confirmation",
        tool_call_id=function_call.id,
        message=hint if isinstance(hint, str) and hint else None,
        metadata={
            "adk": {
                "originalFunctionCall": original_call,
                "toolConfirmation": tool_confirmation,
            }
        },
    )

# Backwards-compatible thought support detection
# The part.thought attribute may not exist in older versions of google-genai
_THOUGHT_SUPPORT_CHECKED = False
_HAS_THOUGHT_SUPPORT = False

def _check_thought_support() -> bool:
    """Check if the google-genai SDK supports the part.thought attribute.

    Returns:
        True if thought support is available, False otherwise.
    """
    global _THOUGHT_SUPPORT_CHECKED, _HAS_THOUGHT_SUPPORT
    if not _THOUGHT_SUPPORT_CHECKED:
        try:
            # Check if Part class has 'thought' in its model fields (Pydantic)
            # or as a regular attribute
            if hasattr(types.Part, 'model_fields'):
                _HAS_THOUGHT_SUPPORT = 'thought' in types.Part.model_fields
            else:
                # Fallback: check if thought is a known attribute
                _HAS_THOUGHT_SUPPORT = hasattr(types.Part, 'thought')

            if _HAS_THOUGHT_SUPPORT:
                logger.info("Thought support detected in google-genai SDK; thoughts will be emitted as REASONING events")
            else:
                logger.info("Thought support not available in google-genai SDK; thoughts will be treated as regular text")
        except Exception as e:
            logger.warning(f"Error checking thought support: {e}; assuming no support")
            _HAS_THOUGHT_SUPPORT = False
        _THOUGHT_SUPPORT_CHECKED = True
    return _HAS_THOUGHT_SUPPORT


def _media_content_for(mime: str, source: Any, display_name: Any):
    """Wrap a source in the AG-UI media content type matching its MIME prefix.

    image/* -> ImageInputContent, audio/* -> AudioInputContent,
    video/* -> VideoInputContent, everything else -> DocumentInputContent.
    ``metadata.filename`` is set only when the stored part carries a display_name.
    """
    kwargs: Dict[str, Any] = {"source": source}
    if isinstance(display_name, str) and display_name:
        kwargs["metadata"] = {"filename": display_name}
    if mime.startswith("image/"):
        return ImageInputContent(**kwargs)
    if mime.startswith("audio/"):
        return AudioInputContent(**kwargs)
    if mime.startswith("video/"):
        return VideoInputContent(**kwargs)
    return DocumentInputContent(**kwargs)


def _file_data_to_media_part(file_data):
    """Convert an ADK file_data part to an AG-UI media part with a URL source.

    Returns None when file_uri is missing.
    """
    uri = getattr(file_data, "file_uri", None)
    if not uri:
        return None
    mime = getattr(file_data, "mime_type", None) or ""
    source = InputContentUrlSource(value=uri, mimeType=mime or None)
    return _media_content_for(mime, source, getattr(file_data, "display_name", None))


def _inline_data_to_media_part(inline_data):
    """Convert an ADK inline_data blob to an AG-UI media part with a base64 data source.

    Returns None when the blob has no bytes or no MIME type, since a data
    source requires both.
    """
    data = getattr(inline_data, "data", None)
    mime = getattr(inline_data, "mime_type", None)
    if not isinstance(data, (bytes, bytearray)) or not isinstance(mime, str) or not mime:
        return None
    source = InputContentDataSource(value=base64.b64encode(data).decode("ascii"), mimeType=mime)
    return _media_content_for(mime, source, getattr(inline_data, "display_name", None))


def _user_media_parts(parts) -> List[Any]:
    """Rebuild AG-UI media parts from a user event's parts, keeping their order."""
    media: List[Any] = []
    for part in parts:
        inline_data = getattr(part, "inline_data", None)
        file_data = getattr(part, "file_data", None)
        if inline_data:
            media_part = _inline_data_to_media_part(inline_data)
        elif file_data:
            media_part = _file_data_to_media_part(file_data)
        else:
            continue
        if media_part is not None:
            media.append(media_part)
    return media


def _coerce_tool_response(value: Any, _visited: Optional[set[int]] = None) -> Any:
    """Recursively convert arbitrary tool responses into JSON-serializable structures."""

    if isinstance(value, (str, int, float, bool)) or value is None:
        return value

    if isinstance(value, (bytes, bytearray, memoryview)):
        try:
            return value.decode()  # type: ignore[union-attr]
        except Exception:
            return list(value)

    if _visited is None:
        _visited = set()

    obj_id = id(value)
    if obj_id in _visited:
        return str(value)

    _visited.add(obj_id)
    try:
        if dataclasses.is_dataclass(value) and not isinstance(value, type):
            return {
                field.name: _coerce_tool_response(getattr(value, field.name), _visited)
                for field in dataclasses.fields(value)
            }

        if hasattr(value, "_asdict") and callable(getattr(value, "_asdict")):
            try:
                return {
                    str(k): _coerce_tool_response(v, _visited)
                    for k, v in value._asdict().items()  # type: ignore[attr-defined]
                }
            except Exception:
                pass

        for method_name in ("model_dump", "to_dict"):
            method = getattr(value, method_name, None)
            if callable(method):
                try:
                    dumped = method()
                except TypeError:
                    try:
                        dumped = method(exclude_none=False)
                    except Exception:
                        continue
                except Exception:
                    continue

                return _coerce_tool_response(dumped, _visited)

        if isinstance(value, Mapping):
            return {
                str(k): _coerce_tool_response(v, _visited)
                for k, v in value.items()
            }

        if isinstance(value, (list, tuple, set, frozenset)):
            return [_coerce_tool_response(item, _visited) for item in value]

        if isinstance(value, Iterable):
            try:
                return [_coerce_tool_response(item, _visited) for item in list(value)]
            except TypeError:
                pass

        try:
            obj_vars = vars(value)
        except TypeError:
            obj_vars = None

        if obj_vars:
            coerced = {
                key: _coerce_tool_response(val, _visited)
                for key, val in obj_vars.items()
                if not key.startswith("_")
            }
            if coerced:
                return coerced

        return str(value)
    finally:
        _visited.discard(obj_id)

def _serialize_tool_response(response: Any) -> str:
    """Serialize a tool response into a JSON string."""

    try:
        coerced = _coerce_tool_response(response)
        return json.dumps(coerced, ensure_ascii=False)
    except Exception as exc:
        logger.warning("Failed to coerce tool response to JSON: %s", exc, exc_info=True)
        try:
            return json.dumps(str(response), ensure_ascii=False)
        except Exception:
            logger.warning("Failed to stringify tool response; returning empty string.")
            return json.dumps("", ensure_ascii=False)

class EventTranslator:
    """Translates Google ADK events to AG-UI protocol events.

    This class handles the conversion between the two event systems,
    managing streaming sequences and maintaining event consistency.
    """

    def __init__(
        self,
        predict_state: Optional[Iterable[PredictStateMapping]] = None,
        client_emitted_tool_call_ids: Optional[set] = None,
        client_tool_names: Optional[set] = None,
        is_resumable: bool = False,
        streaming_function_call_arguments: bool = False,
        output_schema_agent_names: Optional[set] = None,
    ):
        """Initialize the event translator.

        Args:
            predict_state: Optional configuration for predictive state updates.
                When provided, the translator will emit PredictState CustomEvents
                for matching tool calls, enabling the UI to show state changes
                in real-time as tool arguments are streamed.
            client_emitted_tool_call_ids: Optional shared set of tool call IDs that
                ClientProxyTool has already emitted TOOL_CALL events for. When provided,
                the translator will skip emitting duplicate events for these IDs.
            client_tool_names: Optional set of tool names that are handled by
                ClientProxyTool. When provided, the translator will skip emitting
                TOOL_CALL events for these tool names, since the proxy tool will
                emit its own events during execution. This prevents duplicate
                emissions when ADK assigns different IDs across LRO and confirmed events.
            output_schema_agent_names: Optional set of agent names whose text output
                should be suppressed from the chat UI. When an ADK event's author
                matches one of these names, text content is not emitted as
                TextMessageEvents. This prevents structured output from
                output_schema agents (e.g. classifiers in Workflow pipelines)
                from leaking into user-visible messages. (GitHub #1390)
        """
        # Agent names with output_schema — suppress their text from the chat UI (GitHub #1390)
        self._output_schema_agent_names: set[str] = output_schema_agent_names if output_schema_agent_names is not None else set()
        # Whether the agent uses ADK's native resumability (ResumabilityConfig).
        # When True, ClientProxyTool handles tool call emission and the translator
        # must skip client tool names to avoid duplicates.
        self._is_resumable = is_resumable
        # Shared set of tool call IDs already emitted by ClientProxyTool
        self._client_emitted_tool_call_ids = client_emitted_tool_call_ids if client_emitted_tool_call_ids is not None else set()
        # Set of tool names handled by ClientProxyTool — translator skips these entirely
        self._client_tool_names = client_tool_names if client_tool_names is not None else set()
        # Set of tool call IDs that this translator has already emitted events for.
        # Shared with ClientProxyTool so it can skip duplicate emissions.
        self.emitted_tool_call_ids: set[str] = set()
        # Track tool call IDs for consistency
        self._active_tool_calls: Dict[str, str] = {}  # Tool call ID -> Tool call ID (for consistency)
        # Track streaming message state
        self._streaming_message_id: Optional[str] = None  # Current streaming message ID
        self._is_streaming: bool = False  # Whether we're currently streaming a message
        self._current_stream_text: str = ""  # Accumulates text for the active stream
        self._last_streamed_text: Optional[str] = None  # Snapshot of most recently streamed text
        self._last_streamed_run_id: Optional[str] = None  # Run identifier for the last streamed text
        self.long_running_tool_ids: List[str] = []  # Track the long running tool IDs
        # Maps LRO function call name → list of IDs we emitted to the client.
        # Used to build a remap when the final (non-partial) event arrives
        # with a different ID for the same logical function call.
        # A list is used because the same tool can be called multiple times
        # in parallel (e.g. 5 concurrent create_item calls).
        self.lro_emitted_ids_by_name: Dict[str, List[str]] = {}
        # This ledger doubles as the high-water mark for replay suppression in
        # translate_lro_function_calls: ADK can replay the same logical LRO call
        # across several events (streaming chunk, aggregated partial, persisted
        # final) with a different ID each time (#1168); any same-name call whose
        # position within its event does not exceed len(ledger[name]) is a
        # replay and is suppressed. ClientProxyTool consults the same ledger to
        # suppress its own cross-path twin (see client_proxy_tool.py).

        # Track reasoning message streaming state (for thought parts)
        self._is_reasoning: bool = False  # Whether we're currently in a reasoning block
        self._is_streaming_reasoning: bool = False  # Whether we're streaming reasoning content
        self._current_reasoning_text: str = ""  # Accumulates reasoning text for the active stream
        self._current_reasoning_message_id: Optional[str] = None  # Current reasoning message ID

        # Predictive state configuration
        self._predict_state_mappings = normalize_predict_state(predict_state)
        self._predict_state_by_tool: Dict[str, List[PredictStateMapping]] = {}
        for mapping in self._predict_state_mappings:
            if mapping.tool not in self._predict_state_by_tool:
                self._predict_state_by_tool[mapping.tool] = []
            self._predict_state_by_tool[mapping.tool].append(mapping)
        self._emitted_predict_state_for_tools: set[str] = set()  # Track which tools have had PredictState emitted
        self._emitted_confirm_for_tools: set[str] = set()  # Track which tools have had confirm_changes emitted
        # Track tool call IDs we've already emitted a REASONING_ENCRYPTED_VALUE for,
        # so partial/non-partial replays of the same function call don't duplicate it.
        self._emitted_signature_tool_call_ids: set[str] = set()

        # Track tool call IDs that are associated with predictive state tools
        # We suppress TOOL_CALL_RESULT events for these since the frontend handles
        # state updates via the predictive state mechanism
        self._predictive_state_tool_call_ids: set[str] = set()

        # Deferred confirm_changes events - these must be emitted LAST, right before RUN_FINISHED
        # to ensure the frontend shows the confirmation dialog with buttons enabled
        self._deferred_confirm_events: List[BaseEvent] = []
        # Interrupts for the deferred confirm_changes calls; they become pending
        # only once the deferred events are actually released.
        self._deferred_confirm_interrupts: List[Interrupt] = []

        # Interrupts this run paused on, reported in RUN_FINISHED.outcome.
        self.pending_interrupts: List[Interrupt] = []

        # Streaming function call arguments state (Mode A)
        # When enabled, partial events carrying streaming FC chunks from Gemini 3+
        # are translated into incremental TOOL_CALL_START/ARGS/END events.
        self._streaming_fc_args_enabled = streaming_function_call_arguments
        # Stable tool_call_id generated for the active streaming FC.
        # Each partial chunk gets a different ID from ADK, so we generate one
        # on the first chunk and reuse it for all subsequent AG-UI events.
        self._active_streaming_fc_id: Optional[str] = None
        # Tool name for the active streaming FC (set on first chunk).
        self._active_streaming_fc_name: Optional[str] = None
        # Originating (invocation_id, author, branch) scope of the active stream.
        self._active_streaming_fc_scope: ResponseScope = (None, None, None)
        # Suspended in-progress streams keyed by response_scope when parallel branches interleave.
        self._suspended_streaming_fcs_by_scope: Dict[ResponseScope, Dict[str, Any]] = {}
        # JSON paths that have had their opening JSON emitted (for closing at end).
        self._streaming_fc_open_paths: List[str] = []
        # JSON paths that have already had their key prefix emitted.
        self._streaming_fc_started_paths: set[tuple[Any, ...]] = set()
        # Parsed JSONPath tuples whose string value currently has will_continue=True.
        self._streaming_fc_unfinished_paths: set[tuple[Any, ...]] = set()
        # Provider function_call IDs observed on partial chunks of the active stream.
        self._streaming_fc_provider_ids: set[str] = set()
        # Whether any partial_args were captured for the active streamed call.
        self._streaming_fc_has_args: bool = False
        self._streaming_fc_rejected_path: bool = False
        # Reconstructed nested argument object, ADK 1.x dotted legacy snapshot, and monotonic emitted JSON prefix.
        self._streaming_fc_args: Dict[str, Any] = {}
        self._streaming_fc_legacy_args: Dict[str, Any] = {}
        self._streaming_fc_emitted_json: str = ""
        # Deferred ambiguous split state when an ordinary non-streaming call arrives mid-stream.
        self._streaming_fc_pre_ordinary_snapshot: Optional[Dict[str, Any]] = None
        self._streaming_fc_post_ordinary: Optional[Dict[str, Any]] = None
        self._streaming_fc_intervening_ordinary_ids: set[str] = set()
        self._streaming_fc_intervening_ordinary_calls: List[
            tuple[Optional[str], Optional[Dict[str, Any]], Optional[str]]
        ] = []
        self._streaming_fc_deferred_close: bool = False
        self._pending_ordinary_splits_by_scope: Dict[ResponseScope, List[tuple[str, Any]]] = {}
        # Tool names that were fully streamed (for suppressing final aggregated event).
        self._completed_streaming_fc_names: set[str] = set()
        # Queue of completed streamed calls awaiting their originating response's
        # confirmation event.
        self._completed_streaming_fc_queue: List[_CompletedStreamingFC] = []
        # Last completed streaming FC name/id — used for one-shot suppression of
        # the next confirmed event with this name, then cleared.
        self._last_completed_streaming_fc_name: Optional[str] = None
        self._last_completed_streaming_fc_id: Optional[str] = None
        # Maps confirmed (non-partial) FC id → streaming FC id, so that
        # TOOL_CALL_RESULT and thought signatures use the same ID as TOOL_CALL_START.
        self._confirmed_to_streaming_id: Dict[str, str] = {}
        self._confirmed_obj_to_streaming_id: Dict[int, str] = {}
        # Tool names that opted into deferred TOOL_CALL_END via stream_tool_call=True.
        self._streaming_lro_tool_names: set[str] = {
            m.tool for m in self._predict_state_mappings if m.stream_tool_call
        }

    def get_and_clear_deferred_confirm_events(self) -> List[BaseEvent]:
        """Get and clear any deferred confirm_changes events.

        These events must be emitted right before RUN_FINISHED to ensure
        the frontend's confirmation dialog works correctly.

        Returns:
            List of deferred events (may be empty)
        """
        events = self._deferred_confirm_events
        self._deferred_confirm_events = []
        self.pending_interrupts.extend(self._deferred_confirm_interrupts)
        self._deferred_confirm_interrupts = []
        return events

    def has_deferred_confirm_events(self) -> bool:
        """Check if there are any deferred confirm_changes events.

        Returns:
            True if there are deferred events waiting to be emitted
        """
        return len(self._deferred_confirm_events) > 0

    async def translate(
        self, 
        adk_event: ADKEvent,
        thread_id: str,
        run_id: str
    ) -> AsyncGenerator[BaseEvent, None]:
        """Translate an ADK event to AG-UI protocol events.
        
        Args:
            adk_event: The ADK event to translate
            thread_id: The AG-UI thread ID
            run_id: The AG-UI run ID
            
        Yields:
            One or more AG-UI protocol events
        """
        try:
            # Check ADK streaming state using proper methods
            is_partial = getattr(adk_event, 'partial', False)
            turn_complete = getattr(adk_event, 'turn_complete', False)
            
            # Check if this is the final response (contains complete message - skip to avoid duplication)
            is_final_response = False
            if hasattr(adk_event, 'is_final_response') and callable(adk_event.is_final_response):
                is_final_response = adk_event.is_final_response()
            elif hasattr(adk_event, 'is_final_response'):
                is_final_response = adk_event.is_final_response
            
            # Determine action based on ADK streaming pattern
            should_send_end = turn_complete and not is_partial

            # Skip user events (already in the conversation)
            if hasattr(adk_event, 'author') and adk_event.author == "user":
                logger.debug("Skipping user event")
                return

            response_scope = _event_response_scope(adk_event)
            if response_scope[0] is not None and self._completed_streaming_fc_queue:
                self._completed_streaming_fc_queue = [
                    entry
                    for entry in self._completed_streaming_fc_queue
                    if entry.response_scope[0] in (None, response_scope[0])
                ]
                self._sync_last_completed_streaming_fc()

            # Handle text content
            # --- THIS IS THE RESTORED LINE ---
            if adk_event.content and hasattr(adk_event.content, 'parts') and adk_event.content.parts:
                async for event in self._translate_text_content(
                    adk_event, thread_id, run_id
                ):
                    yield event
            
            # Handle streaming function calls from partial events (Mode A)
            if self._streaming_fc_args_enabled and is_partial and hasattr(adk_event, 'get_function_calls'):
                function_calls = adk_event.get_function_calls()
                if function_calls:
                    self._activate_streaming_fc_scope(response_scope)
                    try:
                        lro_ids = set(getattr(adk_event, 'long_running_tool_ids', []) or [])
                    except Exception:
                        lro_ids = set()
                    for func_call in function_calls:
                        fc_id = getattr(func_call, 'id', None)
                        if fc_id in lro_ids or fc_id in self._client_emitted_tool_call_ids:
                            continue
                        async for event in self._translate_streaming_function_call(
                            func_call,
                            response_scope=response_scope,
                        ):
                            if (
                                response_scope in self._pending_ordinary_splits_by_scope
                                and event.type != EventType.TEXT_MESSAGE_END
                            ):
                                self._pending_ordinary_splits_by_scope[
                                    response_scope
                                ].append(("event", event))
                            else:
                                yield event

            # Handle complete (non-partial) function calls
            if hasattr(adk_event, 'get_function_calls') and not is_partial:
                function_calls = adk_event.get_function_calls()
                self._confirmed_obj_to_streaming_id.clear()
                # Non-Gemini adapters (OpenAI, Anthropic, LiteLLM) send no end
                # marker, intervened streams defer split resolution until the
                # aggregate arrives, and interrupted turns retire open streams.
                if (
                    (
                        self._active_streaming_fc_id is not None
                        and self._active_streaming_fc_scope == response_scope
                    )
                    or response_scope in self._suspended_streaming_fcs_by_scope
                    or response_scope in self._pending_ordinary_splits_by_scope
                ):
                    async for event in self._resolve_active_stream_on_non_partial(
                        function_calls,
                        turn_complete,
                        response_scope,
                    ):
                        yield event
                if function_calls:
                    # Filter out long-running tool calls; those are handled by translate_lro_function_calls
                    try:
                        lro_ids = set(getattr(adk_event, 'long_running_tool_ids', []) or [])
                    except Exception:
                        lro_ids = set()

                    # Also exclude tool calls already emitted via translate_lro_function_calls
                    # (self.long_running_tool_ids tracks IDs across events, while lro_ids
                    # is per-event and may be empty on the confirmed/non-partial replay)
                    # and tool calls already emitted by ClientProxyTool
                    all_lro_ids = lro_ids | set(self.long_running_tool_ids)

                    eligible_calls: List[Any] = []
                    for fc in function_calls:
                        fc_id = getattr(fc, 'id', None)
                        fc_name = getattr(fc, 'name', None)
                        if (
                            fc_id in all_lro_ids
                            or fc_id in self._client_emitted_tool_call_ids
                            or fc_name in self._client_tool_names
                        ):
                            continue
                        eligible_calls.append(fc)

                    matched_fc_to_q = self._match_confirmed_to_streamed_calls(
                        eligible_calls,
                        response_scope=response_scope,
                    )
                    non_lro_calls = []
                    for e_idx, fc in enumerate(eligible_calls):
                        q_idx = matched_fc_to_q.get(e_idx)
                        if q_idx is not None:
                            matched_entry = self._completed_streaming_fc_queue[q_idx]
                            fc_id = getattr(fc, 'id', None)
                            if isinstance(fc_id, str) and fc_id and matched_entry.streamed_id:
                                self._confirmed_to_streaming_id[fc_id] = matched_entry.streamed_id
                            if matched_entry.streamed_id:
                                self._confirmed_obj_to_streaming_id[id(fc)] = matched_entry.streamed_id
                            continue
                        non_lro_calls.append(fc)

                    # Bound streamed entries to their originating non-partial response
                    # so a missing confirmation cannot consume a later unrelated call.
                    self._expire_completed_streaming_fcs(response_scope)

                    if non_lro_calls:
                        logger.debug(f"ADK function calls detected (non-LRO, non-streamed): {len(non_lro_calls)} of {len(function_calls)} total")
                        # CRITICAL FIX: End any active text message stream before starting tool calls
                        # Per AG-UI protocol: TEXT_MESSAGE_END must be sent before TOOL_CALL_START
                        async for event in self.force_close_streaming_message():
                            yield event

                        # Yield only non-LRO function call events
                        async for event in self._translate_function_calls(non_lro_calls):
                            yield event

                    # Emit REASONING_ENCRYPTED_VALUE for thought signatures attached to
                    # function_call parts. Gemini attaches the signature to the tool call
                    # part (not the thought-text part), so the reasoning path above never
                    # sees it. Runs for both LRO and non-LRO calls present in this event.
                    async for event in self._translate_function_call_signatures(adk_event):
                        yield event
                    self._confirmed_obj_to_streaming_id.clear()
                elif self._completed_streaming_fc_queue:
                    has_func_responses = bool(
                        hasattr(adk_event, 'get_function_responses')
                        and adk_event.get_function_responses()
                    )
                    is_turn_complete = getattr(adk_event, 'turn_complete', None) is True
                    if is_turn_complete or not has_func_responses:
                        # The originating model response finished without confirming
                        # the streamed call(s); expire them before later turns.
                        self._expire_completed_streaming_fcs(response_scope)

            # Handle function responses and yield the tool response event
            # this is essential for scenerios when user has to render function response at frontend
            if hasattr(adk_event, 'get_function_responses'):
                function_responses = adk_event.get_function_responses()
                if function_responses:
                    # Function responses should be emmitted to frontend so it can render the response as well
                    async for event in self._translate_function_response(function_responses):
                        yield event
                    
            
            # Handle state changes
            if hasattr(adk_event, 'actions') and adk_event.actions:
                if hasattr(adk_event.actions, 'state_delta') and adk_event.actions.state_delta:
                    yield self._create_state_delta_event(
                        adk_event.actions.state_delta, thread_id, run_id
                    )

                if hasattr(adk_event.actions, 'state_snapshot'):
                    state_snapshot = adk_event.actions.state_snapshot
                    if state_snapshot is not None:
                        yield self._create_state_snapshot_event(state_snapshot)
                
            
            # Handle custom events or metadata
            if hasattr(adk_event, 'custom_data') and adk_event.custom_data:
                yield CustomEvent(
                    type=EventType.CUSTOM,
                    name="adk_metadata",
                    value=adk_event.custom_data
                )
                
        except Exception as e:
            logger.error(f"Error translating ADK event: {e}", exc_info=True)
            # Don't yield error events here - let the caller handle errors

    async def translate_text_only(
        self,
        adk_event: ADKEvent,
        thread_id: str,
        run_id: str
    ) -> AsyncGenerator[BaseEvent, None]:
        """Translate only text content from ADK event, ignoring function calls.

        Used when an event contains both text and LRO function calls,
        to ensure text is emitted before the LRO tool call events.
        (GitHub #906)

        Args:
            adk_event: The ADK event containing text content
            thread_id: The AG-UI thread ID
            run_id: The AG-UI run ID

        Yields:
            Text message events (START, CONTENT, END)
        """
        if adk_event.content and hasattr(adk_event.content, 'parts') and adk_event.content.parts:
            async for event in self._translate_text_content(
                adk_event, thread_id, run_id
            ):
                yield event

    async def _translate_text_content(
        self,
        adk_event: ADKEvent,
        thread_id: str,
        run_id: str
    ) -> AsyncGenerator[BaseEvent, None]:
        """Translate text content from ADK event to AG-UI text message events.
        
        Args:
            adk_event: The ADK event containing text content
            thread_id: The AG-UI thread ID
            run_id: The AG-UI run ID
            
        Yields:
            Text message events (START, CONTENT, END)
        """
        
        # Check for is_final_response *before* checking for text.
        # An empty final response is a valid stream-closing signal.
        is_final_response = False
        if hasattr(adk_event, 'is_final_response') and callable(adk_event.is_final_response):
            is_final_response = adk_event.is_final_response()
        elif hasattr(adk_event, 'is_final_response'):
            is_final_response = adk_event.is_final_response
        
        # Extract text from all parts, separating thought parts from regular text
        text_parts = []
        thought_parts = []
        thought_signatures: List[Optional[bytes]] = []
        has_thought_support = _check_thought_support()

        # The check for adk_event.content.parts happens in the main translate method
        for part in adk_event.content.parts:
            if not part.text:  # Note: part.text == "" is False
                continue

            # Check if this is a thought part (backwards-compatible)
            # Use `is True` to handle Mock objects in tests and ensure we only
            # treat parts as thoughts when thought is explicitly set to True
            is_thought = False
            if has_thought_support:
                thought_value = getattr(part, 'thought', None)
                is_thought = thought_value is True

            if is_thought:
                thought_parts.append(part.text)
                # Capture thought_signature if available (opaque bytes for encrypted reasoning)
                sig = getattr(part, 'thought_signature', None)
                thought_signatures.append(sig)
            else:
                text_parts.append(part.text)

        # Handle thought parts first (emit REASONING events).
        # When a reasoning stream was opened by partial=True chunks, ADK emits
        # a final aggregated event with partial=False re-containing the full
        # thought text — re-emitting it would duplicate the reasoning block.
        # Mirror the text dedup below (was_already_streaming and not is_partial):
        # only skip when an active reasoning stream is being aggregated.
        # Do NOT skip when no reasoning stream is open: StreamingMode.NONE
        # yields a single partial=False event that carries the only copy.
        was_already_reasoning = self._is_streaming_reasoning
        is_partial = getattr(adk_event, 'partial', False)
        if thought_parts and not (was_already_reasoning and not is_partial):
            async for event in self._translate_reasoning_content(thought_parts, thought_signatures):
                yield event

        # Suppress user-visible text from agents with output_schema configured.
        # Their text content is structured output intended for inter-agent data
        # transfer (e.g. a classifier returning "CHAT"), not for the chat UI.
        # Reasoning/thought parts above are still emitted. (GitHub #1390)
        author = getattr(adk_event, 'author', None)
        if author and author in self._output_schema_agent_names:
            logger.debug(
                "Suppressing text from output_schema agent %r", author
            )
            return

        # If no text AND it's not a final response, we can safely skip.
        # Otherwise, we must continue to process the final_response signal.
        if not text_parts and not is_final_response:
            # If we only had thought parts and this is not final, close any active reasoning
            # but don't return yet if we need to handle final response
            return

        combined_text = "".join(text_parts)

        # Handle is_final_response BEFORE the empty text early return.
        # An empty final response is a valid stream-closing signal that must close
        # any active stream, even if there's no new text content.
        if is_final_response:
            # This is the final, complete message event.

            # Close any active thinking stream first
            async for event in self._close_reasoning_stream():
                yield event

            # Case 1: A text stream is actively running. We must close it.
            if self._is_streaming and self._streaming_message_id:
                logger.info("⏭️ Final response event received. Closing active stream.")

                if self._current_stream_text:
                    # Save the complete streamed text for de-duplication
                    self._last_streamed_text = self._current_stream_text
                    self._last_streamed_run_id = run_id
                self._current_stream_text = ""

                end_event = TextMessageEndEvent(
                    type=EventType.TEXT_MESSAGE_END,
                    message_id=self._streaming_message_id
                )
                yield end_event

                self._streaming_message_id = None
                self._is_streaming = False
                logger.info("🏁 Streaming completed via final response")
                return # We are done.

            # Case 2: No stream is active.
            # Check for duplicates from a *previous* stream in this *same run*.
            # We use two checks:
            # 1. Exact match - handles normal delta streaming where accumulated
            #    text equals the final consolidated message
            # 2. Suffix match - handles LLMs that send accumulated text in each
            #    chunk (not deltas), where _last_streamed_text will be concatenated
            #    chunks ending with the final text (GitHub #400)
            is_duplicate = False
            if self._last_streamed_run_id == run_id and self._last_streamed_text is not None:
                if combined_text == self._last_streamed_text:
                    is_duplicate = True
                elif self._last_streamed_text.endswith(combined_text):
                    is_duplicate = True

            if is_duplicate:
                logger.info(
                    "⏭️ Skipping final response event (duplicate content detected from finished stream)"
                )
                # Clean up state as this is still the terminal signal for text.
                self._current_stream_text = ""
                self._last_streamed_text = None
                self._last_streamed_run_id = None
                return

            if not combined_text:
                logger.info("⏭️ Final response contained no text; nothing to emit")
                self._current_stream_text = ""
                self._last_streamed_text = None
                self._last_streamed_run_id = None
                return

            # Fall through to the normal emission path to send the consolidated
            # START/CONTENT/END trio for non-streaming final responses.

        # Early return for empty text (non-final responses only).
        # Final responses with empty text are handled above to close active streams.
        if not combined_text:
            return

        # Use proper ADK streaming detection (handle None values)
        is_partial = getattr(adk_event, 'partial', False)
        turn_complete = getattr(adk_event, 'turn_complete', False)

        # Handle None values: if a turn is complete or a final chunk arrives, end streaming
        has_finish_reason = bool(getattr(adk_event, 'finish_reason', None))
        should_send_end = (
            (turn_complete and not is_partial)
            or (is_final_response and not is_partial)
            or (has_finish_reason and self._is_streaming)
        )

        # Track if we were already streaming before this event (for consolidated message detection)
        was_already_streaming = self._is_streaming

        # Handle streaming logic (if not is_final_response)
        if not self._is_streaming:
            # Close any active thinking stream before starting regular text
            # (transition from thinking to response)
            async for event in self._close_reasoning_stream():
                yield event

            # Start of new message - emit START event
            self._streaming_message_id = str(uuid.uuid4())
            self._is_streaming = True
            self._current_stream_text = ""

            start_event = TextMessageStartEvent(
                type=EventType.TEXT_MESSAGE_START,
                message_id=self._streaming_message_id,
                role="assistant"
            )
            yield start_event

        # Emit content with consolidated message detection (GitHub #742)
        # When streaming, ADK sends incremental deltas with partial=True, then a final
        # consolidated message with partial=False containing all the text. If we were
        # already streaming and receive a consolidated message (partial=False), we skip
        # it to avoid duplicating already-streamed content.
        # Note: We check was_already_streaming (not _is_streaming) to allow the first
        # event of a non-streaming response (partial=False) to emit content normally.
        if combined_text:
            # Skip consolidated messages during active streaming
            if was_already_streaming and not is_partial:
                logger.info(
                    "⏭️ Skipping consolidated text (partial=False during active stream)"
                )
            else:
                self._current_stream_text += combined_text
                content_event = TextMessageContentEvent(
                    type=EventType.TEXT_MESSAGE_CONTENT,
                    message_id=self._streaming_message_id,
                    delta=combined_text
                )
                yield content_event
        
        # If turn is complete and not partial, emit END event
        if should_send_end:
            end_event = TextMessageEndEvent(
                type=EventType.TEXT_MESSAGE_END,
                message_id=self._streaming_message_id
            )
            yield end_event

            # Reset streaming state
            if self._current_stream_text:
                self._last_streamed_text = self._current_stream_text
                self._last_streamed_run_id = run_id
            self._current_stream_text = ""
            self._streaming_message_id = None
            self._is_streaming = False
            logger.info("🏁 Streaming completed, state reset")

    async def _translate_reasoning_content(
        self,
        thought_parts: List[str],
        thought_signatures: Optional[List[Optional[bytes]]] = None,
    ) -> AsyncGenerator[BaseEvent, None]:
        """Translate thought parts to AG-UI REASONING events.

        This method emits REASONING_START, REASONING_MESSAGE_START/CONTENT/END,
        and tracks reasoning state for proper stream management. When thought_signatures
        are present, emits REASONING_ENCRYPTED_VALUE events for each signature.

        Args:
            thought_parts: List of thought text strings to emit
            thought_signatures: Optional list of opaque signatures (bytes) for each
                thought part, used for encrypted reasoning (e.g., Gemini thought signatures).

        Yields:
            Reasoning events (REASONING_START, REASONING_MESSAGE_START/CONTENT/END,
            REASONING_ENCRYPTED_VALUE)
        """
        if not thought_parts:
            return

        combined_thought = "".join(thought_parts)
        if not combined_thought:
            return

        # Start reasoning block if not already in one
        if not self._is_reasoning:
            self._is_reasoning = True
            self._current_reasoning_message_id = str(uuid.uuid4())
            yield ReasoningStartEvent(
                type=EventType.REASONING_START,
                message_id=self._current_reasoning_message_id,
            )
            logger.debug("🧠 Started reasoning block")

        # Start reasoning message if not already streaming
        if not self._is_streaming_reasoning:
            self._is_streaming_reasoning = True
            self._current_reasoning_text = ""
            if not self._current_reasoning_message_id:
                self._current_reasoning_message_id = str(uuid.uuid4())
            yield ReasoningMessageStartEvent(
                type=EventType.REASONING_MESSAGE_START,
                message_id=self._current_reasoning_message_id,
                role="reasoning",
            )
            logger.debug("🧠 Started reasoning message")

        # Emit reasoning content
        self._current_reasoning_text += combined_thought
        yield ReasoningMessageContentEvent(
            type=EventType.REASONING_MESSAGE_CONTENT,
            message_id=self._current_reasoning_message_id,
            delta=combined_thought,
        )
        logger.debug(f"🧠 Emitted reasoning content: {len(combined_thought)} chars")

        # Emit encrypted value events for thought signatures
        if thought_signatures and self._current_reasoning_message_id:
            import base64
            for sig in thought_signatures:
                if sig is not None:
                    encrypted_value = base64.b64encode(sig).decode("ascii") if isinstance(sig, (bytes, bytearray)) else str(sig)
                    yield ReasoningEncryptedValueEvent(
                        type=EventType.REASONING_ENCRYPTED_VALUE,
                        subtype="message",
                        entity_id=self._current_reasoning_message_id,
                        encrypted_value=encrypted_value,
                    )
                    logger.debug("🧠 Emitted reasoning encrypted value (thought signature)")

    async def _close_reasoning_stream(self) -> AsyncGenerator[BaseEvent, None]:
        """Close any active reasoning stream.

        This should be called when transitioning from reasoning to regular output,
        or when the response is finalized.

        Yields:
            REASONING_MESSAGE_END and REASONING_END events if needed
        """
        if self._is_streaming_reasoning:
            yield ReasoningMessageEndEvent(
                type=EventType.REASONING_MESSAGE_END,
                message_id=self._current_reasoning_message_id or "",
            )
            self._is_streaming_reasoning = False
            self._current_reasoning_text = ""
            logger.debug("🧠 Closed reasoning message")

        if self._is_reasoning:
            yield ReasoningEndEvent(
                type=EventType.REASONING_END,
                message_id=self._current_reasoning_message_id or "",
            )
            self._is_reasoning = False
            self._current_reasoning_message_id = None
            logger.debug("🧠 Closed reasoning block")

    async def translate_lro_function_calls(self,adk_event: ADKEvent)-> AsyncGenerator[BaseEvent, None]:
        """Translate long running function calls from ADK event to AG-UI tool call events.

        Args:
            adk_event: The ADK event containing function calls

        Yields:
            Tool call events (START, ARGS, END)
        """

        if adk_event.content and adk_event.content.parts:
            lro_ids = set(adk_event.long_running_tool_ids or [])
            # Incomplete previews cannot enter the replay ledger. Defer the
            # whole event to preserve positional pairing for parallel same-name
            # calls when an earlier call is incomplete but a later one is ready.
            for part in adk_event.content.parts:
                fc = part.function_call
                if fc and getattr(fc, 'id', None) in lro_ids and (
                    getattr(fc, 'will_continue', None) is True
                    or (getattr(adk_event, 'partial', False) is True
                        and getattr(fc, 'args', None) is None)
                ):
                    return
            # High-water-mark dedupe across REPLAYED events. Under SSE streaming
            # ADK can deliver the same logical LRO call several times — a
            # streaming chunk (partial=True), an aggregated partial, and the
            # persisted final (partial=False) — and assigns a *different* ID to
            # each replay (#1168), so the ID-based guard below cannot recognize
            # them as the same call and a duplicate TOOL_CALL trio renders the
            # HITL card twice in the dojo. Instead, count same-name LRO calls
            # positionally WITHIN this event: the Nth same-name call in an event
            # is a replay if we already emitted >= N calls for that name in this
            # run (the FIFO pairing _extract_lro_id_remap also uses). Genuinely
            # parallel same-name calls arrive as multiple parts of ONE event, so
            # they exceed the high-water mark and still emit individually. A
            # second model turn calling the same tool again cannot occur within
            # this runner stream — LRO pauses the invocation — so a same-name
            # reappearance in a LATER event is always a replay.
            # Calls already emitted under the SAME id still occupy their
            # position: Gemini SSE streams each parallel call in its own
            # partial chunk, then repeats all of them in the final under the
            # same ids, and skipping them uncounted would make the next new
            # call look like a replay of the first (#2856).
            seen_in_event: Dict[str, int] = {}
            for i, part in enumerate(adk_event.content.parts):
                if part.function_call:
                    fc = part.function_call
                    if getattr(fc, 'id', None) in lro_ids:
                        position = seen_in_event.get(fc.name, 0) + 1
                        seen_in_event[fc.name] = position
                        already_emitted = len(self.lro_emitted_ids_by_name.get(fc.name, []))
                        if fc.id not in self.emitted_tool_call_ids \
                          and position <= already_emitted:
                            # Replay of the position-th call — already emitted
                            # (under a different ID); suppress the duplicate.
                            continue
                    # Emit whenever the FC is LRO and hasn't already been emitted
                    # — by ClientProxyTool (1.18+ when ADK invokes the proxy) or
                    # by a previous call to this method (SSE streams an LRO event
                    # twice: once partial=True, once partial=False). The proxy's
                    # own dedupe guard (client_proxy_tool.py
                    # _translator_emitted_tool_call_ids) keeps emission idempotent
                    # in the opposite direction. On ADK <1.18 the resumable
                    # first-turn flow returns before invoking the proxy
                    # (base_llm_flow.py pause-early-return), so the translator is
                    # the only emitter. See issue #1536.
                    if fc.id in lro_ids \
                      and fc.id not in self._client_emitted_tool_call_ids \
                      and fc.id not in self.emitted_tool_call_ids:
                        self.long_running_tool_ids.append(fc.id)
                        if fc.name == REQUEST_CONFIRMATION_TOOL_NAME:
                            self.pending_interrupts.append(confirmation_interrupt(fc))
                        if fc.name not in self.lro_emitted_ids_by_name:
                            self.lro_emitted_ids_by_name[fc.name] = []
                        self.lro_emitted_ids_by_name[fc.name].append(fc.id)
                        yield ToolCallStartEvent(
                            type=EventType.TOOL_CALL_START,
                            tool_call_id=fc.id,
                            tool_call_name=fc.name,
                            parent_message_id=None
                        )
                        if hasattr(fc, 'args') and fc.args:
                            args_str = serialize_tool_args(fc.args)
                            yield ToolCallArgsEvent(
                                type=EventType.TOOL_CALL_ARGS,
                                tool_call_id=fc.id,
                                delta=args_str
                            )

                        # Emit TOOL_CALL_END
                        yield ToolCallEndEvent(
                            type=EventType.TOOL_CALL_END,
                            tool_call_id=fc.id
                        )

                        # Record so ClientProxyTool can skip duplicate emission
                        self.emitted_tool_call_ids.add(fc.id)

                        # Clean up tracking
                        self._active_tool_calls.pop(fc.id, None)
    
    async def _translate_function_call_signatures(
        self,
        adk_event: ADKEvent,
    ) -> AsyncGenerator[BaseEvent, None]:
        """Emit REASONING_ENCRYPTED_VALUE for thought signatures on function_call parts.

        Gemini attaches ``thought_signature`` (the encrypted chain-of-thought that
        led to a tool call) to the ``function_call`` part rather than to the
        thought-text part. The thought-text path in ``_translate_reasoning_content``
        therefore never sees it, and the encrypted reasoning would be dropped.

        This emits a ``ReasoningEncryptedValueEvent`` with ``subtype="tool-call"``
        keyed by the tool call id, mirroring the ``subtype="message"`` emission for
        thought-text signatures. Deduplicated per tool call id so partial/non-partial
        replays of the same function call don't emit it twice.

        Args:
            adk_event: The ADK event whose parts may carry function-call signatures.

        Yields:
            ReasoningEncryptedValueEvent for each function_call part with a signature.
        """
        import base64

        content = getattr(adk_event, "content", None)
        parts = getattr(content, "parts", None) if content is not None else None
        if not parts:
            return

        for part in parts:
            func_call = getattr(part, "function_call", None)
            sig = getattr(part, "thought_signature", None)
            # thought_signature is always opaque bytes when present; anything else
            # (e.g. None, or an unset attribute) means there is no signature.
            if func_call is None or not isinstance(sig, (bytes, bytearray)):
                continue

            raw_tool_call_id = getattr(func_call, "id", None)
            mapped_from_obj = self._confirmed_obj_to_streaming_id.get(id(func_call))
            if isinstance(raw_tool_call_id, str) and raw_tool_call_id:
                tool_call_id = self._confirmed_to_streaming_id.get(
                    raw_tool_call_id, raw_tool_call_id
                )
            elif mapped_from_obj:
                tool_call_id = mapped_from_obj
            else:
                continue

            if tool_call_id in self._emitted_signature_tool_call_ids:
                continue
            self._emitted_signature_tool_call_ids.add(tool_call_id)

            encrypted_value = base64.b64encode(sig).decode("ascii")
            yield ReasoningEncryptedValueEvent(
                type=EventType.REASONING_ENCRYPTED_VALUE,
                subtype="tool-call",
                entity_id=tool_call_id,
                encrypted_value=encrypted_value,
            )
            logger.debug(
                "🧠 Emitted reasoning encrypted value (tool-call signature) for %s",
                tool_call_id,
            )

    def _sync_last_completed_streaming_fc(self) -> None:
        if self._completed_streaming_fc_queue:
            last = self._completed_streaming_fc_queue[-1]
            self._last_completed_streaming_fc_name = last.name
            self._last_completed_streaming_fc_id = last.streamed_id
        else:
            self._last_completed_streaming_fc_name = None
            self._last_completed_streaming_fc_id = None

    def _expire_completed_streaming_fcs(self, response_scope: ResponseScope) -> None:
        self._completed_streaming_fc_queue = [
            entry
            for entry in self._completed_streaming_fc_queue
            if entry.response_scope != response_scope
        ]
        self._sync_last_completed_streaming_fc()

    def _reset_active_streaming_fc_fields(self) -> None:
        self._active_streaming_fc_id = None
        self._active_streaming_fc_name = None
        self._streaming_fc_open_paths = []
        self._streaming_fc_started_paths = set()
        self._streaming_fc_unfinished_paths = set()
        self._streaming_fc_provider_ids = set()
        self._streaming_fc_has_args = False
        self._streaming_fc_rejected_path = False
        self._streaming_fc_args = {}
        self._streaming_fc_legacy_args = {}
        self._streaming_fc_emitted_json = ""
        self._streaming_fc_pre_ordinary_snapshot = None
        self._streaming_fc_post_ordinary = None
        self._streaming_fc_intervening_ordinary_ids = set()
        self._streaming_fc_intervening_ordinary_calls = []
        self._streaming_fc_deferred_close = False

    def _activate_streaming_fc_scope(self, response_scope: ResponseScope) -> None:
        if self._active_streaming_fc_scope == response_scope:
            return
        if self._active_streaming_fc_id is not None:
            self._suspended_streaming_fcs_by_scope[self._active_streaming_fc_scope] = {
                "id": self._active_streaming_fc_id,
                "name": self._active_streaming_fc_name,
                "open_paths": self._streaming_fc_open_paths,
                "started_paths": self._streaming_fc_started_paths,
                "unfinished_paths": self._streaming_fc_unfinished_paths,
                "provider_ids": self._streaming_fc_provider_ids,
                "has_args": self._streaming_fc_has_args,
                "rejected_path": self._streaming_fc_rejected_path,
                "args": self._streaming_fc_args,
                "legacy_args": self._streaming_fc_legacy_args,
                "emitted_json": self._streaming_fc_emitted_json,
                "pre_ordinary_snapshot": self._streaming_fc_pre_ordinary_snapshot,
                "post_ordinary": self._streaming_fc_post_ordinary,
                "intervening_ordinary_ids": self._streaming_fc_intervening_ordinary_ids,
                "intervening_ordinary_calls": self._streaming_fc_intervening_ordinary_calls,
                "deferred_close": self._streaming_fc_deferred_close,
            }
        saved = self._suspended_streaming_fcs_by_scope.pop(response_scope, None)
        self._active_streaming_fc_scope = response_scope
        if saved is not None:
            self._active_streaming_fc_id = saved["id"]
            self._active_streaming_fc_name = saved["name"]
            self._streaming_fc_open_paths = saved["open_paths"]
            self._streaming_fc_started_paths = saved["started_paths"]
            self._streaming_fc_unfinished_paths = saved["unfinished_paths"]
            self._streaming_fc_provider_ids = saved["provider_ids"]
            self._streaming_fc_has_args = saved["has_args"]
            self._streaming_fc_rejected_path = saved.get("rejected_path", False)
            self._streaming_fc_args = saved["args"]
            self._streaming_fc_legacy_args = saved["legacy_args"]
            self._streaming_fc_emitted_json = saved["emitted_json"]
            self._streaming_fc_pre_ordinary_snapshot = saved["pre_ordinary_snapshot"]
            self._streaming_fc_post_ordinary = saved["post_ordinary"]
            self._streaming_fc_intervening_ordinary_ids = saved["intervening_ordinary_ids"]
            self._streaming_fc_intervening_ordinary_calls = saved["intervening_ordinary_calls"]
            self._streaming_fc_deferred_close = saved["deferred_close"]
        else:
            self._reset_active_streaming_fc_fields()

    def _pop_active_ordinary_split_record(self) -> Dict[str, Any]:
        record: Dict[str, Any] = {
            "id": self._active_streaming_fc_id,
            "name": self._active_streaming_fc_name,
            "scope": self._active_streaming_fc_scope,
            "started_paths": set(self._streaming_fc_started_paths),
            "emitted_json": self._streaming_fc_emitted_json,
            "pre": self._streaming_fc_pre_ordinary_snapshot,
            "post": self._streaming_fc_post_ordinary,
            "merged": {
                "args": self._streaming_fc_args,
                "legacy_args": self._streaming_fc_legacy_args,
                "provider_ids": set(self._streaming_fc_provider_ids),
                "has_args": self._streaming_fc_has_args,
                "rejected_path": self._streaming_fc_rejected_path,
            },
            "ord_ids": set(self._streaming_fc_intervening_ordinary_ids),
            "ord_calls": list(self._streaming_fc_intervening_ordinary_calls),
        }
        self._reset_active_streaming_fc_fields()
        return record

    def _load_split_side_into_active(
        self,
        split_rec: Dict[str, Any],
        side: Dict[str, Any],
        *,
        keep_name: bool = True,
    ) -> None:
        self._reset_active_streaming_fc_fields()
        self._active_streaming_fc_id = split_rec["id"]
        self._active_streaming_fc_name = split_rec["name"] if keep_name else None
        self._active_streaming_fc_scope = split_rec["scope"]
        self._streaming_fc_started_paths = set(split_rec["started_paths"])
        self._streaming_fc_provider_ids = set(side["provider_ids"])
        self._streaming_fc_has_args = bool(side["has_args"])
        self._streaming_fc_rejected_path = bool(side.get("rejected_path", False))
        self._streaming_fc_args = side["args"]
        self._streaming_fc_legacy_args = side["legacy_args"]
        self._streaming_fc_emitted_json = split_rec["emitted_json"]

    async def _emit_completed_post_ordinary_stream(
        self,
        post: Dict[str, Any],
        response_scope: ResponseScope,
    ) -> AsyncGenerator[BaseEvent, None]:
        post_name = post.get("name")
        if not post_name or post_name in self._client_tool_names:
            return
        async for event in self.force_close_streaming_message():
            yield event
        post_id = str(uuid.uuid4())
        self._reset_active_streaming_fc_fields()
        self._active_streaming_fc_id = post_id
        self._active_streaming_fc_name = post_name
        self._active_streaming_fc_scope = response_scope
        self._streaming_fc_started_paths = set(post["started_paths"])
        self._streaming_fc_provider_ids = set(post["provider_ids"])
        self._streaming_fc_has_args = bool(post["has_args"])
        self._streaming_fc_rejected_path = bool(post.get("rejected_path", False))
        self._streaming_fc_args = post["args"]
        self._streaming_fc_legacy_args = post["legacy_args"]

        if post_name in self._predict_state_by_tool:
            self._predictive_state_tool_call_ids.add(post_id)
            if post_name not in self._emitted_predict_state_for_tools:
                mappings = self._predict_state_by_tool[post_name]
                yield CustomEvent(
                    type=EventType.CUSTOM,
                    name="PredictState",
                    value=[m.to_payload() for m in mappings],
                )
                self._emitted_predict_state_for_tools.add(post_name)

        yield ToolCallStartEvent(
            type=EventType.TOOL_CALL_START,
            tool_call_id=post_id,
            tool_call_name=post_name,
            parent_message_id=None,
        )
        self.emitted_tool_call_ids.add(post_id)
        async for event in self._translate_streaming_function_call(
            types.FunctionCall(),
            response_scope=response_scope,
        ):
            yield event

    async def _resolve_ordinary_split_record(
        self,
        split_rec: Dict[str, Any],
        function_calls: Optional[List[Any]],
        response_scope: ResponseScope,
        remaining_extra_completed: Optional[List[_CompletedStreamingFC]] = None,
    ) -> AsyncGenerator[BaseEvent, None]:
        pre = split_rec["pre"]
        post = split_rec["post"]
        merged = split_rec["merged"]
        ord_ids = split_rec["ord_ids"] - pre["provider_ids"]
        ord_calls = split_rec["ord_calls"]

        if not function_calls:
            use_nameless_merged = bool(
                post is not None and post["seen_chunks"] and post["name"] is None
            )
            self._load_split_side_into_active(
                split_rec,
                merged if use_nameless_merged else pre,
                keep_name=False,
            )
            async for event in self._translate_streaming_function_call(
                types.FunctionCall(),
                response_scope=response_scope,
            ):
                yield event
            return

        non_ord_calls: List[Any] = []
        matched_ord_by_id = False
        for fc in function_calls:
            fc_id = getattr(fc, 'id', None)
            if isinstance(fc_id, str) and fc_id in ord_ids:
                matched_ord_by_id = True
                continue
            non_ord_calls.append(fc)

        if not matched_ord_by_id and ord_calls:
            for ord_name, ord_args, ord_id in ord_calls:
                if ord_args is None or (
                    isinstance(ord_id, str) and ord_id in pre["provider_ids"]
                ):
                    continue
                for idx, fc in enumerate(non_ord_calls):
                    if getattr(fc, 'name', None) != ord_name:
                        continue
                    c_args = _as_mapping(getattr(fc, 'args', None))
                    if c_args is not None and _json_values_equal(ord_args, c_args):
                        non_ord_calls.pop(idx)
                        break

        active_name = split_rec["name"]
        prior_matches = self._match_confirmed_to_streamed_calls(
            non_ord_calls,
            response_scope,
            extra_entries=remaining_extra_completed,
        )
        unmatched_non_ord = [
            fc for i, fc in enumerate(non_ord_calls) if i not in prior_matches
        ]
        same_name_non_ord = [
            fc for fc in unmatched_non_ord if getattr(fc, 'name', None) == active_name
        ]
        if not same_name_non_ord:
            self._load_split_side_into_active(split_rec, pre, keep_name=False)
            async for event in self._translate_streaming_function_call(
                types.FunctionCall(),
                response_scope=response_scope,
            ):
                yield event
            return

        split_with_post = (
            post is not None
            and post["name"] is not None
            and (
                len(same_name_non_ord) >= 2
                if post["name"] == active_name
                else any(
                    getattr(fc, 'name', None) == post["name"]
                    for fc in unmatched_non_ord
                )
            )
        )
        pre_clean = _replace_unset_fc_slots(pre["args"])
        merged_clean = _replace_unset_fc_slots(merged["args"])
        use_merged = False
        if not split_with_post and post is not None and post["seen_chunks"]:
            for fc in same_name_non_ord:
                fc_id = getattr(fc, 'id', None)
                if (
                    isinstance(fc_id, str)
                    and fc_id in post["provider_ids"]
                    and fc_id not in pre["provider_ids"]
                ):
                    use_merged = True
                    break
                c_args = _as_mapping(getattr(fc, 'args', None))
                if (
                    c_args is not None
                    and not _json_values_equal(pre_clean, c_args)
                    and not _json_values_equal(pre["legacy_args"], c_args)
                    and (
                        _args_snapshots_compatible(merged_clean, c_args)
                        or _args_snapshots_compatible(merged["legacy_args"], c_args)
                    )
                ):
                    use_merged = True
                    break

        if use_merged:
            self._load_split_side_into_active(split_rec, merged, keep_name=True)
            async for event in self._translate_streaming_function_call(
                types.FunctionCall(),
                response_scope=response_scope,
            ):
                yield event
            return

        self._load_split_side_into_active(split_rec, pre, keep_name=True)
        async for event in self._translate_streaming_function_call(
            types.FunctionCall(),
            response_scope=response_scope,
        ):
            yield event
        if split_with_post and post is not None:
            async for event in self._emit_completed_post_ordinary_stream(
                post,
                response_scope,
            ):
                yield event

    async def _resolve_active_stream_on_non_partial(
        self,
        function_calls: Optional[List[Any]],
        turn_complete: Any,
        response_scope: ResponseScope,
    ) -> AsyncGenerator[BaseEvent, None]:
        self._activate_streaming_fc_scope(response_scope)
        has_pending_timeline = response_scope in self._pending_ordinary_splits_by_scope
        if self._active_streaming_fc_id is None and not has_pending_timeline:
            return

        if not has_pending_timeline and self._streaming_fc_pre_ordinary_snapshot is None:
            confirmed_active = any(
                getattr(fc, 'name', None) == self._active_streaming_fc_name
                for fc in function_calls or []
            )
            if self._active_streaming_fc_id is not None and (
                confirmed_active or turn_complete is True
            ):
                if not confirmed_active:
                    # Finish the visible stream without recording a completed tool.
                    self._active_streaming_fc_name = None
                async for event in self._translate_streaming_function_call(
                    types.FunctionCall(),
                    response_scope=response_scope,
                ):
                    yield event
            return

        if not function_calls and turn_complete is not True:
            return

        if self._active_streaming_fc_id is not None:
            if self._streaming_fc_pre_ordinary_snapshot is not None:
                self._pending_ordinary_splits_by_scope.setdefault(
                    response_scope, []
                ).append(("split", self._pop_active_ordinary_split_record()))
            else:
                confirmed_active = any(
                    getattr(fc, 'name', None) == self._active_streaming_fc_name
                    for fc in function_calls or []
                )
                if confirmed_active or turn_complete is True:
                    if not confirmed_active:
                        self._active_streaming_fc_name = None
                    async for event in self._translate_streaming_function_call(
                        types.FunctionCall(),
                        response_scope=response_scope,
                    ):
                        self._pending_ordinary_splits_by_scope[response_scope].append(
                            ("event", event)
                        )

        timeline = self._pending_ordinary_splits_by_scope.pop(response_scope, [])
        remaining_extra_completed = [
            item[1] for item in timeline if item[0] == "completed"
        ]
        for kind, payload in timeline:
            if kind == "event":
                yield payload
            elif kind == "completed":
                if remaining_extra_completed:
                    remaining_extra_completed.pop(0)
                if function_calls:
                    self._completed_streaming_fc_names.add(payload.name)
                    self._completed_streaming_fc_queue.append(payload)
                    self._sync_last_completed_streaming_fc()
            elif kind == "split":
                async for event in self._resolve_ordinary_split_record(
                    payload,
                    function_calls,
                    response_scope,
                    remaining_extra_completed,
                ):
                    yield event

    def _match_confirmed_to_streamed_calls(
        self,
        eligible_calls: List[Any],
        response_scope: ResponseScope = (None, None, None),
        extra_entries: Optional[List[_CompletedStreamingFC]] = None,
    ) -> Dict[int, int]:
        """Match confirmed function calls to completed streamed calls.

        1. Reserve exact provider-ID matches across the batch first.
        2. Disambiguate remaining calls with exact, then compatible (augmenting-path),
           canonical argument snapshots when IDs differ, falling back to ADK 1.x
           dotted legacy snapshots after canonical matching.
        3. Fall back to FIFO only when either side lacks an argument snapshot.
        """
        queue = (
            [*self._completed_streaming_fc_queue, *extra_entries]
            if extra_entries
            else self._completed_streaming_fc_queue
        )
        if not queue or not eligible_calls:
            return {}

        eligible_q_indices = [
            q_idx
            for q_idx, entry in enumerate(queue)
            if entry.response_scope == response_scope
        ]
        if not eligible_q_indices:
            return {}

        matched_fc_to_q: Dict[int, int] = {}
        used_q: set[int] = set()

        # Pass 1: exact provider-ID match.
        for e_idx, fc in enumerate(eligible_calls):
            fc_id = getattr(fc, 'id', None)
            fc_name = getattr(fc, 'name', None)
            if not isinstance(fc_id, str) or not fc_id:
                continue
            for q_idx in eligible_q_indices:
                entry = queue[q_idx]
                if q_idx in used_q or entry.name != fc_name:
                    continue
                if fc_id in entry.provider_ids:
                    matched_fc_to_q[e_idx] = q_idx
                    used_q.add(q_idx)
                    break

        confirmed_args_by_idx: Dict[int, Optional[Dict[str, Any]]] = {
            e_idx: _as_mapping(getattr(fc, 'args', None))
            for e_idx, fc in enumerate(eligible_calls)
            if e_idx not in matched_fc_to_q
        }

        # Keep provider IDs fixed. Expand one matching so a later candidate
        # can move an earlier owner only when that admits another call.
        candidates: Dict[int, Dict[int, None]] = {
            i: {} for i, args in confirmed_args_by_idx.items() if args is not None
        }
        owners: Dict[int, int] = {}

        def assign(i: int, seen: set[int]) -> bool:
            for j in sorted(candidates[i], key=owners.__contains__):
                if j in seen:
                    continue
                seen.add(j)
                if j not in owners or assign(owners[j], seen):
                    owners[j] = i
                    return True
            return False

        def extend_matches(
            snapshot: Callable[[_CompletedStreamingFC], Optional[Dict[str, Any]]],
            matches: Callable[[Any, Any], bool],
        ) -> None:
            for i, choices in candidates.items():
                for j in eligible_q_indices:
                    if j in used_q or queue[j].name != getattr(eligible_calls[i], "name", None):
                        continue
                    args = snapshot(queue[j])
                    if args is not None and matches(args, confirmed_args_by_idx[i]):
                        choices[j] = None
            assigned = set(owners.values())
            for i in candidates:
                if i not in assigned:
                    assign(i, set())

        extend_matches(lambda e: e.args_snapshot, _json_values_equal)
        extend_matches(lambda e: e.args_snapshot, _args_snapshots_compatible)
        extend_matches(lambda e: e.legacy_args_snapshot, _json_values_equal)
        extend_matches(lambda e: e.legacy_args_snapshot, _args_snapshots_compatible)
        matched_fc_to_q.update({i: j for j, i in owners.items()})
        used_q.update(owners)

        # Pass 3: FIFO fallback when either side lacked an argument snapshot.
        for e_idx, fc in enumerate(eligible_calls):
            if e_idx in matched_fc_to_q:
                continue
            fc_name = getattr(fc, 'name', None)
            c_args = confirmed_args_by_idx.get(e_idx)
            for q_idx in eligible_q_indices:
                entry = queue[q_idx]
                if q_idx in used_q or entry.name != fc_name:
                    continue
                if entry.args_snapshot is None or c_args is None:
                    matched_fc_to_q[e_idx] = q_idx
                    used_q.add(q_idx)
                    break

        return matched_fc_to_q

    def _maybe_defer_confirm_changes(
        self,
        tool_name: Optional[str],
        parent_message_id: Optional[str] = None,
    ) -> None:
        """Queue deferred confirm_changes events and pending interrupt once per tool."""
        if (
            not tool_name
            or tool_name in self._client_tool_names
            or tool_name not in self._predict_state_by_tool
            or tool_name in self._emitted_confirm_for_tools
        ):
            return
        mappings = self._predict_state_by_tool[tool_name]
        if not any(m.emit_confirm_tool for m in mappings):
            return

        confirm_tool_call_id = str(uuid.uuid4())
        logger.debug(
            f"Deferring confirm_changes tool call events after '{tool_name}' (will emit before RUN_FINISHED)"
        )

        self._deferred_confirm_events.append(ToolCallStartEvent(
            type=EventType.TOOL_CALL_START,
            tool_call_id=confirm_tool_call_id,
            tool_call_name=CONFIRM_CHANGES_TOOL_NAME,
            parent_message_id=parent_message_id,
        ))
        self._deferred_confirm_events.append(ToolCallArgsEvent(
            type=EventType.TOOL_CALL_ARGS,
            tool_call_id=confirm_tool_call_id,
            delta="{}",
        ))
        self._deferred_confirm_events.append(ToolCallEndEvent(
            type=EventType.TOOL_CALL_END,
            tool_call_id=confirm_tool_call_id,
        ))
        self._deferred_confirm_interrupts.append(Interrupt(
            id=confirm_tool_call_id,
            reason="confirm_changes",
            tool_call_id=confirm_tool_call_id,
            metadata={"predict_state": [m.to_payload() for m in mappings]},
        ))
        self._emitted_confirm_for_tools.add(tool_name)

    async def _translate_function_calls(
        self,
        function_calls: list[types.FunctionCall],
    ) -> AsyncGenerator[BaseEvent, None]:
        """Translate function calls from ADK event to AG-UI tool call events.

        Args:
            adk_event: The ADK event containing function calls
            function_calls: List of function calls from the event
            thread_id: The AG-UI thread ID
            run_id: The AG-UI run ID

        Yields:
            Tool call events (START, ARGS, END) and optionally PredictState CustomEvent
        """
        # Since we're not tracking streaming messages, use None for parent message
        parent_message_id = None

        for func_call in function_calls:
            tool_call_id = getattr(func_call, 'id', str(uuid.uuid4()))
            tool_name = func_call.name

            # Check if this tool call ID already exists
            if tool_call_id in self._active_tool_calls:
                logger.warning(f"⚠️  DUPLICATE TOOL CALL! Tool call ID {tool_call_id} (name: {tool_name}) already exists in active calls!")

            # Track the tool call
            self._active_tool_calls[tool_call_id] = tool_call_id

            # Check if this tool has predictive state configuration
            # Emit PredictState CustomEvent BEFORE the tool call events
            if tool_name in self._predict_state_by_tool:
                # Track this tool call ID so we can suppress its TOOL_CALL_RESULT event
                # The frontend handles state updates via the predictive state mechanism
                self._predictive_state_tool_call_ids.add(tool_call_id)

                if tool_name not in self._emitted_predict_state_for_tools:
                    mappings = self._predict_state_by_tool[tool_name]
                    predict_state_payload = [mapping.to_payload() for mapping in mappings]
                    logger.debug(f"Emitting PredictState CustomEvent for tool '{tool_name}': {predict_state_payload}")
                    yield CustomEvent(
                        type=EventType.CUSTOM,
                        name="PredictState",
                        value=predict_state_payload,
                    )
                    self._emitted_predict_state_for_tools.add(tool_name)

            # Emit TOOL_CALL_START
            yield ToolCallStartEvent(
                type=EventType.TOOL_CALL_START,
                tool_call_id=tool_call_id,
                tool_call_name=tool_name,
                parent_message_id=parent_message_id
            )

            # Emit TOOL_CALL_ARGS if we have arguments
            if hasattr(func_call, 'args') and func_call.args:
                args_str = serialize_tool_args(func_call.args)

                yield ToolCallArgsEvent(
                    type=EventType.TOOL_CALL_ARGS,
                    tool_call_id=tool_call_id,
                    delta=args_str
                )

            # Emit TOOL_CALL_END
            yield ToolCallEndEvent(
                type=EventType.TOOL_CALL_END,
                tool_call_id=tool_call_id
            )

            # Record so ClientProxyTool can skip duplicate emission
            self.emitted_tool_call_ids.add(tool_call_id)

            # Clean up tracking
            self._active_tool_calls.pop(tool_call_id, None)

            # Check if we should emit confirm_changes tool call after this tool
            # This follows the pattern used by LangGraph, CrewAI, and server-starter-all-features
            # where the backend uses a "local" tool (e.g., write_document_local) and
            # then emits confirm_changes to trigger the frontend confirmation UI
            #
            # IMPORTANT: We DEFER these events to be emitted right before RUN_FINISHED.
            # If we emit them immediately, subsequent events (TOOL_CALL_RESULT, TEXT_MESSAGE, etc.)
            # can cause the frontend to transition the confirm_changes status away from "executing",
            # which disables the confirmation dialog buttons.
            self._maybe_defer_confirm_changes(tool_name, parent_message_id)

    async def _translate_streaming_function_call(
        self,
        func_call: Any,
        response_scope: ResponseScope = (None, None, None),
    ) -> AsyncGenerator[BaseEvent, None]:
        """Translate a streaming function call chunk to AG-UI tool call events.

        With google-adk >= 1.24.0 and stream_function_call_arguments=True,
        Gemini 3+ models send function call arguments as incremental chunks:

        1. First chunk:  name="tool", will_continue=True, partial_args=None/[]
        2. Middle chunks: name=None, partial_args=[PartialArg(...)], will_continue=True
        3. End marker:   name=None, partial_args=None, will_continue=None/False
        4. Final (aggregated): name="tool", args={...}, partial=False (handled by translate())

        Each partial chunk gets a DIFFERENT ID from ADK. We generate a stable
        tool_call_id on the first chunk and reuse it for all AG-UI events.

        Args:
            func_call: A FunctionCall from a partial ADK event.

        Yields:
            TOOL_CALL_START, TOOL_CALL_ARGS (incremental JSON), TOOL_CALL_END
        """
        tool_name = getattr(func_call, 'name', None)
        partial_args = getattr(func_call, 'partial_args', None)
        will_continue = getattr(func_call, 'will_continue', None)
        full_args = getattr(func_call, 'args', None)

        # Ordinary non-streaming FunctionCall parts in partial events carry `args`
        # (including `{}`) without `partial_args` or `will_continue`. Keep the
        # ordinary call's ID separate and defer the ambiguous split (ADK 1.x
        # continues the open stream across it, whereas ADK 2.x splits) until the
        # non-partial aggregate establishes ownership.
        if tool_name and full_args is not None and not partial_args and will_continue is None:
            ord_id = getattr(func_call, 'id', None)
            ord_id_str = ord_id if isinstance(ord_id, str) and ord_id else None
            mapped_args = _as_mapping(full_args)
            if self._active_streaming_fc_id is not None:
                if ord_id_str:
                    self._streaming_fc_intervening_ordinary_ids.add(ord_id_str)
                self._streaming_fc_intervening_ordinary_calls.append(
                    (tool_name, mapped_args, ord_id_str)
                )
                if self._streaming_fc_pre_ordinary_snapshot is None:
                    self._streaming_fc_pre_ordinary_snapshot = {
                        "args": _clone_fc_tree(self._streaming_fc_args),
                        "legacy_args": _clone_fc_tree(self._streaming_fc_legacy_args),
                        "provider_ids": set(self._streaming_fc_provider_ids),
                        "has_args": self._streaming_fc_has_args,
                        "rejected_path": self._streaming_fc_rejected_path,
                    }
            if response_scope in self._pending_ordinary_splits_by_scope:
                for kind, item in self._pending_ordinary_splits_by_scope[response_scope]:
                    if kind == "split":
                        if ord_id_str:
                            item["ord_ids"].add(ord_id_str)
                        item["ord_calls"].append((tool_name, mapped_args, ord_id_str))
            return

        # Keep an unresolved ordinary-call split pending in the response scope
        # when another stream starts before the non-partial aggregate arrives.
        if (
            self._active_streaming_fc_id is not None
            and self._streaming_fc_pre_ordinary_snapshot is not None
            and tool_name
            and (will_continue or partial_args)
            and (
                self._streaming_fc_deferred_close
                or tool_name != self._active_streaming_fc_name
            )
        ):
            self._pending_ordinary_splits_by_scope.setdefault(
                response_scope, []
            ).append(("split", self._pop_active_ordinary_split_record()))

        # If a new streaming tool starts while an earlier one had no end marker,
        # close the earlier stream first.
        if (
            self._active_streaming_fc_id is not None
            and tool_name
            and (will_continue or partial_args)
            and tool_name != self._active_streaming_fc_name
        ):
            async for event in self._translate_streaming_function_call(
                types.FunctionCall(),
                response_scope=response_scope,
            ):
                yield event

        # --- First chunk: has name + (will_continue or partial_args) ---
        if tool_name and (will_continue or partial_args) and self._active_streaming_fc_id is None:
            if tool_name in self._client_tool_names:
                return
            self._reset_active_streaming_fc_fields()
            self._active_streaming_fc_id = str(uuid.uuid4())
            self._active_streaming_fc_name = tool_name
            self._active_streaming_fc_scope = response_scope

            # Close any active text message stream before tool calls
            async for event in self.force_close_streaming_message():
                yield event

            # Emit PredictState if configured for this tool
            if tool_name in self._predict_state_by_tool:
                self._predictive_state_tool_call_ids.add(self._active_streaming_fc_id)
                if tool_name not in self._emitted_predict_state_for_tools:
                    mappings = self._predict_state_by_tool[tool_name]
                    predict_state_payload = [m.to_payload() for m in mappings]
                    yield CustomEvent(
                        type=EventType.CUSTOM,
                        name="PredictState",
                        value=predict_state_payload,
                    )
                    self._emitted_predict_state_for_tools.add(tool_name)

            # Emit TOOL_CALL_START
            yield ToolCallStartEvent(
                type=EventType.TOOL_CALL_START,
                tool_call_id=self._active_streaming_fc_id,
                tool_call_name=tool_name,
                parent_message_id=None,
            )
            self.emitted_tool_call_ids.add(self._active_streaming_fc_id)
            logger.debug(f"Streaming FC started: tool={tool_name}, id={self._active_streaming_fc_id}")
            # Fall through: non-Gemini adapters (OpenAI, Anthropic, LiteLLM) can
            # carry partial_args on the first chunk.

        # --- No active streaming FC — skip stray chunks ---
        elif self._active_streaming_fc_id is None:
            return

        tool_call_id = self._active_streaming_fc_id
        raw_fc_id = getattr(func_call, 'id', None)
        if isinstance(raw_fc_id, str) and raw_fc_id:
            self._streaming_fc_provider_ids.add(raw_fc_id)

        post_ordinary: Optional[Dict[str, Any]] = None
        if self._streaming_fc_pre_ordinary_snapshot is not None:
            if self._streaming_fc_post_ordinary is None:
                self._streaming_fc_post_ordinary = {
                    "name": None,
                    "provider_ids": set(),
                    "started_paths": set(),
                    "has_args": False,
                    "rejected_path": False,
                    "args": {},
                    "legacy_args": {},
                    "seen_chunks": False,
                }
            post_ordinary = self._streaming_fc_post_ordinary
            post_ordinary["seen_chunks"] = True
            if tool_name and not post_ordinary["name"]:
                post_ordinary["name"] = tool_name
            if isinstance(raw_fc_id, str) and raw_fc_id:
                post_ordinary["provider_ids"].add(raw_fc_id)

        # --- Continuation chunks: update JSONPath tree & emit safe monotonic JSON deltas ---
        if partial_args:
            for partial_arg in partial_args:
                raw_path = getattr(partial_arg, 'json_path', None) or ''
                if not raw_path:
                    continue

                string_value = getattr(partial_arg, 'string_value', None)
                bool_value = getattr(partial_arg, 'bool_value', None)
                number_value = getattr(partial_arg, 'number_value', None)
                null_value = getattr(partial_arg, 'null_value', None)
                hint = getattr(partial_arg, 'will_continue', None)
                pa_will_continue = hint is True or (hint is None and string_value != '')

                has_str = isinstance(string_value, str)
                has_bool = isinstance(bool_value, bool)
                has_num = isinstance(number_value, (int, float)) and not isinstance(number_value, bool)
                has_null = str(getattr(null_value, 'value', null_value)) == 'NULL_VALUE'

                empty_container: list[Any] | dict[str, Any] | None = None
                target_path = raw_path
                if not (has_str or has_bool or has_num or has_null):
                    if raw_path.endswith('[]'):
                        target_path, empty_container = raw_path[:-2], []
                    elif raw_path.endswith('{}'):
                        target_path, empty_container = raw_path[:-2], {}
                    else:
                        if hint is not True:
                            self._streaming_fc_unfinished_paths.discard(
                                tuple(_parse_fc_json_path(raw_path))
                            )
                        continue

                parsed_path = _parse_fc_json_path(target_path)
                if not parsed_path:
                    continue

                path_tuple = tuple(parsed_path)
                if empty_container is not None:
                    if not _set_fc_json_path(self._streaming_fc_args, parsed_path, empty_container):
                        self._streaming_fc_rejected_path = True
                        if post_ordinary is not None:
                            post_ordinary["rejected_path"] = True
                        continue
                    if post_ordinary is not None:
                        _set_fc_json_path(
                            post_ordinary["args"],
                            parsed_path,
                            [] if isinstance(empty_container, list) else {},
                        )
                    self._streaming_fc_unfinished_paths.discard(path_tuple)
                elif has_str:
                    if not _set_fc_json_path(
                        self._streaming_fc_args,
                        parsed_path,
                        string_value,
                        append_str=path_tuple in self._streaming_fc_started_paths,
                    ):
                        self._streaming_fc_rejected_path = True
                        if post_ordinary is not None:
                            post_ordinary["rejected_path"] = True
                        continue
                    _set_legacy_fc_json_path(
                        self._streaming_fc_legacy_args,
                        raw_path,
                        string_value,
                        append_str=True,
                    )
                    if post_ordinary is not None:
                        _set_fc_json_path(
                            post_ordinary["args"],
                            parsed_path,
                            string_value,
                            append_str=path_tuple in post_ordinary["started_paths"],
                        )
                        _set_legacy_fc_json_path(
                            post_ordinary["legacy_args"],
                            raw_path,
                            string_value,
                            append_str=True,
                        )
                    if pa_will_continue:
                        self._streaming_fc_unfinished_paths.add(path_tuple)
                    else:
                        self._streaming_fc_unfinished_paths.discard(path_tuple)
                else:
                    scalar_val = bool_value if has_bool else (number_value if has_num else None)
                    if not _set_fc_json_path(self._streaming_fc_args, parsed_path, scalar_val):
                        self._streaming_fc_rejected_path = True
                        if post_ordinary is not None:
                            post_ordinary["rejected_path"] = True
                        continue
                    _set_legacy_fc_json_path(self._streaming_fc_legacy_args, raw_path, scalar_val)
                    if post_ordinary is not None:
                        _set_fc_json_path(post_ordinary["args"], parsed_path, scalar_val)
                        _set_legacy_fc_json_path(post_ordinary["legacy_args"], raw_path, scalar_val)
                    self._streaming_fc_unfinished_paths.discard(path_tuple)

                self._streaming_fc_has_args = True
                if post_ordinary is not None:
                    post_ordinary["has_args"] = True
                self._streaming_fc_started_paths.add(path_tuple)
                if post_ordinary is not None:
                    post_ordinary["started_paths"].add(path_tuple)
                    continue
                if not will_continue:
                    # The final delta below covers every update in this chunk.
                    continue
                safe_prefix = _committed_fc_json_prefix(
                    self._streaming_fc_args,
                    parsed_path,
                    self._streaming_fc_unfinished_paths,
                )
                if (
                    len(safe_prefix) > len(self._streaming_fc_emitted_json)
                    and safe_prefix.startswith(self._streaming_fc_emitted_json)
                ):
                    delta = safe_prefix[len(self._streaming_fc_emitted_json):]
                    self._streaming_fc_emitted_json = safe_prefix
                    yield ToolCallArgsEvent(
                        type=EventType.TOOL_CALL_ARGS,
                        tool_call_id=tool_call_id,
                        delta=delta,
                    )

        # --- End of stream: will_continue is False/None (even if partial_args was on this final chunk) ---
        if not will_continue:
            if self._streaming_fc_pre_ordinary_snapshot is not None:
                self._streaming_fc_deferred_close = True
                return
            resolved_name = self._active_streaming_fc_name
            clean_args: Optional[Dict[str, Any]] = None
            emitted_full_object = True

            if self._streaming_fc_has_args or self._streaming_fc_args or self._streaming_fc_emitted_json:
                clean_args = _replace_unset_fc_slots(self._streaming_fc_args)
                final_json = json.dumps(clean_args, ensure_ascii=False)
                if final_json.startswith(self._streaming_fc_emitted_json):
                    closing_delta = final_json[len(self._streaming_fc_emitted_json):]
                    if closing_delta:
                        yield ToolCallArgsEvent(
                            type=EventType.TOOL_CALL_ARGS,
                            tool_call_id=tool_call_id,
                            delta=closing_delta,
                        )
                    self._streaming_fc_emitted_json = final_json
                else:
                    emitted_full_object = False

            if emitted_full_object:
                # Determine if TOOL_CALL_END should be deferred (streaming LRO)
                should_defer_end = (
                    resolved_name in self._streaming_lro_tool_names
                    if resolved_name else False
                )

                if not should_defer_end:
                    yield ToolCallEndEvent(
                        type=EventType.TOOL_CALL_END,
                        tool_call_id=tool_call_id,
                    )
                    self._maybe_defer_confirm_changes(resolved_name)

                # Record completion for one-shot duplicate suppression & ID remapping
                if resolved_name and not self._streaming_fc_rejected_path:
                    legacy_snapshot = (
                        dict(self._streaming_fc_legacy_args)
                        if self._streaming_fc_has_args and self._streaming_fc_legacy_args
                        else None
                    )
                    completed_entry = _CompletedStreamingFC(
                        name=resolved_name,
                        streamed_id=tool_call_id,
                        provider_ids=set(self._streaming_fc_provider_ids),
                        args_snapshot=clean_args if self._streaming_fc_has_args else None,
                        legacy_args_snapshot=legacy_snapshot,
                        response_scope=self._active_streaming_fc_scope,
                    )
                    if self._active_streaming_fc_scope in self._pending_ordinary_splits_by_scope:
                        self._pending_ordinary_splits_by_scope[
                            self._active_streaming_fc_scope
                        ].append(("completed", completed_entry))
                    else:
                        self._completed_streaming_fc_names.add(resolved_name)
                        self._completed_streaming_fc_queue.append(completed_entry)
                        self._last_completed_streaming_fc_name = resolved_name
                        self._last_completed_streaming_fc_id = tool_call_id

            logger.debug(f"Streaming FC ended: tool={resolved_name}, id={tool_call_id}")

            # Reset active streaming state
            self._reset_active_streaming_fc_fields()

    async def _translate_function_response(
        self,
        function_response: list[types.FunctionResponse],
    ) -> AsyncGenerator[BaseEvent, None]:
        """Translate function calls from ADK event to AG-UI tool call events.

        Args:
            adk_event: The ADK event containing function calls
            function_response: List of function response from the event

        Yields:
            Tool result events (only for tool_call_ids not in long_running_tool_ids
            and not associated with predictive state tools)
        """

        for func_response in function_response:

            tool_call_id = getattr(func_response, 'id', str(uuid.uuid4()))

            # Remap tool_call_id if this is a confirmed response for a streamed FC
            if tool_call_id in self._confirmed_to_streaming_id:
                tool_call_id = self._confirmed_to_streaming_id[tool_call_id]

            # Skip TOOL_CALL_RESULT for long-running tools (handled by frontend)
            if tool_call_id in self.long_running_tool_ids:
                logger.debug(f"Skipping ToolCallResultEvent for long-running tool: {tool_call_id}")
                continue

            # Skip TOOL_CALL_RESULT for predictive state tools
            # The frontend handles state updates via the predictive state mechanism,
            # and emitting a result event causes "No function call event found" errors
            if tool_call_id in self._predictive_state_tool_call_ids:
                logger.debug(f"Skipping ToolCallResultEvent for predictive state tool: {tool_call_id}")
                continue

            yield ToolCallResultEvent(
                message_id=str(uuid.uuid4()),
                type=EventType.TOOL_CALL_RESULT,
                tool_call_id=tool_call_id,
                content=_serialize_tool_response(func_response.response)
            )
  
    def _create_state_delta_event(
        self,
        state_delta: Dict[str, Any],
        thread_id: str,
        run_id: str
    ) -> StateDeltaEvent:
        """Create a state delta event from ADK state changes.
        
        Args:
            state_delta: The state changes from ADK
            thread_id: The AG-UI thread ID
            run_id: The AG-UI run ID
            
        Returns:
            A StateDeltaEvent
        """
        # Convert to JSON Patch format (RFC 6902)
        # Use "add" operation which works for both new and existing paths
        patches = []
        for key, value in state_delta.items():
            if _is_processed_message_state_key(key):
                continue
            patches.append({
                "op": "add",
                "path": f"/{_escape_json_pointer_token(key)}",
                "value": value
            })
        
        return StateDeltaEvent(
            type=EventType.STATE_DELTA,
            delta=patches
        )
    
    def _create_state_snapshot_event(
        self,
        state_snapshot: Dict[str, Any],
    ) -> StateSnapshotEvent:
        """Create a state snapshot event from ADK state changes.
        
        Args:
            state_snapshot: The state changes from ADK
            
        Returns:
            A StateSnapshotEvent
        """
 
        return StateSnapshotEvent(
            type=EventType.STATE_SNAPSHOT,
            snapshot={
                key: value for key, value in state_snapshot.items()
                if not _is_processed_message_state_key(key)
            }
        )
    
    async def force_close_streaming_message(self) -> AsyncGenerator[BaseEvent, None]:
        """Force close any open streaming message.
        
        This should be called before ending a run to ensure proper message termination.
        
        Yields:
            TEXT_MESSAGE_END event if there was an open streaming message
        """
        if self._is_streaming and self._streaming_message_id:
            logger.warning(f"🚨 Force-closing unterminated streaming message: {self._streaming_message_id}")

            end_event = TextMessageEndEvent(
                type=EventType.TEXT_MESSAGE_END,
                message_id=self._streaming_message_id
            )
            yield end_event

            # Reset streaming state
            self._current_stream_text = ""
            self._streaming_message_id = None
            self._is_streaming = False
            logger.info("🔄 Streaming state reset after force-close")

    def reset(self):
        """Reset the translator state.

        This should be called between different conversation runs
        to ensure clean state.
        """
        self._active_tool_calls.clear()
        self._streaming_message_id = None
        self._is_streaming = False
        self._current_stream_text = ""
        self._last_streamed_text = None
        self._last_streamed_run_id = None
        self.long_running_tool_ids.clear()
        self.lro_emitted_ids_by_name.clear()
        self._emitted_predict_state_for_tools.clear()
        self._emitted_confirm_for_tools.clear()
        self._predictive_state_tool_call_ids.clear()
        self._emitted_signature_tool_call_ids.clear()
        self._deferred_confirm_events.clear()
        self._deferred_confirm_interrupts.clear()
        self.pending_interrupts.clear()
        # Reset reasoning state
        self._is_reasoning = False
        self._is_streaming_reasoning = False
        self._current_reasoning_text = ""
        self._current_reasoning_message_id = None
        # Reset streaming FC args state
        self._reset_active_streaming_fc_fields()
        self._active_streaming_fc_scope = (None, None, None)
        self._suspended_streaming_fcs_by_scope.clear()
        self._pending_ordinary_splits_by_scope.clear()
        self._completed_streaming_fc_names.clear()
        self._completed_streaming_fc_queue.clear()
        self._last_completed_streaming_fc_name = None
        self._last_completed_streaming_fc_id = None
        self._confirmed_to_streaming_id.clear()
        self._confirmed_obj_to_streaming_id.clear()
        logger.debug("Reset EventTranslator state (including streaming, thinking, and streaming FC state)")


_UNSET_FC_ARRAY_SLOT = object()


def _clone_fc_tree(node: Any) -> Any:
    if node is _UNSET_FC_ARRAY_SLOT:
        return _UNSET_FC_ARRAY_SLOT
    if isinstance(node, list):
        return [_clone_fc_tree(item) for item in node]
    if isinstance(node, dict):
        return {key: _clone_fc_tree(val) for key, val in node.items()}
    return node
_FC_JSON_PATH_RE = re.compile(
    r"""(?:\.|^)([^.\[\]'"]+)|\.?\[("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')\]|\[(\d+)\]"""
)


def _parse_fc_json_path(json_path: str) -> List[Any]:
    if json_path.startswith("$."):
        path = json_path[2:]
    elif json_path.startswith("$"):
        path = json_path[1:]
    else:
        path = json_path
    if not path:
        return []
    tokens: List[Any] = []
    pos = 0
    for m in _FC_JSON_PATH_RE.finditer(path):
        if m.start() != pos:
            return []
        pos = m.end()
        if m.group(1) is not None:
            tokens.append(m.group(1))
        elif m.group(2) is not None:
            quoted = m.group(2)
            if quoted.startswith("'"):
                # Convert single-quoted selectors to JSON, preserving escape pairs.
                escapes = {r"\'": "'", '"': r'\"'}
                inner = re.sub(
                    r'\\.|"', lambda p: escapes.get(p[0], p[0]), quoted[1:-1]
                )
                quoted = f'"{inner}"'
            try:
                tokens.append(json.loads(quoted))
            except json.JSONDecodeError:
                return []
        elif m.group(3) is not None:
            tokens.append(int(m.group(3)))
    return tokens if pos == len(path) else []


def _set_legacy_fc_json_path(
    target: Dict[str, Any],
    raw_path: str,
    value: Any,
    *,
    append_str: bool = False,
) -> None:
    """Mirror ADK 1.x StreamingResponseAggregator's dotted JSONPath reconstruction."""
    path = raw_path[2:] if raw_path.startswith("$.") else raw_path
    if not path:
        return
    parts = path.split(".")
    cur: Any = target
    for part in parts[:-1]:
        if not isinstance(cur.get(part), dict):
            cur[part] = {}
        cur = cur[part]
    last = parts[-1]
    if append_str and isinstance(cur.get(last), str) and isinstance(value, str):
        cur[last] = cur[last] + value
    else:
        cur[last] = value


def _set_fc_json_path(
    target: Any,
    parsed_path: List[Any],
    value: Any,
    *,
    append_str: bool = False,
) -> bool:
    if not parsed_path:
        return False
    for part in parsed_path:
        if isinstance(part, int) and (part < 0 or part > 10000):
            return False

    probe = target
    for part in parsed_path[:-1]:
        if isinstance(part, str):
            if not isinstance(probe, dict):
                return False
            if part not in probe or probe[part] is _UNSET_FC_ARRAY_SLOT:
                break
            probe = probe[part]
        elif isinstance(part, int):
            if not isinstance(probe, list):
                return False
            if part >= len(probe) or probe[part] is _UNSET_FC_ARRAY_SLOT or probe[part] is None:
                break
            probe = probe[part]
        else:
            return False
    else:
        last_check = parsed_path[-1]
        if isinstance(last_check, str) and not isinstance(probe, dict):
            return False
        if isinstance(last_check, int) and not isinstance(probe, list):
            return False

    cur = target
    for idx, part in enumerate(parsed_path[:-1]):
        nxt = parsed_path[idx + 1]
        if isinstance(part, str):
            if part not in cur or cur[part] is _UNSET_FC_ARRAY_SLOT:
                cur[part] = [] if isinstance(nxt, int) else {}
            cur = cur[part]
        elif isinstance(part, int):
            while len(cur) <= part:
                cur.append(_UNSET_FC_ARRAY_SLOT)
            if cur[part] is _UNSET_FC_ARRAY_SLOT or cur[part] is None:
                cur[part] = [] if isinstance(nxt, int) else {}
            cur = cur[part]

    last = parsed_path[-1]
    if isinstance(last, str) and isinstance(cur, dict):
        if append_str and isinstance(cur.get(last), str) and isinstance(value, str):
            cur[last] = cur[last] + value
        else:
            cur[last] = value
        return True
    if isinstance(last, int) and isinstance(cur, list):
        while len(cur) <= last:
            cur.append(_UNSET_FC_ARRAY_SLOT)
        if append_str and isinstance(cur[last], str) and isinstance(value, str):
            cur[last] = cur[last] + value
        else:
            cur[last] = value
        return True
    return False


def _replace_unset_fc_slots(node: Any) -> Any:
    if node is _UNSET_FC_ARRAY_SLOT:
        return None
    if isinstance(node, list):
        return [_replace_unset_fc_slots(x) for x in node]
    if isinstance(node, dict):
        return {k: _replace_unset_fc_slots(v) for k, v in node.items()}
    return node


def _serialize_until_unset_fc_slot(
    node: Any,
    active_path: tuple[Any, ...],
    unfinished_paths: set[tuple[Any, ...]],
    path: tuple[Any, ...] = (),
) -> tuple[str, bool]:
    if node is _UNSET_FC_ARRAY_SLOT:
        return "", True
    if path in unfinished_paths:
        if isinstance(node, str):
            return json.dumps(node, ensure_ascii=False)[:-1], True
        return json.dumps(node, ensure_ascii=False), True
    if active_path and path == active_path:
        if isinstance(node, str):
            return json.dumps(node, ensure_ascii=False)[:-1], True
        if not isinstance(node, (dict, list)):
            return json.dumps(node, ensure_ascii=False), True
    if isinstance(node, dict):
        parts = ["{"]
        for idx, (k, v) in enumerate(node.items()):
            prefix = ", " if idx > 0 else ""
            if v is _UNSET_FC_ARRAY_SLOT:
                return "".join(parts), True
            child_path = path + (k,)
            key_json = json.dumps(k, ensure_ascii=False) + ": "
            val_json, halted = _serialize_until_unset_fc_slot(
                v,
                active_path,
                unfinished_paths,
                child_path,
            )
            parts.append(prefix + key_json + val_json)
            if halted:
                return "".join(parts), True
        if path:
            # Keep nested objects open while the function call stream continues
            # so later updates can return to an earlier ancestor (a.x -> b -> a.y).
            return "".join(parts), True
        parts.append("}")
        return "".join(parts), False
    if isinstance(node, list):
        parts = ["["]
        for idx, item in enumerate(node):
            prefix = ", " if idx > 0 else ""
            if item is _UNSET_FC_ARRAY_SLOT:
                parts.append(prefix)
                return "".join(parts), True
            child_path = path + (idx,)
            item_json, halted = _serialize_until_unset_fc_slot(
                item,
                active_path,
                unfinished_paths,
                child_path,
            )
            parts.append(prefix + item_json)
            if halted:
                return "".join(parts), True
        if path:
            # Keep nested arrays open while the function call stream continues.
            return "".join(parts), True
        parts.append("]")
        return "".join(parts), False
    return json.dumps(node, ensure_ascii=False), False


def _committed_fc_json_prefix(
    tree: Dict[str, Any],
    active_path: List[Any],
    unfinished_paths: Optional[set[tuple[Any, ...]]] = None,
) -> str:
    raw, _ = _serialize_until_unset_fc_slot(
        tree,
        tuple(active_path),
        unfinished_paths or set(),
        (),
    )
    return raw


def _translate_function_calls_to_tool_calls(function_calls: List[Any]) -> List[ToolCall]:
    """Convert ADK function calls to AG-UI ToolCall format.

    Args:
        function_calls: List of ADK function call objects

    Returns:
        List of AG-UI ToolCall objects
    """
    tool_calls = []
    for fc in function_calls:
        tool_call = ToolCall(
            id=fc.id if hasattr(fc, 'id') and fc.id else str(uuid.uuid4()),
            type="function",
            function=FunctionCall(
                name=fc.name,
                arguments=serialize_tool_args(fc.args) if hasattr(fc, 'args') and fc.args else "{}"
            )
        )
        tool_calls.append(tool_call)
    return tool_calls


def _is_thought_part(part: Any) -> bool:
    """Check if a content part is a thought/reasoning part.

    Returns False when the google-genai SDK lacks thought support.
    """
    if not _check_thought_support():
        return False
    thought_value = getattr(part, 'thought', None)
    return thought_value is True


def adk_events_to_messages(events: List[ADKEvent]) -> List[Message]:
    """Convert ADK session events to AG-UI Message list.

    This function extracts complete messages from ADK events, filtering out
    partial/streaming events and converting to the appropriate AG-UI message types.

    Thought parts (Part.thought=True) are separated from regular text and emitted
    as ReasoningMessage objects so the client can render them distinctly instead of
    leaking internal model reasoning into the visible chat history.

    Args:
        events: List of ADK events from a session (session.events)

    Returns:
        List of AG-UI Message objects representing the conversation history
    """
    messages: List[Message] = []

    for event in events:
        # Skip events without content
        if not hasattr(event, 'content') or event.content is None:
            continue

        # Skip partial/streaming events - we only want complete messages
        if hasattr(event, 'partial') and event.partial:
            continue

        content = event.content

        # Skip events without parts
        if not hasattr(content, 'parts') or not content.parts:
            continue

        # Separate thought parts from regular text parts
        text_content = ""
        thinking_content = ""
        for part in content.parts:
            if not hasattr(part, 'text') or not part.text:
                continue
            if _is_thought_part(part):
                thinking_content += part.text
            else:
                text_content += part.text

        # Get function calls and responses
        function_calls = event.get_function_calls() if hasattr(event, 'get_function_calls') else []
        function_responses = event.get_function_responses() if hasattr(event, 'get_function_responses') else []

        # Determine the author/role
        author = getattr(event, 'author', None)
        event_id = getattr(event, 'id', None) or str(uuid.uuid4())

        media_parts = _user_media_parts(content.parts) if author == "user" else []

        # Handle function responses as ToolMessages
        if function_responses:
            for fr in function_responses:
                tool_message = ToolMessage(
                    id=str(uuid.uuid4()),
                    role="tool",
                    content=_serialize_tool_response(fr.response) if hasattr(fr, 'response') else "",
                    tool_call_id=fr.id if hasattr(fr, 'id') and fr.id else str(uuid.uuid4())
                )
                messages.append(tool_message)
            continue

        # Skip events with no meaningful content
        if not text_content and not thinking_content and not function_calls and not media_parts:
            continue

        # Handle user messages - exclude thought parts entirely
        if author == "user":
            if not text_content and not media_parts:
                continue
            user_content: object = text_content
            if media_parts:
                text_parts = [TextInputContent(text=text_content)] if text_content else []
                user_content = text_parts + media_parts
            user_message = UserMessage(
                id=event_id,
                role="user",
                content=user_content,
            )
            messages.append(user_message)

        # Handle assistant/model messages
        # Note: ADK agents set author to the agent's name (e.g., "my_agent"),
        # not "model". We treat any non-"user" author as an assistant message.
        else:
            # Emit reasoning as a separate ReasoningMessage before the assistant message
            if thinking_content:
                reasoning_message = ReasoningMessage(
                    id=f"{event_id}-reasoning",
                    role="reasoning",
                    content=thinking_content
                )
                messages.append(reasoning_message)

            # Convert function calls to tool calls if present
            tool_calls = _translate_function_calls_to_tool_calls(function_calls) if function_calls else None

            # Only emit assistant message if there is visible content or tool calls
            if text_content or tool_calls:
                assistant_name = (
                    author
                    if isinstance(author, str) and author != "model"
                    else None
                )
                assistant_message = AssistantMessage(
                    id=event_id,
                    role="assistant",
                    name=assistant_name,
                    content=text_content if text_content else None,
                    tool_calls=tool_calls
                )
                messages.append(assistant_message)

    return messages
