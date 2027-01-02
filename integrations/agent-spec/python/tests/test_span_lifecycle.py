# Copyright © 2025 Oracle and/or its affiliates.
#
# This software is under the Apache License 2.0
# (LICENSE-APACHE or "LICENSE-UPL") or Universal Permissive License
# (UPL) 1.0 (LICENSE-UPL or https://oss.oracle.com/licenses/upl), at your option.
"""End-to-end span lifecycle: what the exporter emits when a span body raises.

The translation tests drive ``_gather_*_events`` directly. That pins the
processor's logic but not the dependency's lifecycle contract around it. These
tests use the real ``pyagentspec`` ``Trace``/``Span`` context managers with a
body that raises mid-stream, so they fail if ``Span.__aexit__`` ever stops
ending the span on the error path -- the assumption the defensive close in
``_gather_end_events`` relies on.

No model is called. The streamed chunk is a real ``LlmGenerationChunkReceived``
fed through ``Span.add_event_async``, which is the same route the runtime uses.
"""

import asyncio

import pytest

from pyagentspec.tracing.spans.llm import LlmGenerationSpan
from pyagentspec.tracing.trace import Trace

from ag_ui.core import EventType
from ag_ui_agentspec.agentspec_tracing_exporter import (
    AgUiSpanProcessor,
    EVENT_QUEUE,
)
from tests.conftest import llm_chunk


async def _collect(raise_mid_stream: bool):
    """Run one Trace with one LLM span; optionally raise inside the span body.

    A model failure propagates out of the Trace (the endpoint catches it and
    forwards a RunErrorEvent), so the raise is expected and swallowed here to
    inspect what the exporter queued before the run ended.
    """
    queue: asyncio.Queue = asyncio.Queue()
    token = EVENT_QUEUE.set(queue)
    exporter = AgUiSpanProcessor(runtime="langgraph")

    def drain():
        items = []
        while not queue.empty():
            items.append(queue.get_nowait())
        return items

    raised = None
    try:
        async with Trace(name="run", span_processors=[exporter]):
            async with LlmGenerationSpan.model_construct(id="llm-1") as span:
                await span.add_event_async(
                    llm_chunk(content="partial", completion_id="msg-1")
                )
                if raise_mid_stream:
                    raise RuntimeError("model failed mid-stream")
    except RuntimeError as exc:
        raised = exc
    try:
        await exporter.shutdown_async()
    finally:
        EVENT_QUEUE.reset(token)
    return raised, drain()


def _assert_no_open_message_at_finish(events) -> None:
    types = [e.type for e in events]
    assert EventType.RUN_FINISHED in types, f"RUN_FINISHED missing: {types}"
    finished = types.index(EventType.RUN_FINISHED)

    starts = [i for i, t in enumerate(types) if t == EventType.TEXT_MESSAGE_START]
    ends = [i for i, t in enumerate(types) if t == EventType.TEXT_MESSAGE_END]

    assert len(starts) == 1, f"expected exactly one opened message, got {types}"
    assert ends, f"the opened message was never closed: {types}"
    assert all(i < finished for i in ends), (
        f"every TEXT_MESSAGE_END must precede RUN_FINISHED, got {types}"
    )


@pytest.mark.asyncio
async def test_message_closed_before_run_finished_on_clean_completion():
    """Baseline: the happy path closes the message before the run ends."""
    raised, events = await _collect(raise_mid_stream=False)
    assert raised is None
    _assert_no_open_message_at_finish(events)


@pytest.mark.asyncio
async def test_message_closed_before_run_finished_when_model_raises():
    """The invariant: RUN_FINISHED must never be queued with a message open.

    A streaming consumer is entitled to reject RUN_FINISHED while a text message
    is active, so the exporter has to close every message the ending run opened,
    including when the model raises after emitting a token.

    The span's ``ExceptionRaised`` event is delivered from ``Span.__aexit__``
    *before* ``end_async``, so the defensive close in ``_gather_end_events`` is
    never reached on this path -- the exception case has to close the message
    itself.
    """
    raised, events = await _collect(raise_mid_stream=True)
    assert raised is not None, "the model failure should still propagate"
    _assert_no_open_message_at_finish(events)


@pytest.mark.asyncio
async def test_model_failure_is_reported_exactly_once():
    """The failure reaches the client once, not twice.

    The exception propagates out of the Trace and ``endpoint.py`` forwards it as
    a RunErrorEvent, so the exporter must not emit one of its own.
    """
    _, events = await _collect(raise_mid_stream=True)
    errors = [e for e in events if e.type == EventType.RUN_ERROR]
    assert errors == [], f"exporter should not emit RUN_ERROR, got {len(errors)}"
