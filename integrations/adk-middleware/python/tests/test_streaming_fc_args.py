"""Tests for streaming function call arguments (Mode A, google-adk >= 1.24.0).

These tests verify the EventTranslator correctly handles streaming function call
chunks from Gemini 3+ models when streaming_function_call_arguments=True.
"""

import json
import pytest
from unittest.mock import MagicMock

from ag_ui.core import EventType
from ag_ui_adk import EventTranslator, ADKAgent
from ag_ui_adk.config import PredictStateMapping


def _event_types(events):
    """Extract event type names from a list of events."""
    return [str(ev.type).split('.')[-1] for ev in events]


def _make_adk_event(
    func_calls=None,
    partial=False,
    author="assistant",
    lro_ids=None,
):
    """Create a mock ADK event with function calls."""
    event = MagicMock()
    event.author = author
    event.partial = partial
    event.content = MagicMock()
    event.content.parts = []
    event.get_function_calls = MagicMock(return_value=func_calls or [])
    event.long_running_tool_ids = lro_ids or []
    # get_function_responses should return empty by default
    event.get_function_responses = MagicMock(return_value=[])
    # Prevent MagicMock auto-creating truthy attributes for state/custom handlers
    event.actions = None
    event.custom_data = None
    return event


def _make_func_call(name=None, args=None, partial_args=None, will_continue=None, fc_id=None):
    """Create a mock FunctionCall."""
    fc = MagicMock()
    fc.name = name
    fc.id = fc_id or f"adk-{id(fc)}"
    fc.args = args
    fc.partial_args = partial_args
    fc.will_continue = will_continue
    return fc


def _make_partial_arg(json_path, string_value):
    """Create a mock PartialArg."""
    pa = MagicMock()
    pa.json_path = json_path
    pa.string_value = string_value
    return pa


async def _collect_events(translator, adk_event, thread_id="thread", run_id="run"):
    """Collect all events from a translator.translate() call."""
    events = []
    async for e in translator.translate(adk_event, thread_id, run_id):
        events.append(e)
    return events


# ============================================================================
# First chunk tests
# ============================================================================


@pytest.mark.asyncio
async def test_streaming_fc_first_chunk_emits_start():
    """First chunk with name + will_continue=True emits TOOL_CALL_START."""
    translator = EventTranslator(streaming_function_call_arguments=True)

    fc = _make_func_call(name="write_document", will_continue=True)
    adk_event = _make_adk_event(func_calls=[fc], partial=True)

    events = await _collect_events(translator, adk_event)
    types = _event_types(events)

    assert "TOOL_CALL_START" in types
    start_event = [e for e in events if "TOOL_CALL_START" in str(e.type)][0]
    assert start_event.tool_call_name == "write_document"
    assert start_event.tool_call_id is not None


@pytest.mark.asyncio
async def test_streaming_fc_disabled_by_default():
    """Without flag, partial events with will_continue are skipped."""
    translator = EventTranslator()  # Default: streaming_function_call_arguments=False

    fc = _make_func_call(name="write_document", will_continue=True)
    adk_event = _make_adk_event(func_calls=[fc], partial=True)

    events = await _collect_events(translator, adk_event)
    types = _event_types(events)

    assert "TOOL_CALL_START" not in types


# ============================================================================
# Continuation chunk tests
# ============================================================================


@pytest.mark.asyncio
async def test_streaming_fc_continuation_emits_args():
    """Continuation chunks with partial_args emit TOOL_CALL_ARGS deltas."""
    translator = EventTranslator(streaming_function_call_arguments=True)

    # First chunk
    fc1 = _make_func_call(name="write_document", will_continue=True, fc_id="adk-1")
    event1 = _make_adk_event(func_calls=[fc1], partial=True)
    await _collect_events(translator, event1)

    # Continuation chunk
    pa = _make_partial_arg("$.document", "Hello world")
    fc2 = _make_func_call(partial_args=[pa], will_continue=True, fc_id="adk-2")
    event2 = _make_adk_event(func_calls=[fc2], partial=True)

    events = await _collect_events(translator, event2)
    types = _event_types(events)

    assert "TOOL_CALL_ARGS" in types
    args_event = [e for e in events if "TOOL_CALL_ARGS" in str(e.type)][0]
    assert "document" in args_event.delta
    assert "Hello world" in args_event.delta


@pytest.mark.asyncio
async def test_streaming_fc_multiple_continuations():
    """Multiple continuation chunks accumulate deltas correctly."""
    translator = EventTranslator(streaming_function_call_arguments=True)

    # First chunk
    fc1 = _make_func_call(name="write_document", will_continue=True, fc_id="adk-1")
    event1 = _make_adk_event(func_calls=[fc1], partial=True)
    start_events = await _collect_events(translator, event1)

    # Continuation 1
    pa1 = _make_partial_arg("$.document", "Once upon ")
    fc2 = _make_func_call(partial_args=[pa1], will_continue=True, fc_id="adk-2")
    event2 = _make_adk_event(func_calls=[fc2], partial=True)
    chunk1_events = await _collect_events(translator, event2)

    # Continuation 2
    pa2 = _make_partial_arg("$.document", "a time")
    fc3 = _make_func_call(partial_args=[pa2], will_continue=True, fc_id="adk-3")
    event3 = _make_adk_event(func_calls=[fc3], partial=True)
    chunk2_events = await _collect_events(translator, event3)

    # First continuation has key prefix, second has just the value
    assert len(chunk1_events) >= 1
    assert len(chunk2_events) >= 1
    assert "TOOL_CALL_ARGS" in _event_types(chunk1_events)
    assert "TOOL_CALL_ARGS" in _event_types(chunk2_events)

    # Second delta should just be the escaped text (no key prefix)
    args2 = [e for e in chunk2_events if "TOOL_CALL_ARGS" in str(e.type)][0]
    assert args2.delta == "a time"


# ============================================================================
# End marker tests
# ============================================================================


@pytest.mark.asyncio
async def test_streaming_fc_end_emits_end():
    """End marker emits closing JSON + TOOL_CALL_END."""
    translator = EventTranslator(streaming_function_call_arguments=True)

    # First chunk
    fc1 = _make_func_call(name="write_document", will_continue=True, fc_id="adk-1")
    event1 = _make_adk_event(func_calls=[fc1], partial=True)
    await _collect_events(translator, event1)

    # Continuation (opens JSON path)
    pa = _make_partial_arg("$.document", "content")
    fc2 = _make_func_call(partial_args=[pa], will_continue=True, fc_id="adk-2")
    event2 = _make_adk_event(func_calls=[fc2], partial=True)
    await _collect_events(translator, event2)

    # End marker
    fc_end = _make_func_call(fc_id="adk-3")  # no name, no partial_args, no will_continue
    event_end = _make_adk_event(func_calls=[fc_end], partial=True)
    events = await _collect_events(translator, event_end)
    types = _event_types(events)

    assert "TOOL_CALL_ARGS" in types  # Closing JSON '"}'
    assert "TOOL_CALL_END" in types

    # Closing JSON delta should be '"}'
    closing = [e for e in events if "TOOL_CALL_ARGS" in str(e.type)][0]
    assert closing.delta == '"}'


# ============================================================================
# Full streaming sequence tests
# ============================================================================


@pytest.mark.asyncio
async def test_streaming_fc_full_sequence():
    """Full streaming sequence produces START, ARGS..., ARGS (close), END."""
    translator = EventTranslator(streaming_function_call_arguments=True)

    # First chunk
    fc1 = _make_func_call(name="write_document", will_continue=True, fc_id="adk-1")
    all_events = await _collect_events(translator, _make_adk_event(func_calls=[fc1], partial=True))

    # Two continuations
    pa1 = _make_partial_arg("$.document", "Hello ")
    fc2 = _make_func_call(partial_args=[pa1], will_continue=True, fc_id="adk-2")
    all_events += await _collect_events(translator, _make_adk_event(func_calls=[fc2], partial=True))

    pa2 = _make_partial_arg("$.document", "World")
    fc3 = _make_func_call(partial_args=[pa2], will_continue=True, fc_id="adk-3")
    all_events += await _collect_events(translator, _make_adk_event(func_calls=[fc3], partial=True))

    # End marker
    fc_end = _make_func_call(fc_id="adk-4")
    all_events += await _collect_events(translator, _make_adk_event(func_calls=[fc_end], partial=True))

    types = _event_types(all_events)
    assert types[0] == "TOOL_CALL_START"
    assert types[-1] == "TOOL_CALL_END"
    assert types.count("TOOL_CALL_ARGS") == 3  # open, continuation, close


@pytest.mark.asyncio
async def test_streaming_fc_json_deltas_concatenate():
    """All TOOL_CALL_ARGS deltas concatenate to valid JSON."""
    translator = EventTranslator(streaming_function_call_arguments=True)

    # First chunk
    fc1 = _make_func_call(name="write_document", will_continue=True, fc_id="adk-1")
    all_events = await _collect_events(translator, _make_adk_event(func_calls=[fc1], partial=True))

    # Continuations
    pa1 = _make_partial_arg("$.document", "Hello ")
    fc2 = _make_func_call(partial_args=[pa1], will_continue=True, fc_id="adk-2")
    all_events += await _collect_events(translator, _make_adk_event(func_calls=[fc2], partial=True))

    pa2 = _make_partial_arg("$.document", "World")
    fc3 = _make_func_call(partial_args=[pa2], will_continue=True, fc_id="adk-3")
    all_events += await _collect_events(translator, _make_adk_event(func_calls=[fc3], partial=True))

    # End marker
    fc_end = _make_func_call(fc_id="adk-4")
    all_events += await _collect_events(translator, _make_adk_event(func_calls=[fc_end], partial=True))

    # Concatenate all TOOL_CALL_ARGS deltas
    args_deltas = [e.delta for e in all_events if "TOOL_CALL_ARGS" in str(e.type)]
    full_json = "".join(args_deltas)

    # Should be valid JSON
    parsed = json.loads(full_json)
    assert parsed == {"document": "Hello World"}


# ============================================================================
# Duplicate suppression tests
# ============================================================================


@pytest.mark.asyncio
async def test_streaming_fc_suppresses_final_aggregated():
    """Final aggregated (non-partial) event is suppressed after streaming."""
    translator = EventTranslator(streaming_function_call_arguments=True)

    # Stream: first -> end (minimal)
    fc1 = _make_func_call(name="write_document", will_continue=True, fc_id="adk-1")
    await _collect_events(translator, _make_adk_event(func_calls=[fc1], partial=True))

    fc_end = _make_func_call(fc_id="adk-2")
    await _collect_events(translator, _make_adk_event(func_calls=[fc_end], partial=True))

    # Final aggregated (non-partial) event
    fc_final = _make_func_call(
        name="write_document", args={"document": "full content"}, fc_id="adk-final"
    )
    final_event = _make_adk_event(func_calls=[fc_final], partial=False)
    events = await _collect_events(translator, final_event)

    types = _event_types(events)
    # Should NOT emit duplicate TOOL_CALL events
    assert "TOOL_CALL_START" not in types
    assert "TOOL_CALL_END" not in types


@pytest.mark.asyncio
async def test_streaming_fc_first_chunk_args_and_aggregated_close():
    """Non-Gemini shape: args on the first chunk, no end marker before the aggregate."""
    translator = EventTranslator(streaming_function_call_arguments=True)

    fc1 = _make_func_call(
        name="write_document", will_continue=True, fc_id="call_1",
        partial_args=[_make_partial_arg("$.document", "Hello")],
    )
    events = await _collect_events(translator, _make_adk_event(func_calls=[fc1], partial=True))
    assert _event_types(events) == ["TOOL_CALL_START", "TOOL_CALL_ARGS"]
    streaming_id = events[0].tool_call_id

    fc2 = _make_func_call(
        name="write_document", will_continue=True, fc_id="call_1",
        partial_args=[_make_partial_arg("$.document", " world")],
    )
    events += await _collect_events(translator, _make_adk_event(func_calls=[fc2], partial=True))

    fc_final = _make_func_call(
        name="write_document", args={"document": "Hello world"}, fc_id="call_1"
    )
    events += await _collect_events(translator, _make_adk_event(func_calls=[fc_final], partial=False))

    types = _event_types(events)
    assert types.count("TOOL_CALL_START") == 1
    assert types.count("TOOL_CALL_END") == 1
    assert types[-1] == "TOOL_CALL_END"
    deltas = "".join(e.delta for e in events if str(e.type).endswith("TOOL_CALL_ARGS"))
    assert json.loads(deltas) == {"document": "Hello world"}
    assert {e.tool_call_id for e in events} == {streaming_id}
    assert translator._confirmed_to_streaming_id["call_1"] == streaming_id


@pytest.mark.asyncio
async def test_streaming_fc_confirmed_id_remapped():
    """Confirmed FC id is remapped to streaming id for TOOL_CALL_RESULT."""
    translator = EventTranslator(streaming_function_call_arguments=True)

    # Stream: first -> end
    fc1 = _make_func_call(name="write_document", will_continue=True, fc_id="adk-1")
    start_events = await _collect_events(translator, _make_adk_event(func_calls=[fc1], partial=True))
    streaming_id = start_events[0].tool_call_id

    fc_end = _make_func_call(fc_id="adk-2")
    await _collect_events(translator, _make_adk_event(func_calls=[fc_end], partial=True))

    # Final aggregated triggers ID mapping
    fc_final = _make_func_call(
        name="write_document", args={"document": "content"}, fc_id="adk-final"
    )
    await _collect_events(translator, _make_adk_event(func_calls=[fc_final], partial=False))

    # Check ID mapping exists
    assert "adk-final" in translator._confirmed_to_streaming_id
    assert translator._confirmed_to_streaming_id["adk-final"] == streaming_id


# ============================================================================
# Stable ID tests
# ============================================================================


@pytest.mark.asyncio
async def test_streaming_fc_uses_stable_id():
    """All events in a streaming sequence use the same tool_call_id."""
    translator = EventTranslator(streaming_function_call_arguments=True)

    # First chunk
    fc1 = _make_func_call(name="write_document", will_continue=True, fc_id="adk-1")
    events1 = await _collect_events(translator, _make_adk_event(func_calls=[fc1], partial=True))
    start_id = events1[0].tool_call_id

    # Continuation
    pa = _make_partial_arg("$.document", "hello")
    fc2 = _make_func_call(partial_args=[pa], will_continue=True, fc_id="adk-2")
    events2 = await _collect_events(translator, _make_adk_event(func_calls=[fc2], partial=True))

    # End
    fc_end = _make_func_call(fc_id="adk-3")
    events3 = await _collect_events(translator, _make_adk_event(func_calls=[fc_end], partial=True))

    # All events should use the same stable ID
    all_ids = set()
    for e in events1 + events2 + events3:
        if hasattr(e, 'tool_call_id'):
            all_ids.add(e.tool_call_id)

    assert len(all_ids) == 1
    assert start_id in all_ids


# ============================================================================
# PredictState integration tests
# ============================================================================


@pytest.mark.asyncio
async def test_streaming_fc_with_predict_state():
    """PredictState CustomEvent is emitted before TOOL_CALL_START during streaming."""
    translator = EventTranslator(
        streaming_function_call_arguments=True,
        predict_state=[
            PredictStateMapping(
                state_key="document",
                tool="write_document",
                tool_argument="document",
            )
        ],
    )

    fc = _make_func_call(name="write_document", will_continue=True)
    adk_event = _make_adk_event(func_calls=[fc], partial=True)
    events = await _collect_events(translator, adk_event)

    types = _event_types(events)
    assert "CUSTOM" in types
    assert "TOOL_CALL_START" in types
    # PredictState should come before TOOL_CALL_START
    custom_idx = types.index("CUSTOM")
    start_idx = types.index("TOOL_CALL_START")
    assert custom_idx < start_idx

    custom_event = events[custom_idx]
    assert custom_event.name == "PredictState"


# ============================================================================
# Reset tests
# ============================================================================


@pytest.mark.asyncio
async def test_streaming_fc_resets_on_reset():
    """reset() clears all streaming FC state."""
    translator = EventTranslator(streaming_function_call_arguments=True)

    # Start streaming
    fc1 = _make_func_call(name="write_document", will_continue=True, fc_id="adk-1")
    await _collect_events(translator, _make_adk_event(func_calls=[fc1], partial=True))
    assert translator._active_streaming_fc_id is not None

    # Reset
    translator.reset()

    # State should be clean
    assert translator._active_streaming_fc_id is None
    assert translator._active_streaming_fc_name is None
    assert len(translator._streaming_fc_open_paths) == 0
    assert len(translator._streaming_fc_started_paths) == 0
    assert len(translator._completed_streaming_fc_names) == 0
    assert translator._last_completed_streaming_fc_name is None


# ============================================================================
# Version gate tests
# ============================================================================


def test_adk_version_gate():
    """_adk_supports_streaming_fc_args() returns True for current ADK (>=1.24.0)."""
    assert ADKAgent._adk_supports_streaming_fc_args() is True


# ============================================================================
# Edge case tests
# ============================================================================


@pytest.mark.asyncio
async def test_streaming_fc_stray_chunk_ignored():
    """Nameless chunks without active streaming are ignored."""
    translator = EventTranslator(streaming_function_call_arguments=True)

    # Send a continuation chunk without a preceding first chunk
    pa = _make_partial_arg("$.document", "orphan")
    fc = _make_func_call(partial_args=[pa], will_continue=True, fc_id="adk-stray")
    adk_event = _make_adk_event(func_calls=[fc], partial=True)

    events = await _collect_events(translator, adk_event)
    types = _event_types(events)

    assert "TOOL_CALL_START" not in types
    assert "TOOL_CALL_ARGS" not in types


@pytest.mark.asyncio
async def test_streaming_fc_special_chars_escaped():
    """Special characters in partial_args are properly JSON-escaped in deltas."""
    translator = EventTranslator(streaming_function_call_arguments=True)

    # First chunk
    fc1 = _make_func_call(name="write_document", will_continue=True, fc_id="adk-1")
    await _collect_events(translator, _make_adk_event(func_calls=[fc1], partial=True))

    # Continuation with special chars
    pa = _make_partial_arg("$.document", 'He said "hello"\nNew line')
    fc2 = _make_func_call(partial_args=[pa], will_continue=True, fc_id="adk-2")
    events = await _collect_events(translator, _make_adk_event(func_calls=[fc2], partial=True))

    # End
    fc_end = _make_func_call(fc_id="adk-3")
    end_events = await _collect_events(translator, _make_adk_event(func_calls=[fc_end], partial=True))

    # Concatenate all args deltas and verify valid JSON
    all_events = events + end_events
    args_deltas = [e.delta for e in all_events if "TOOL_CALL_ARGS" in str(e.type)]
    full_json = "".join(args_deltas)
    parsed = json.loads(full_json)
    assert parsed == {"document": 'He said "hello"\nNew line'}


@pytest.mark.asyncio
async def test_streaming_fc_lro_skipped():
    """LRO function calls in partial events are skipped by streaming detection."""
    translator = EventTranslator(streaming_function_call_arguments=True)

    fc = _make_func_call(name="write_document", will_continue=True, fc_id="lro-1")
    adk_event = _make_adk_event(func_calls=[fc], partial=True, lro_ids=["lro-1"])

    events = await _collect_events(translator, adk_event)
    types = _event_types(events)

    assert "TOOL_CALL_START" not in types


@pytest.mark.asyncio
async def test_streaming_fc_deferred_end_for_stream_tool_call():
    """stream_tool_call=True defers TOOL_CALL_END."""
    translator = EventTranslator(
        streaming_function_call_arguments=True,
        predict_state=[
            PredictStateMapping(
                state_key="document",
                tool="write_document",
                tool_argument="document",
                stream_tool_call=True,
            )
        ],
    )

    # First chunk
    fc1 = _make_func_call(name="write_document", will_continue=True, fc_id="adk-1")
    await _collect_events(translator, _make_adk_event(func_calls=[fc1], partial=True))

    # End marker
    fc_end = _make_func_call(fc_id="adk-2")
    events = await _collect_events(translator, _make_adk_event(func_calls=[fc_end], partial=True))
    types = _event_types(events)

    # TOOL_CALL_END should NOT be emitted (deferred)
    assert "TOOL_CALL_END" not in types


# ============================================================================
# Real google.genai PartialArg + ADK StreamingResponseAggregator tests
# ============================================================================


@pytest.mark.asyncio
async def test_streaming_fc_nested_paths_primitives_containers_and_final_chunk_args():
    """Nested JSONPaths, bool/number/null scalars, empty containers, and final-chunk partial_args reconstruct valid JSON matching ADK."""
    from google.adk.events import Event
    from google.adk.utils.streaming_utils import StreamingResponseAggregator
    from google.genai import types

    chunks = [
        types.GenerateContentResponse(
            candidates=[
                types.Candidate(
                    content=types.Content(
                        role="model",
                        parts=[
                            types.Part(
                                function_call=types.FunctionCall(
                                    name="submit_order",
                                    will_continue=True,
                                    partial_args=[
                                        types.PartialArg(
                                            json_path="$.customer.name",
                                            string_value="Ali",
                                            will_continue=True,
                                        )
                                    ],
                                )
                            )
                        ],
                    )
                )
            ]
        ),
        types.GenerateContentResponse(
            candidates=[
                types.Candidate(
                    content=types.Content(
                        role="model",
                        parts=[
                            types.Part(
                                function_call=types.FunctionCall(
                                    will_continue=True,
                                    partial_args=[
                                        types.PartialArg(
                                            json_path="$.customer.name",
                                            string_value="ce",
                                            will_continue=False,
                                        ),
                                        types.PartialArg(json_path="$.items[0].qty", number_value=0),
                                        types.PartialArg(json_path="$.rush", bool_value=False),
                                        types.PartialArg(json_path="$.tags[]"),
                                        types.PartialArg(json_path="$.meta{}"),
                                    ],
                                )
                            )
                        ],
                    )
                )
            ]
        ),
        types.GenerateContentResponse(
            candidates=[
                types.Candidate(
                    content=types.Content(
                        role="model",
                        parts=[
                            types.Part(
                                function_call=types.FunctionCall(
                                    will_continue=False,
                                    partial_args=[
                                        types.PartialArg(json_path="$.coupon", null_value="NULL_VALUE"),
                                        types.PartialArg(
                                            json_path="$.note",
                                            string_value="leave at door",
                                            will_continue=False,
                                        ),
                                    ],
                                )
                            )
                        ],
                    ),
                    finish_reason=types.FinishReason.STOP,
                )
            ]
        ),
    ]

    agg = StreamingResponseAggregator()
    adk_events = []
    for ch in chunks:
        async for resp in agg.process_response(ch):
            adk_events.append(Event(author="agent", content=resp.content, partial=bool(resp.partial)))
    final_resp = agg.close()
    if final_resp:
        adk_events.append(Event(author="agent", content=final_resp.content, partial=False))

    expected_args = {
        "customer": {"name": "Alice"},
        "items": [{"qty": 0}],
        "rush": False,
        "tags": [],
        "meta": {},
        "coupon": None,
        "note": "leave at door",
    }
    translator = EventTranslator(streaming_function_call_arguments=True)
    agui_events = []
    for ev in adk_events:
        agui_events.extend(await _collect_events(translator, ev))

    types_out = _event_types(agui_events)
    assert types_out.count("TOOL_CALL_START") == 1
    assert types_out.count("TOOL_CALL_END") == 1
    concatenated = "".join(
        e.delta for e in agui_events if "TOOL_CALL_ARGS" in str(e.type)
    )
    assert json.loads(concatenated) == expected_args


@pytest.mark.asyncio
async def test_streaming_fc_out_of_order_sparse_array_indices():
    """Out-of-order array indices ($.items[1] before $.items[0]) hold back unset slots until filled."""
    from google.adk.events import Event
    from google.genai import types

    translator = EventTranslator(streaming_function_call_arguments=True)
    ev1 = Event(
        author="agent",
        partial=True,
        content=types.Content(
            role="model",
            parts=[
                types.Part(
                    function_call=types.FunctionCall(
                        name="batch_op",
                        will_continue=True,
                        partial_args=[
                            types.PartialArg(
                                json_path="$.items[1]",
                                string_value="second",
                                will_continue=False,
                            )
                        ],
                    )
                )
            ],
        ),
    )
    ev2 = Event(
        author="agent",
        partial=True,
        content=types.Content(
            role="model",
            parts=[
                types.Part(
                    function_call=types.FunctionCall(
                        will_continue=False,
                        partial_args=[
                            types.PartialArg(
                                json_path="$.items[0]",
                                string_value="first",
                                will_continue=False,
                            )
                        ],
                    )
                )
            ],
        ),
    )

    events = await _collect_events(translator, ev1)
    events += await _collect_events(translator, ev2)
    concatenated = "".join(e.delta for e in events if "TOOL_CALL_ARGS" in str(e.type))
    assert json.loads(concatenated) == {"items": ["first", "second"]}


@pytest.mark.asyncio
async def test_streaming_fc_sparse_array_multichunk_string_before_unset_slot():
    """Multi-chunk string at an index ahead of an unset slot keeps its quote open across continuations."""
    from google.adk.events import Event
    from google.genai import types

    translator = EventTranslator(streaming_function_call_arguments=True)
    frames = [
        types.FunctionCall(
            name="batch_op",
            will_continue=True,
            partial_args=[
                types.PartialArg(json_path="$.items[2]", string_value="third", will_continue=False)
            ],
        ),
        types.FunctionCall(
            will_continue=True,
            partial_args=[
                types.PartialArg(json_path="$.items[0]", string_value="fir", will_continue=True)
            ],
        ),
        types.FunctionCall(
            will_continue=True,
            partial_args=[
                types.PartialArg(json_path="$.items[0]", string_value="st", will_continue=False)
            ],
        ),
        types.FunctionCall(
            will_continue=False,
            partial_args=[
                types.PartialArg(json_path="$.items[1]", string_value="second", will_continue=False)
            ],
        ),
    ]
    events = []
    for fc in frames:
        ev = Event(
            author="agent",
            partial=True,
            content=types.Content(role="model", parts=[types.Part(function_call=fc)]),
        )
        events.extend(await _collect_events(translator, ev))

    concatenated = "".join(e.delta for e in events if "TOOL_CALL_ARGS" in str(e.type))
    assert json.loads(concatenated) == {"items": ["first", "second", "third"]}


@pytest.mark.asyncio
async def test_streaming_fc_same_name_parallel_confirmed_call_not_swallowed():
    """One streamed call suppresses only one matching confirmed call, preserving a second same-name call."""
    from google.adk.events import Event
    from google.genai import types

    translator = EventTranslator(streaming_function_call_arguments=True)
    stream_start = Event(
        author="agent",
        partial=True,
        content=types.Content(
            role="model",
            parts=[
                types.Part(
                    function_call=types.FunctionCall(
                        id="adk-s1",
                        name="lookup",
                        will_continue=True,
                        partial_args=[
                            types.PartialArg(json_path="$.q", string_value="alpha", will_continue=False)
                        ],
                    )
                )
            ],
        ),
    )
    stream_end = Event(
        author="agent",
        partial=True,
        content=types.Content(
            role="model",
            parts=[types.Part(function_call=types.FunctionCall(id="adk-s1-end", will_continue=False))],
        ),
    )
    confirmed = Event(
        author="agent",
        partial=False,
        content=types.Content(
            role="model",
            parts=[
                types.Part(function_call=types.FunctionCall(id="conf-1", name="lookup", args={"q": "alpha"})),
                types.Part(function_call=types.FunctionCall(id="conf-2", name="lookup", args={"q": "beta"})),
            ],
        ),
    )

    for parts in (confirmed.content.parts, list(reversed(confirmed.content.parts))):
        translator.reset()
        replay = confirmed.model_copy(update={
            "content": types.Content(role="model", parts=parts),
        })
        events = []
        for src in (stream_start, stream_end, replay):
            events.extend(await _collect_events(translator, src))

        starts = [e for e in events if e.type == EventType.TOOL_CALL_START]
        assert len(starts) == 2
        args_by_id = {
            start.tool_call_id: json.loads("".join(
                e.delta for e in events
                if e.type == EventType.TOOL_CALL_ARGS and e.tool_call_id == start.tool_call_id
            ))["q"]
            for start in starts
        }
        reply = Event(
            author="agent",
            partial=False,
            content=types.Content(parts=[
                types.Part(function_response=types.FunctionResponse(
                    id=call_id, name="lookup", response={"reply": value}
                ))
                for call_id, value in [("conf-1", "alpha"), ("conf-2", "beta")]
            ]),
        )
        results = await _collect_events(translator, reply)
        assert sorted(
            (args_by_id[e.tool_call_id], json.loads(e.content)["reply"])
            for e in results if e.type == EventType.TOOL_CALL_RESULT
        ) == [("alpha", "alpha"), ("beta", "beta")]


@pytest.mark.asyncio
async def test_streaming_fc_unicode_keys_and_literal_sentinel_like_strings():
    """Unicode property names ($.café) and arbitrary user strings are preserved verbatim."""
    from google.adk.events import Event
    from google.genai import types

    translator = EventTranslator(streaming_function_call_arguments=True)
    ev1 = Event(
        author="agent",
        partial=True,
        content=types.Content(
            role="model",
            parts=[
                types.Part(
                    function_call=types.FunctionCall(
                        name="search_menu",
                        will_continue=True,
                        partial_args=[
                            types.PartialArg(
                                json_path="$.café",
                                string_value="crème",
                                will_continue=False,
                            ),
                            types.PartialArg(
                                json_path="$.q",
                                string_value="__agui_unset_fc_array_slot__",
                                will_continue=False,
                            ),
                        ],
                    )
                )
            ],
        ),
    )
    ev2 = Event(
        author="agent",
        partial=True,
        content=types.Content(
            role="model",
            parts=[types.Part(function_call=types.FunctionCall(will_continue=False))],
        ),
    )

    events = await _collect_events(translator, ev1)
    events += await _collect_events(translator, ev2)
    concatenated = "".join(e.delta for e in events if "TOOL_CALL_ARGS" in str(e.type))
    assert json.loads(concatenated) == {
        "café": "crème",
        "q": "__agui_unset_fc_array_slot__",
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("split", [False, True])
@pytest.mark.parametrize("first_will_continue", [True, None])
async def test_streaming_fc_resumes_string_after_sibling(split, first_will_continue):
    from google.adk.events import Event
    from google.adk.utils.streaming_utils import StreamingResponseAggregator
    from google.genai import types

    translator = EventTranslator(streaming_function_call_arguments=True)
    args = [
        types.PartialArg(json_path="$.a", string_value="x", will_continue=first_will_continue),
        types.PartialArg(json_path="$.b", string_value="y", will_continue=False),
        types.PartialArg(json_path="$.a", string_value="z", will_continue=False),
    ]
    frames = [[arg] for arg in args] if split else [args]
    agg = StreamingResponseAggregator()
    adk_events = []
    for i, frame in enumerate(frames):
        is_last = i == len(frames) - 1
        resp = types.GenerateContentResponse(
            candidates=[
                types.Candidate(
                    content=types.Content(
                        role="model",
                        parts=[
                            types.Part(
                                function_call=types.FunctionCall(
                                    name="lookup" if i == 0 else None,
                                    partial_args=frame,
                                    will_continue=not is_last,
                                )
                            )
                        ],
                    ),
                    finish_reason=types.FinishReason.STOP if is_last else None,
                )
            ]
        )
        async for llm_resp in agg.process_response(resp):
            adk_events.append(
                Event(author="agent", content=llm_resp.content, partial=bool(llm_resp.partial))
            )
    final_resp = agg.close()
    if final_resp:
        adk_events.append(Event(author="agent", content=final_resp.content, partial=False))

    events = []
    for event in adk_events:
        events.extend(await _collect_events(translator, event))

    assert _event_types(events).count("TOOL_CALL_START") == 1
    assert _event_types(events).count("TOOL_CALL_END") == 1
    payload = "".join(e.delta for e in events if e.type == EventType.TOOL_CALL_ARGS)
    assert json.loads(payload) == {"a": "xz", "b": "y"}


@pytest.mark.asyncio
@pytest.mark.parametrize("marker", ["", None])
async def test_terminator_unblocks_next_string(marker):
    from google.genai import types

    translator = EventTranslator(streaming_function_call_arguments=True)
    args = [
        types.PartialArg(json_path="$.title", string_value="T", will_continue=True),
        types.PartialArg(json_path="$.title", string_value=marker),
        types.PartialArg(json_path="$.document", string_value="A", will_continue=True),
        types.PartialArg(json_path="$.document", string_value="B", will_continue=True),
        types.PartialArg(json_path="$.document", string_value="C", will_continue=False),
    ]
    payload = ""
    for i, arg in enumerate(args):
        last = i == len(args) - 1
        if last:
            assert "AB" in payload
        fc = types.FunctionCall(
            name="write" if i == 0 else None, partial_args=[arg], will_continue=not last
        )
        events = await _collect_events(translator, _make_adk_event([fc], partial=True))
        payload += "".join(e.delta for e in events if e.type == EventType.TOOL_CALL_ARGS)
    assert json.loads(payload) == {"title": "T", "document": "ABC"}


@pytest.mark.asyncio
@pytest.mark.parametrize("split", [False, True])
@pytest.mark.parametrize("shape", ["nested_object", "array_element"])
async def test_streaming_fc_returns_to_earlier_object_or_array_element(split, shape):
    """Returning to an earlier object (a.x -> b -> a.y) or array element (items[0].a -> items[1].a -> items[0].b) keeps ancestors open."""
    from google.adk.events import Event
    from google.adk.utils.streaming_utils import StreamingResponseAggregator
    from google.genai import types

    if shape == "nested_object":
        args = [
            types.PartialArg(json_path="$.a.x", string_value="1", will_continue=False),
            types.PartialArg(json_path="$.b", string_value="2", will_continue=False),
            types.PartialArg(json_path="$.a.y", string_value="3", will_continue=False),
        ]
        expected = {"a": {"x": "1", "y": "3"}, "b": "2"}
    else:
        args = [
            types.PartialArg(json_path="$.items[0].a", string_value="1", will_continue=False),
            types.PartialArg(json_path="$.items[1].a", string_value="2", will_continue=False),
            types.PartialArg(json_path="$.items[0].b", string_value="3", will_continue=False),
        ]
        expected = {"items": [{"a": "1", "b": "3"}, {"a": "2"}]}

    frames = [[arg] for arg in args] if split else [args]
    agg = StreamingResponseAggregator()
    adk_events = []
    for i, frame in enumerate(frames):
        is_last = i == len(frames) - 1
        resp = types.GenerateContentResponse(
            candidates=[
                types.Candidate(
                    content=types.Content(
                        role="model",
                        parts=[
                            types.Part(
                                function_call=types.FunctionCall(
                                    name="update_record" if i == 0 else None,
                                    partial_args=frame,
                                    will_continue=not is_last,
                                )
                            )
                        ],
                    ),
                    finish_reason=types.FinishReason.STOP if is_last else None,
                )
            ]
        )
        async for llm_resp in agg.process_response(resp):
            adk_events.append(
                Event(author="agent", content=llm_resp.content, partial=bool(llm_resp.partial))
            )
    final_resp = agg.close()
    if final_resp:
        adk_events.append(Event(author="agent", content=final_resp.content, partial=False))

    translator = EventTranslator(streaming_function_call_arguments=True)
    events = []
    for ev in adk_events:
        events.extend(await _collect_events(translator, ev))

    assert _event_types(events).count("TOOL_CALL_START") == 1
    assert _event_types(events).count("TOOL_CALL_END") == 1
    payload = "".join(e.delta for e in events if e.type == EventType.TOOL_CALL_ARGS)
    assert json.loads(payload) == expected


@pytest.mark.asyncio
async def test_streaming_fc_ordinary_then_streamed_same_name_through_aggregator():
    """Ordinary lookup('beta') followed by streamed lookup('alpha') confirms and routes both without misbinding."""
    from google.adk.events import Event
    from google.adk.utils.streaming_utils import StreamingResponseAggregator
    from google.genai import types

    agg = StreamingResponseAggregator()
    adk_events = []
    chunks = [
        types.GenerateContentResponse(
            candidates=[
                types.Candidate(
                    content=types.Content(
                        role="model",
                        parts=[
                            types.Part(
                                function_call=types.FunctionCall(
                                    id="id-beta",
                                    name="lookup",
                                    args={"q": "beta"},
                                )
                            )
                        ],
                    )
                )
            ]
        ),
        types.GenerateContentResponse(
            candidates=[
                types.Candidate(
                    content=types.Content(
                        role="model",
                        parts=[
                            types.Part(
                                function_call=types.FunctionCall(
                                    id="id-alpha",
                                    name="lookup",
                                    will_continue=False,
                                    partial_args=[
                                        types.PartialArg(
                                            json_path="$.q",
                                            string_value="alpha",
                                            will_continue=False,
                                        )
                                    ],
                                )
                            )
                        ],
                    ),
                    finish_reason=types.FinishReason.STOP,
                )
            ]
        ),
    ]
    for ch in chunks:
        async for llm_resp in agg.process_response(ch):
            adk_events.append(
                Event(author="agent", content=llm_resp.content, partial=bool(llm_resp.partial))
            )
    final_resp = agg.close()
    if final_resp:
        adk_events.append(Event(author="agent", content=final_resp.content, partial=False))

    translator = EventTranslator(streaming_function_call_arguments=True)
    events = []
    for ev in adk_events:
        events.extend(await _collect_events(translator, ev))

    starts = [e for e in events if e.type == EventType.TOOL_CALL_START]
    ends = [e for e in events if e.type == EventType.TOOL_CALL_END]
    assert len(starts) == 2
    assert len(ends) == 2
    args_by_id = {
        s.tool_call_id: json.loads(
            "".join(
                e.delta
                for e in events
                if e.type == EventType.TOOL_CALL_ARGS and e.tool_call_id == s.tool_call_id
            )
        )["q"]
        for s in starts
    }
    assert sorted(args_by_id.values()) == ["alpha", "beta"]

    reply = Event(
        author="agent",
        partial=False,
        content=types.Content(
            parts=[
                types.Part(
                    function_response=types.FunctionResponse(
                        id="id-beta", name="lookup", response={"reply": "beta"}
                    )
                ),
                types.Part(
                    function_response=types.FunctionResponse(
                        id="id-alpha", name="lookup", response={"reply": "alpha"}
                    )
                ),
            ]
        ),
    )
    results = await _collect_events(translator, reply)
    assert sorted(
        (args_by_id[e.tool_call_id], json.loads(e.content)["reply"])
        for e in results
        if e.type == EventType.TOOL_CALL_RESULT
    ) == [("alpha", "alpha"), ("beta", "beta")]


@pytest.mark.asyncio
@pytest.mark.parametrize("middle", ["other", "lookup"])
async def test_ordinary_call_separates_streams(middle):
    from google.adk.events import Event
    from google.genai import types

    translator = EventTranslator(streaming_function_call_arguments=True)
    events = []
    for fc, sig in (
        (
            types.FunctionCall(
                id="s",
                name="lookup",
                will_continue=True,
                partial_args=[types.PartialArg(json_path="$.q", string_value="a")],
            ),
            b"sig-s",
        ),
        (
            types.FunctionCall(id="o", name=middle, args={"q": "b"}),
            b"sig-o",
        ),
        (
            types.FunctionCall(
                id="s2",
                name="lookup",
                will_continue=False,
                partial_args=[types.PartialArg(json_path="$.q", string_value="c")],
            ),
            b"sig-s2",
        ),
    ):
        ev = Event(
            author="agent",
            partial=True,
            content=types.Content(
                role="model",
                parts=[types.Part(function_call=fc, thought_signature=sig)],
            ),
        )
        events.extend(await _collect_events(translator, ev))

    confirmed_parts = [
        types.Part(
            function_call=types.FunctionCall(id=key, name=name, args={"q": q}),
            thought_signature=sig,
        )
        for name, q, key, sig in [
            ("lookup", "a", "s", b"sig-s"),
            (middle, "b", "o", b"sig-o"),
            ("lookup", "c", "s2", b"sig-s2"),
        ]
    ]
    events.extend(
        await _collect_events(
            translator,
            Event(
                author="agent",
                partial=False,
                content=types.Content(role="model", parts=confirmed_parts),
            ),
        )
    )
    reply_parts = [
        types.Part(
            function_response=types.FunctionResponse(id=key, name=name, response={"q": q})
        )
        for name, q, key in [("lookup", "a", "s"), (middle, "b", "o"), ("lookup", "c", "s2")]
    ]
    events.extend(
        await _collect_events(
            translator,
            Event(
                author="agent",
                partial=False,
                content=types.Content(parts=reply_parts),
            ),
        )
    )

    ids = [e.tool_call_id for e in events if e.type == EventType.TOOL_CALL_START]
    assert len(set(ids)) == len(ids) == 3
    assert ids[-1] == "o"
    assert [e.tool_call_id for e in events if e.type == EventType.TOOL_CALL_END] == ids
    assert [
        json.loads(
            "".join(
                e.delta
                for e in events
                if e.type == EventType.TOOL_CALL_ARGS and e.tool_call_id == key
            )
        )
        for key in ids
    ] == [{"q": "a"}, {"q": "c"}, {"q": "b"}]
    sigs = [e.entity_id for e in events if e.type == EventType.REASONING_ENCRYPTED_VALUE]
    results = [e.tool_call_id for e in events if e.type == EventType.TOOL_CALL_RESULT]
    assert sigs == [ids[0], ids[2], ids[1]]
    assert results == [ids[0], ids[2], ids[1]]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "named, neighbor",
    [
        (False, None), (True, None),
        (False, "before"), (True, "before"),
        (False, "after"), (True, "after"),
        (False, "shared_id"),
    ],
)
async def test_ordinary_between_chunks_matches_aggregate(named, neighbor):
    from google.adk.events import Event
    from google.adk.utils.streaming_utils import StreamingResponseAggregator
    from google.genai import types

    def chunk(name, key, text, more):
        arg = types.PartialArg(json_path="$.q", string_value=text, will_continue=more)
        return types.FunctionCall(name=name, id=key, partial_args=[arg], will_continue=more)

    calls = [
        chunk("lookup", "s", "a", True),
        types.FunctionCall(name="other", id="o", args={"q": "b"}),
        chunk("lookup" if named else None, "s2" if named else None, "c", False),
    ]
    if neighbor == "before":
        calls.insert(0, chunk("lookup", "z", "z", False))
    elif neighbor == "after":
        calls.append(chunk("third", "d", "d", False))
    elif neighbor == "shared_id":
        calls[-1].id = "s"
    agg = StreamingResponseAggregator()
    translator = EventTranslator(streaming_function_call_arguments=True)
    events, confirmed = [], []

    async def consume(response):
        ev = Event(author="agent", partial=bool(response.partial), content=response.content)
        if not ev.partial:
            confirmed.extend(ev.get_function_calls())
        events.extend(await _collect_events(translator, ev))

    for i, call in enumerate(calls):
        part = types.Part(function_call=call, thought_signature=f"sig{i}".encode())
        candidate = types.Candidate(
            content=types.Content(role="model", parts=[part]),
            finish_reason=types.FinishReason.STOP if i == len(calls) - 1 else None,
        )
        chunk_response = types.GenerateContentResponse(candidates=[candidate])
        async for response in agg.process_response(chunk_response):
            await consume(response)
    final = agg.close()
    if final:
        await consume(final)

    ids = [e.tool_call_id for e in events if e.type == EventType.TOOL_CALL_START]
    assert len(set(ids)) == len(ids) == len(confirmed)
    assert [e.tool_call_id for e in events if e.type == EventType.TOOL_CALL_END] == ids
    payloads = {
        key: json.loads(
            "".join(
                e.delta
                for e in events
                if e.type == EventType.TOOL_CALL_ARGS and e.tool_call_id == key
            )
        )
        for key in ids
    }
    replies = [
        types.Part(
            function_response=types.FunctionResponse(
                id=fc.id,
                name=fc.name,
                response={"ok": True},
            )
        )
        for fc in confirmed
    ]
    reply = Event(author="agent", partial=False, content=types.Content(parts=replies))
    results = await _collect_events(translator, reply)
    targets = [e.tool_call_id for e in results if e.type == EventType.TOOL_CALL_RESULT]
    assert [e.entity_id for e in events if e.type == EventType.REASONING_ENCRYPTED_VALUE] == targets
    assert [payloads[key] for key in targets] == [fc.args for fc in confirmed]


@pytest.mark.asyncio
async def test_empty_marker_keeps_stream_id():
    from google.adk.events import Event
    from google.genai import types

    translator = EventTranslator(streaming_function_call_arguments=True)
    arg = types.PartialArg(json_path="$.q", string_value="a", will_continue=True)
    start = types.FunctionCall(id="s", name="lookup", partial_args=[arg], will_continue=True)
    marker = types.FunctionCall(id="s", name="lookup", args={})
    final = types.FunctionCall(id="s", name="lookup", args={"q": "a"})
    reply = types.FunctionResponse(id="s", name="lookup", response={"ok": True})
    events = []
    for partial, part in [
        (True, types.Part(function_call=start)),
        (True, types.Part(function_call=marker)),
        (False, types.Part(function_call=final, thought_signature=b"sig")),
        (False, types.Part(function_response=reply)),
    ]:
        event = Event(author="agent", partial=partial, content=types.Content(parts=[part]))
        events.extend(await _collect_events(translator, event))

    key, = [e.tool_call_id for e in events if e.type == EventType.TOOL_CALL_START]
    assert [e.tool_call_id for e in events if e.type == EventType.TOOL_CALL_END] == [key]
    payload = "".join(e.delta for e in events if e.type == EventType.TOOL_CALL_ARGS)
    assert json.loads(payload) == {"q": "a"}
    assert [e.entity_id for e in events if e.type == EventType.REASONING_ENCRYPTED_VALUE] == [key]
    assert [e.tool_call_id for e in events if e.type == EventType.TOOL_CALL_RESULT] == [key]


@pytest.mark.asyncio
async def test_empty_ordinary_call_excluded_from_stream_ids():
    """An ordinary call with empty args={} arriving while a stream is open keeps its own ID and does not hijack the stream."""
    from google.adk.events import Event
    from google.genai import types

    translator = EventTranslator(streaming_function_call_arguments=True)
    events = []
    for part in (
        types.Part(
            function_call=types.FunctionCall(
                id="s",
                name="lookup",
                will_continue=True,
                partial_args=[types.PartialArg(json_path="$.q", string_value="a")],
            ),
            thought_signature=b"sig-s",
        ),
        types.Part(
            function_call=types.FunctionCall(id="o", name="lookup", args={}),
            thought_signature=b"sig-o",
        ),
    ):
        events.extend(
            await _collect_events(
                translator,
                Event(author="agent", partial=True, content=types.Content(role="model", parts=[part])),
            )
        )

    # ADK 1.28.1 / 1.35.0 confirms o({}) ahead of s({"q": "a"}) on close.
    confirmed = Event(
        author="agent",
        partial=False,
        content=types.Content(
            role="model",
            parts=[
                types.Part(
                    function_call=types.FunctionCall(id="o", name="lookup", args={}),
                    thought_signature=b"sig-o",
                ),
                types.Part(
                    function_call=types.FunctionCall(id="s", name="lookup", args={"q": "a"}),
                    thought_signature=b"sig-s",
                ),
            ],
        ),
    )
    events.extend(await _collect_events(translator, confirmed))
    replies = Event(
        author="agent",
        partial=False,
        content=types.Content(
            parts=[
                types.Part(
                    function_response=types.FunctionResponse(id="o", name="lookup", response={"which": "o"})
                ),
                types.Part(
                    function_response=types.FunctionResponse(id="s", name="lookup", response={"which": "s"})
                ),
            ]
        ),
    )
    events.extend(await _collect_events(translator, replies))

    starts = [e for e in events if e.type == EventType.TOOL_CALL_START]
    ends = [e for e in events if e.type == EventType.TOOL_CALL_END]
    assert len(starts) == len(ends) == 2
    stream_start_id, ordinary_start_id = starts[0].tool_call_id, starts[1].tool_call_id
    assert ordinary_start_id == "o"
    assert stream_start_id != "o"
    s_payload = "".join(
        e.delta for e in events if e.type == EventType.TOOL_CALL_ARGS and e.tool_call_id == stream_start_id
    )
    o_payload = "".join(
        e.delta for e in events if e.type == EventType.TOOL_CALL_ARGS and e.tool_call_id == "o"
    )
    assert json.loads(s_payload) == {"q": "a"}
    assert o_payload == ""
    sigs = [e for e in events if e.type == EventType.REASONING_ENCRYPTED_VALUE]
    results = [e for e in events if e.type == EventType.TOOL_CALL_RESULT]
    assert [s.entity_id for s in sigs] == ["o", stream_start_id]
    assert [(r.tool_call_id, json.loads(r.content)["which"]) for r in results] == [
        ("o", "o"),
        (stream_start_id, "s"),
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("reverse_confirm", [False, True])
async def test_overlapping_compatible_snapshots_reserve_unique_match(reverse_confirm):
    """Augmenting-path matching reserves {q:'a'} for c1 even when c2={q:'a', detail:'d', extra:2} confirms first."""
    from google.adk.events import Event
    from google.genai import types

    translator = EventTranslator(streaming_function_call_arguments=True)
    events = []
    for fc_id, p_args in (
        ("s1", [types.PartialArg(json_path="$.q", string_value="a", will_continue=False)]),
        (
            "s2",
            [
                types.PartialArg(json_path="$.q", string_value="a", will_continue=False),
                types.PartialArg(json_path="$.detail", string_value="d", will_continue=False),
            ],
        ),
    ):
        ev = Event(
            author="agent",
            partial=True,
            content=types.Content(
                role="model",
                parts=[
                    types.Part(
                        function_call=types.FunctionCall(
                            id=fc_id,
                            name="lookup",
                            will_continue=False,
                            partial_args=p_args,
                        )
                    )
                ],
            ),
        )
        events.extend(await _collect_events(translator, ev))

    c1_part = types.Part(
        function_call=types.FunctionCall(id="c1", name="lookup", args={"q": "a", "extra": 1}),
        thought_signature=b"sig-1",
    )
    c2_part = types.Part(
        function_call=types.FunctionCall(
            id="c2", name="lookup", args={"q": "a", "detail": "d", "extra": 2}
        ),
        thought_signature=b"sig-2",
    )
    confirm_parts = [c2_part, c1_part] if reverse_confirm else [c1_part, c2_part]
    events.extend(
        await _collect_events(
            translator,
            Event(
                author="agent",
                partial=False,
                content=types.Content(role="model", parts=confirm_parts),
            ),
        )
    )
    events.extend(
        await _collect_events(
            translator,
            Event(
                author="agent",
                partial=False,
                content=types.Content(
                    parts=[
                        types.Part(
                            function_response=types.FunctionResponse(
                                id="c1", name="lookup", response={"which": 1}
                            )
                        ),
                        types.Part(
                            function_response=types.FunctionResponse(
                                id="c2", name="lookup", response={"which": 2}
                            )
                        ),
                    ]
                ),
            ),
        )
    )

    starts = [e for e in events if e.type == EventType.TOOL_CALL_START]
    ends = [e for e in events if e.type == EventType.TOOL_CALL_END]
    assert len(starts) == len(ends) == 2
    sigs = {
        bytes(e.encrypted_value) if isinstance(e.encrypted_value, (bytes, bytearray)) else e.encrypted_value: e.entity_id
        for e in events
        if e.type == EventType.REASONING_ENCRYPTED_VALUE
    }
    assert len(sigs) == 2
    sig_events = [e for e in events if e.type == EventType.REASONING_ENCRYPTED_VALUE]
    expected_sig_targets = (
        [starts[1].tool_call_id, starts[0].tool_call_id]
        if reverse_confirm
        else [starts[0].tool_call_id, starts[1].tool_call_id]
    )
    assert [e.entity_id for e in sig_events] == expected_sig_targets
    results = [e for e in events if e.type == EventType.TOOL_CALL_RESULT]
    assert [(r.tool_call_id, json.loads(r.content)["which"]) for r in results] == [
        (starts[0].tool_call_id, 1),
        (starts[1].tool_call_id, 2),
    ]


@pytest.mark.asyncio
async def test_streaming_fc_unmatched_entry_expires_with_originating_response():
    """A streamed call whose originating non-partial response omits confirmation cannot swallow a later response's call."""
    from google.adk.events import Event
    from google.genai import types

    translator = EventTranslator(streaming_function_call_arguments=True)
    partial_ev = Event(
        author="agent",
        partial=True,
        content=types.Content(
            role="model",
            parts=[
                types.Part(
                    function_call=types.FunctionCall(
                        id="turn1-stream",
                        name="lookup",
                        will_continue=False,
                        partial_args=[
                            types.PartialArg(json_path="$.q", string_value="alpha", will_continue=False)
                        ],
                    )
                )
            ],
        ),
    )
    turn1_final_without_fc = Event(
        author="agent",
        partial=False,
        turn_complete=True,
        content=types.Content(role="model", parts=[types.Part.from_text(text="cancelled")]),
    )
    turn2_confirmed_fc = Event(
        author="agent",
        partial=False,
        content=types.Content(
            role="model",
            parts=[
                types.Part(
                    function_call=types.FunctionCall(id="turn2-fc", name="lookup", args={"q": "alpha"})
                )
            ],
        ),
    )

    await _collect_events(translator, partial_ev)
    await _collect_events(translator, turn1_final_without_fc)
    turn2_events = await _collect_events(translator, turn2_confirmed_fc)

    turn2_starts = [e for e in turn2_events if e.type == EventType.TOOL_CALL_START]
    assert len(turn2_starts) == 1
    assert turn2_starts[0].tool_call_id == "turn2-fc"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "partial_args, expected",
    [
        (
            [("$.customer['name']", "Alice"), ("$.ok", True)],
            {"customer": {"name": "Alice"}, "ok": True},
        ),
        (
            [("$['customer']['name']", "Bob")],
            {"customer": {"name": "Bob"}},
        ),
        (
            [("""$.customer["O'Brien"]""", "x"), ("$.ok", True)],
            {"customer": {"O'Brien": "x"}, "ok": True},
        ),
        ([("$['']", "x")], {"": "x"}),
        ([(r"$['O\'Reilly']", "x")], {"O'Reilly": "x"}),
        ([(r"$['a\\b']", "x")], {"a\\b": "x"}),
        ([(r"$['a\nb']", "x")], {"a\nb": "x"}),
        ([(r'$["a\"b"]', "x")], {'a"b': "x"}),
    ],
)
async def test_streaming_fc_quoted_json_path_selectors(partial_args, expected):
    """Bracket-quoted root and nested property selectors reconstruct matching literal objects."""
    from google.adk.events import Event
    from google.adk.utils.streaming_utils import StreamingResponseAggregator
    from google.genai import types

    built_args = [
        types.PartialArg(json_path=p, bool_value=v, will_continue=False)
        if isinstance(v, bool)
        else types.PartialArg(json_path=p, string_value=v, will_continue=False)
        for p, v in partial_args
    ]
    resp = types.GenerateContentResponse(
        candidates=[
            types.Candidate(
                content=types.Content(
                    role="model",
                    parts=[
                        types.Part(
                            function_call=types.FunctionCall(
                                name="save_customer",
                                partial_args=built_args,
                                will_continue=False,
                            )
                        )
                    ],
                ),
                finish_reason=types.FinishReason.STOP,
            )
        ]
    )
    agg = StreamingResponseAggregator()
    adk_events = []
    async for llm_resp in agg.process_response(resp):
        adk_events.append(
            Event(author="agent", content=llm_resp.content, partial=bool(llm_resp.partial))
        )
    final_resp = agg.close()
    if final_resp:
        adk_events.append(Event(author="agent", content=final_resp.content, partial=False))

    translator = EventTranslator(streaming_function_call_arguments=True)
    events = []
    for ev in adk_events:
        events.extend(await _collect_events(translator, ev))

    assert _event_types(events).count("TOOL_CALL_START") == 1
    assert _event_types(events).count("TOOL_CALL_END") == 1
    payload = "".join(e.delta for e in events if e.type == EventType.TOOL_CALL_ARGS)
    assert json.loads(payload) == expected


@pytest.mark.asyncio
async def test_streaming_fc_signed_part_remaps_thought_signature_and_result():
    """A signed streamed function call remaps REASONING_ENCRYPTED_VALUE.entity_id and TOOL_CALL_RESULT.tool_call_id to START's ID."""
    from google.adk.events import Event
    from google.adk.utils.streaming_utils import StreamingResponseAggregator
    from google.genai import types

    resp = types.GenerateContentResponse(
        candidates=[
            types.Candidate(
                content=types.Content(
                    role="model",
                    parts=[
                        types.Part(
                            function_call=types.FunctionCall(
                                id="A",
                                name="lookup",
                                partial_args=[
                                    types.PartialArg(
                                        json_path="$.q",
                                        string_value="paris",
                                        will_continue=False,
                                    )
                                ],
                                will_continue=False,
                            ),
                            thought_signature=b"signed-thought-bytes",
                        )
                    ],
                ),
                finish_reason=types.FinishReason.STOP,
            )
        ]
    )
    agg = StreamingResponseAggregator()
    adk_events = []
    async for llm_resp in agg.process_response(resp):
        adk_events.append(
            Event(author="agent", content=llm_resp.content, partial=bool(llm_resp.partial))
        )
    final_resp = agg.close()
    if final_resp:
        adk_events.append(Event(author="agent", content=final_resp.content, partial=False))

    translator = EventTranslator(streaming_function_call_arguments=True)
    events = []
    for ev in adk_events:
        events.extend(await _collect_events(translator, ev))

    reply = Event(
        author="agent",
        partial=False,
        content=types.Content(
            parts=[
                types.Part(
                    function_response=types.FunctionResponse(
                        id="A", name="lookup", response={"answer": "sunny"}
                    )
                )
            ]
        ),
    )
    events.extend(await _collect_events(translator, reply))

    starts = [e for e in events if e.type == EventType.TOOL_CALL_START]
    sigs = [e for e in events if e.type == EventType.REASONING_ENCRYPTED_VALUE]
    results = [e for e in events if e.type == EventType.TOOL_CALL_RESULT]
    assert len(starts) == 1
    assert len(sigs) == 1
    assert len(results) == 1
    assert sigs[0].subtype == "tool-call"
    assert sigs[0].entity_id == starts[0].tool_call_id
    assert results[0].tool_call_id == starts[0].tool_call_id


@pytest.mark.asyncio
async def test_changed_id_with_legacy_array_snapshot():
    from google.adk.events import Event
    from google.genai import types

    translator = EventTranslator(streaming_function_call_arguments=True)
    stream = types.FunctionCall(
        id="s",
        name="lookup",
        will_continue=False,
        partial_args=[types.PartialArg(json_path="$.items[0].a", string_value="x")],
    )
    confirmed = types.FunctionCall(id="c", name="lookup", args={"items[0]": {"a": "x"}})
    reply = types.FunctionResponse(id="c", name="lookup", response={"ok": True})
    events = []
    for partial, part in [
        (True, types.Part(function_call=stream)),
        (False, types.Part(function_call=confirmed, thought_signature=b"sig")),
        (False, types.Part(function_response=reply)),
    ]:
        ev = Event(author="agent", partial=partial, content=types.Content(parts=[part]))
        events.extend(await _collect_events(translator, ev))
    assert _event_types(events) == [
        "TOOL_CALL_START",
        "TOOL_CALL_ARGS",
        "TOOL_CALL_END",
        "REASONING_ENCRYPTED_VALUE",
        "TOOL_CALL_RESULT",
    ]
    start, args, end, sig, result = events
    assert json.loads(args.delta) == {"items": [{"a": "x"}]}
    assert start.tool_call_id == args.tool_call_id == end.tool_call_id
    assert sig.entity_id == result.tool_call_id == start.tool_call_id


@pytest.mark.asyncio
async def test_legacy_array_snapshot_preserves_genuinely_quoted_bracket_keys():
    """Canonical quoted key $['items[0]'].a takes priority over legacy $.items[0].a snapshot fallback."""
    from google.adk.events import Event
    from google.genai import types

    translator = EventTranslator(streaming_function_call_arguments=True)
    events = []
    for fc_id, path in (("s-arr", "$.items[0].a"), ("s-quoted", "$['items[0]'].a")):
        ev = Event(
            author="agent",
            partial=True,
            content=types.Content(
                role="model",
                parts=[
                    types.Part(
                        function_call=types.FunctionCall(
                            id=fc_id,
                            name="lookup",
                            will_continue=False,
                            partial_args=[types.PartialArg(json_path=path, string_value="x")],
                        )
                    )
                ],
            ),
        )
        events.extend(await _collect_events(translator, ev))

    confirmed = Event(
        author="agent",
        partial=False,
        content=types.Content(
            role="model",
            parts=[
                types.Part(
                    function_call=types.FunctionCall(
                        id="c-quoted", name="lookup", args={"items[0]": {"a": "x"}}
                    )
                ),
                types.Part(
                    function_call=types.FunctionCall(
                        id="c-arr", name="lookup", args={"items": [{"a": "x"}]}
                    )
                ),
            ],
        ),
    )
    events.extend(await _collect_events(translator, confirmed))
    replies = Event(
        author="agent",
        partial=False,
        content=types.Content(
            parts=[
                types.Part(
                    function_response=types.FunctionResponse(
                        id="c-arr", name="lookup", response={"kind": "arr"}
                    )
                ),
                types.Part(
                    function_response=types.FunctionResponse(
                        id="c-quoted", name="lookup", response={"kind": "quoted"}
                    )
                ),
            ]
        ),
    )
    events.extend(await _collect_events(translator, replies))

    starts = [e for e in events if e.type == EventType.TOOL_CALL_START]
    assert len(starts) == 2
    results = [e for e in events if e.type == EventType.TOOL_CALL_RESULT]
    assert [(r.tool_call_id, json.loads(r.content)["kind"]) for r in results] == [
        (starts[0].tool_call_id, "arr"),
        (starts[1].tool_call_id, "quoted"),
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("reverse", [False, True])
async def test_legacy_array_and_quoted_key_with_changed_ids(reverse):
    from google.adk.events import Event
    from google.genai import types

    translator = EventTranslator(streaming_function_call_arguments=True)
    starts = []
    payloads = []
    for path in ("$.items[0].a", "$['items[0]'].a"):
        fc = _make_func_call(
            "lookup",
            partial_args=[_make_partial_arg(path, "x")],
            will_continue=False,
        )
        events = await _collect_events(translator, _make_adk_event([fc], partial=True))
        assert _event_types(events) == ["TOOL_CALL_START", "TOOL_CALL_ARGS", "TOOL_CALL_END"]
        starts.append(events[0].tool_call_id)
        payloads.append(json.loads(events[1].delta))
    assert payloads == [{"items": [{"a": "x"}]}, {"items[0]": {"a": "x"}}]

    keys = ["items[0]", "$['items[0]']"]
    order = [1, 0] if reverse else [0, 1]
    parts = [
        types.Part(
            function_call=types.FunctionCall(
                id=f"c{i}",
                name="lookup",
                args={keys[i]: {"a": "x"}},
            ),
            thought_signature=f"sig{i}".encode(),
        )
        for i in order
    ]
    confirmed = Event(author="assistant", partial=False, content=types.Content(parts=parts))
    sigs = await _collect_events(translator, confirmed)
    assert _event_types(sigs) == ["REASONING_ENCRYPTED_VALUE"] * 2
    assert [e.entity_id for e in sigs] == [starts[i] for i in order]
    replies = [
        types.Part(
            function_response=types.FunctionResponse(
                id=f"c{i}",
                name="lookup",
                response={"i": i},
            )
        )
        for i in range(2)
    ]
    reply = Event(author="assistant", partial=False, content=types.Content(parts=replies))
    results = await _collect_events(translator, reply)
    assert [e.tool_call_id for e in results] == starts


@pytest.mark.asyncio
async def test_parallel_branch_response_scoping_isolates_matching_and_expiry():
    """Completed stream on branch A is neither claimed nor expired by branch B's calls or empty final event."""
    from google.adk.events import Event
    from google.genai import types

    translator = EventTranslator(streaming_function_call_arguments=True)
    events = []
    branch_a_stream = Event(
        invocation_id="inv-1",
        author="agent",
        branch="A",
        partial=True,
        content=types.Content(
            role="model",
            parts=[
                types.Part(
                    function_call=types.FunctionCall(
                        id="s",
                        name="lookup",
                        will_continue=False,
                        partial_args=[types.PartialArg(json_path="$.q", string_value="a")],
                    )
                )
            ],
        ),
    )
    branch_b_confirmed = Event(
        invocation_id="inv-1",
        author="agent",
        branch="B",
        partial=False,
        content=types.Content(
            role="model",
            parts=[
                types.Part(
                    function_call=types.FunctionCall(id="b", name="lookup", args={"q": "a"})
                )
            ],
        ),
    )
    branch_b_empty_final = Event(
        invocation_id="inv-1",
        author="agent",
        branch="B",
        partial=False,
        turn_complete=True,
        content=types.Content(role="model", parts=[]),
    )
    branch_a_confirmed = Event(
        invocation_id="inv-1",
        author="agent",
        branch="A",
        partial=False,
        content=types.Content(
            role="model",
            parts=[
                types.Part(
                    function_call=types.FunctionCall(id="s", name="lookup", args={"q": "a"}),
                    thought_signature=b"sig-a",
                )
            ],
        ),
    )
    branch_a_reply = Event(
        invocation_id="inv-1",
        author="agent",
        branch="A",
        partial=False,
        content=types.Content(
            parts=[
                types.Part(
                    function_response=types.FunctionResponse(
                        id="s", name="lookup", response={"branch": "A"}
                    )
                )
            ]
        ),
    )

    for ev in (
        branch_a_stream,
        branch_b_confirmed,
        branch_b_empty_final,
        branch_a_confirmed,
        branch_a_reply,
    ):
        events.extend(await _collect_events(translator, ev))

    starts = [e for e in events if e.type == EventType.TOOL_CALL_START]
    assert len(starts) == 2
    a_start_id, b_start_id = starts[0].tool_call_id, starts[1].tool_call_id
    assert b_start_id == "b"
    assert a_start_id != "b"
    sigs = [e for e in events if e.type == EventType.REASONING_ENCRYPTED_VALUE]
    results = [e for e in events if e.type == EventType.TOOL_CALL_RESULT]
    assert len(sigs) == len(results) == 1
    assert sigs[0].entity_id == results[0].tool_call_id == a_start_id


@pytest.mark.asyncio
@pytest.mark.parametrize("suspend", [False, True])
async def test_turn_complete_retires_unconfirmed_open_stream(suspend):
    translator = EventTranslator(streaming_function_call_arguments=True)

    async def stream(key, value, more, branch="A"):
        fc = _make_func_call(
            "lookup",
            partial_args=[_make_partial_arg("$.q", value)],
            will_continue=more,
            fc_id=key,
        )
        ev = _make_adk_event([fc], partial=True)
        ev.branch = branch
        return await _collect_events(translator, ev)

    first = await stream("s", "a", True)
    if suspend:
        await stream("b", "b", False, branch="B")
    terminal = _make_adk_event()
    terminal.branch = "A"
    terminal.turn_complete = True
    first.extend(await _collect_events(translator, terminal))
    later = await stream("later", "c", False)
    for events, value in [(first, "a"), (later, "c")]:
        assert _event_types(events)[0] == "TOOL_CALL_START"
        assert _event_types(events)[-1] == "TOOL_CALL_END"
        assert {e.tool_call_id for e in events} == {events[0].tool_call_id}
        assert json.loads("".join(e.delta for e in events[1:-1])) == {"q": value}
    assert first[0].tool_call_id != later[0].tool_call_id


@pytest.mark.asyncio
@pytest.mark.parametrize("inv_ids", [("inv-1", "inv-2"), ("", "")])
async def test_unconfirmed_stream_expires_on_function_response_turn_complete(inv_ids):
    """Skipping confirmation and ending the turn on a function_response expires the stream before the next invocation."""
    from google.adk.events import Event
    from google.genai import types

    inv1, inv2 = inv_ids
    translator = EventTranslator(streaming_function_call_arguments=True)
    turn1_events = []
    stream_ev = Event(
        invocation_id=inv1,
        author="agent",
        partial=True,
        content=types.Content(
            role="model",
            parts=[
                types.Part(
                    function_call=types.FunctionCall(
                        id="s",
                        name="lookup",
                        will_continue=False,
                        partial_args=[types.PartialArg(json_path="$.q", string_value="a")],
                    )
                )
            ],
        ),
    )
    turn1_resp_only = Event(
        invocation_id=inv1,
        author="agent",
        partial=False,
        turn_complete=True,
        content=types.Content(
            parts=[
                types.Part(
                    function_response=types.FunctionResponse(
                        id="s", name="lookup", response={"turn": 1}
                    )
                )
            ]
        ),
    )
    turn1_events.extend(await _collect_events(translator, stream_ev))
    turn1_events.extend(await _collect_events(translator, turn1_resp_only))
    first_start_id = [e for e in turn1_events if e.type == EventType.TOOL_CALL_START][0].tool_call_id

    turn2_events = []
    later_call = Event(
        invocation_id=inv2,
        author="agent",
        partial=False,
        content=types.Content(
            role="model",
            parts=[
                types.Part(
                    function_call=types.FunctionCall(id="later", name="lookup", args={"q": "a"})
                )
            ],
        ),
    )
    later_reply = Event(
        invocation_id=inv2,
        author="agent",
        partial=False,
        content=types.Content(
            parts=[
                types.Part(
                    function_response=types.FunctionResponse(
                        id="later", name="lookup", response={"turn": 2}
                    )
                )
            ]
        ),
    )
    turn2_events.extend(await _collect_events(translator, later_call))
    turn2_events.extend(await _collect_events(translator, later_reply))

    turn2_starts = [e for e in turn2_events if e.type == EventType.TOOL_CALL_START]
    turn2_results = [e for e in turn2_events if e.type == EventType.TOOL_CALL_RESULT]
    assert len(turn2_starts) == len(turn2_results) == 1
    assert turn2_starts[0].tool_call_id == "later"
    assert turn2_results[0].tool_call_id == "later"
    assert turn2_results[0].tool_call_id != first_start_id


@pytest.mark.asyncio
@pytest.mark.parametrize("emit_confirm_tool", [True, False])
async def test_streaming_fc_preserves_configured_post_call_confirm_changes(emit_confirm_tool):
    """Completed streamed backend calls queue once-per-tool deferred confirm_changes events and pending interrupt when configured."""
    from google.adk.events import Event
    from google.adk.utils.streaming_utils import StreamingResponseAggregator
    from google.genai import types

    translator = EventTranslator(
        streaming_function_call_arguments=True,
        predict_state=[
            PredictStateMapping(
                state_key="document",
                tool="write_document",
                tool_argument="document",
                emit_confirm_tool=emit_confirm_tool,
            )
        ],
    )

    for text_val in ("first draft", "second draft"):
        agg = StreamingResponseAggregator()
        resp = types.GenerateContentResponse(
            candidates=[
                types.Candidate(
                    content=types.Content(
                        role="model",
                        parts=[
                            types.Part(
                                function_call=types.FunctionCall(
                                    name="write_document",
                                    partial_args=[
                                        types.PartialArg(
                                            json_path="$.document",
                                            string_value=text_val,
                                            will_continue=False,
                                        )
                                    ],
                                    will_continue=False,
                                )
                            )
                        ],
                    ),
                    finish_reason=types.FinishReason.STOP,
                )
            ]
        )
        async for llm_resp in agg.process_response(resp):
            ev = Event(author="agent", content=llm_resp.content, partial=bool(llm_resp.partial))
            await _collect_events(translator, ev)
        final_resp = agg.close()
        if final_resp:
            await _collect_events(
                translator, Event(author="agent", content=final_resp.content, partial=False)
            )

    deferred = translator.get_and_clear_deferred_confirm_events()
    if emit_confirm_tool:
        assert _event_types(deferred) == [
            "TOOL_CALL_START",
            "TOOL_CALL_ARGS",
            "TOOL_CALL_END",
        ]
        assert deferred[0].tool_call_name == "confirm_changes"
        assert deferred[1].delta == "{}"
        assert len(translator.pending_interrupts) == 1
        assert translator.pending_interrupts[0].reason == "confirm_changes"
        assert translator.pending_interrupts[0].tool_call_id == deferred[0].tool_call_id
    else:
        assert deferred == []
        assert translator.pending_interrupts == []


@pytest.mark.asyncio
@pytest.mark.parametrize("shape", ["leaf", "nested"])
@pytest.mark.parametrize("index", [10000, 10001])
async def test_streaming_fc_array_index_allocation_cap(shape, index):
    """Index 10000 streams and suppresses confirmation; index 10001 rejects without leaving empty [] or suppressing ADK 1.x literal confirmation."""
    from google.adk.events import Event
    from google.genai import types

    path = f"$.items[{index}]" if shape == "leaf" else f"$.items[{index}].a"
    expected_leaf = "x" if shape == "leaf" else {"a": "x"}
    legacy_confirmed_args = {f"items[{index}]": expected_leaf}

    translator = EventTranslator(streaming_function_call_arguments=True)
    partial_fc = types.FunctionCall(
        id="p1",
        name="bulk_write",
        partial_args=[
            types.PartialArg(json_path=path, string_value="x", will_continue=False)
        ],
        will_continue=False,
    )
    confirmed_fc = types.FunctionCall(
        id="c1",
        name="bulk_write",
        args=legacy_confirmed_args,
    )
    reply_fr = types.FunctionResponse(id="c1", name="bulk_write", response={"ok": True})

    partial_events = await _collect_events(
        translator,
        Event(author="agent", partial=True, content=types.Content(parts=[types.Part(function_call=partial_fc)])),
    )
    confirmed_events = await _collect_events(
        translator,
        Event(author="agent", partial=False, content=types.Content(parts=[types.Part(function_call=confirmed_fc)])),
    )
    result_events = await _collect_events(
        translator,
        Event(author="agent", partial=False, content=types.Content(parts=[types.Part(function_response=reply_fr)])),
    )

    partial_starts = [e.tool_call_id for e in partial_events if e.type == EventType.TOOL_CALL_START]
    partial_ends = [e.tool_call_id for e in partial_events if e.type == EventType.TOOL_CALL_END]
    assert len(partial_starts) == 1
    assert partial_ends == partial_starts

    if index == 10000:
        streamed_json = "".join(
            e.delta for e in partial_events if e.type == EventType.TOOL_CALL_ARGS
        )
        parsed = json.loads(streamed_json)
        assert len(parsed["items"]) == 10001
        assert parsed["items"][10000] == expected_leaf
        assert [e for e in confirmed_events if e.type == EventType.TOOL_CALL_START] == []
        assert [e.tool_call_id for e in result_events if e.type == EventType.TOOL_CALL_RESULT] == partial_starts
    else:
        assert [e for e in partial_events if e.type == EventType.TOOL_CALL_ARGS] == []
        confirmed_starts = [e.tool_call_id for e in confirmed_events if e.type == EventType.TOOL_CALL_START]
        assert confirmed_starts == ["c1"]
        confirmed_json = "".join(
            e.delta for e in confirmed_events if e.type == EventType.TOOL_CALL_ARGS
        )
        assert json.loads(confirmed_json) == legacy_confirmed_args
        assert [e.tool_call_id for e in result_events if e.type == EventType.TOOL_CALL_RESULT] == ["c1"]
