"""Live-streamed tool calls carry the owning assistant message id.

Issue #3652: with ``@ag-ui/client`` a TOOL_CALL_START without
``parent_message_id`` opens a new AssistantMessage, so N parallel calls of one
model step were split into N messages live, while ``adk_events_to_messages``
returns one AssistantMessage (id = ADK event id) holding all N after a reload.
"""

from google.adk.events import Event as ADKEvent
from google.genai import types

from ag_ui.core import ToolCallStartEvent
from ag_ui_adk import EventTranslator
from ag_ui_adk.config import PredictStateMapping
from ag_ui_adk.event_translator import adk_events_to_messages


def _parallel_call_event(event_id, ids, *, partial=False, lro=()):
    return ADKEvent(
        id=event_id,
        author="agent",
        partial=partial,
        long_running_tool_ids=set(lro) or None,
        content=types.Content(
            role="model",
            parts=[
                types.Part(function_call=types.FunctionCall(id=i, name="get_weather", args={"city": i}))
                for i in ids
            ],
        ),
    )


def _starts(events):
    return [e for e in events if isinstance(e, ToolCallStartEvent)]


async def _translate(translator, event):
    return [e async for e in translator.translate(event, "thread", "run")]


async def test_parallel_calls_share_the_message_id_used_by_history():
    # Two parallel calls in one model step, as reported in #3652
    event = _parallel_call_event("evt-step-1", ["call-a", "call-b"])

    starts = _starts(await _translate(EventTranslator(), event))

    assert [s.tool_call_id for s in starts] == ["call-a", "call-b"]
    history = adk_events_to_messages([event])
    assert history[0].id == "evt-step-1"
    assert [s.parent_message_id for s in starts] == [history[0].id] * 2


async def test_distinct_model_steps_get_distinct_parents():
    translator = EventTranslator()

    first = _starts(await _translate(translator, _parallel_call_event("evt-1", ["c1"])))
    second = _starts(await _translate(translator, _parallel_call_event("evt-2", ["c2"])))

    assert first[0].parent_message_id == "evt-1"
    assert second[0].parent_message_id == "evt-2"


async def test_long_running_calls_share_the_message_id():
    # Parallel adk_request_confirmation-style LRO calls from one step
    event = _parallel_call_event("evt-lro", ["lro-a", "lro-b"], lro=["lro-a", "lro-b"])
    translator = EventTranslator()

    events = [e async for e in translator.translate_lro_function_calls(event)]

    assert [s.parent_message_id for s in _starts(events)] == ["evt-lro"] * 2


async def test_streamed_function_call_chunks_carry_the_message_id():
    translator = EventTranslator(streaming_function_call_arguments=True)
    chunk = ADKEvent(
        id="evt-stream",
        author="agent",
        partial=True,
        content=types.Content(
            role="model",
            parts=[types.Part(function_call=types.FunctionCall(name="write_doc", will_continue=True))],
        ),
    )

    starts = _starts(await _translate(translator, chunk))

    assert [s.parent_message_id for s in starts] == ["evt-stream"]


async def test_deferred_confirm_changes_does_not_inherit_the_step_message():
    translator = EventTranslator(
        predict_state=[
            PredictStateMapping(
                state_key="doc", tool="write_doc", tool_argument="doc", emit_confirm_tool=True
            )
        ]
    )
    event = ADKEvent(
        id="evt-confirm",
        author="agent",
        content=types.Content(
            role="model",
            parts=[types.Part(function_call=types.FunctionCall(id="w1", name="write_doc", args={"doc": "x"}))],
        ),
    )

    live = _starts(await _translate(translator, event))
    deferred = _starts(translator.get_and_clear_deferred_confirm_events())

    assert [s.parent_message_id for s in live] == ["evt-confirm"]
    assert [s.parent_message_id for s in deferred] == [None]
