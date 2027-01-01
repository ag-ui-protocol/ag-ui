"""``query_timeout_seconds`` ends a run with ``RUN_ERROR``, however the consumer reads it.

The deadline caps the whole query. It must surface as exactly one
``RUN_ERROR`` even when it runs out while the consumer is not reading (a
slow client applying backpressure), and it must never be confused with an
external cancellation, which stays a cancellation. Heartbeats neither extend
the deadline nor depend on it.
"""

import asyncio
import time

import pytest

from ag_ui.core import EventType
from ag_ui_claude_sdk.adapter import ClaudeAgentAdapter
from ag_ui_claude_sdk.heartbeat import HEARTBEAT_EVENT_NAME

from .conftest import stream_event


class _StreamsThenHangsWorker:
    """Streams one text delta, then never answers again."""

    def __init__(self, *args, **kwargs):
        pass

    async def start(self):
        pass

    def is_alive(self):
        return True

    def query(self, prompt, session_id="default"):
        async def _gen():
            yield stream_event({"type": "message_start"})
            yield stream_event({
                "type": "content_block_delta",
                "delta": {"type": "text_delta", "text": "working"},
            })
            await asyncio.sleep(3600)
            yield  # pragma: no cover

        return _gen()

    async def abandon_inflight(self, timeout):
        return True

    async def stop(self):
        pass


def _input(make_input):
    return make_input(thread_id="deadline", run_id="r1",
                      messages=[{"id": "1", "role": "user", "content": "hi"}])


@pytest.mark.asyncio
@pytest.mark.parametrize("heartbeat", [30, 0], ids=["heartbeat-on", "heartbeat-off"])
async def test_deadline_during_backpressure_ends_in_one_run_error(make_input, monkeypatch, heartbeat):
    # The consumer stops reading right after a streamed event and stays away
    # past the deadline. When it comes back, the run ends in exactly one
    # RUN_ERROR; the deadline must not cancel whatever task happens to be
    # waiting (the heartbeat pump, or the consumer itself) instead.
    monkeypatch.setattr("ag_ui_claude_sdk.adapter.SessionWorker", _StreamsThenHangsWorker)
    adapter = ClaudeAgentAdapter(name="t", query_timeout_seconds=0.1, heartbeat_interval=heartbeat)
    events = []

    async def consume():
        async for event in adapter.run(_input(make_input)):
            events.append(event)
            if event.type == EventType.TEXT_MESSAGE_CONTENT:
                await asyncio.sleep(0.4)  # backpressure, well past the deadline

    try:
        try:
            await asyncio.wait_for(consume(), timeout=5.0)
        except asyncio.CancelledError:
            pytest.fail("the deadline cancelled the run instead of ending it with RUN_ERROR")
    finally:
        await adapter.shutdown()

    types = [e.type for e in events]
    assert EventType.TEXT_MESSAGE_CONTENT in types
    assert EventType.RUN_FINISHED not in types
    errors = [e for e in events if e.type == EventType.RUN_ERROR]
    assert [e.message for e in errors] == ["Query timed out after 0.1s"]
    assert types[-1] == EventType.RUN_ERROR


@pytest.mark.asyncio
@pytest.mark.parametrize("heartbeat", [30, 0], ids=["heartbeat-on", "heartbeat-off"])
async def test_external_cancellation_stays_a_cancellation(make_input, monkeypatch, heartbeat):
    # A caller that cancels the run (or a consumer that leaves) is not a
    # deadline: no RUN_ERROR is produced and the cancellation propagates.
    monkeypatch.setattr("ag_ui_claude_sdk.adapter.SessionWorker", _StreamsThenHangsWorker)
    adapter = ClaudeAgentAdapter(name="t", query_timeout_seconds=30, heartbeat_interval=heartbeat)
    events = []
    streaming = asyncio.Event()

    async def consume():
        async for event in adapter.run(_input(make_input)):
            events.append(event)
            if event.type == EventType.TEXT_MESSAGE_CONTENT:
                streaming.set()

    task = asyncio.create_task(consume())
    try:
        await asyncio.wait_for(streaming.wait(), timeout=5.0)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, timeout=5.0)
    finally:
        await adapter.shutdown()
    assert task.cancelled()
    assert EventType.RUN_ERROR not in [e.type for e in events]


@pytest.mark.asyncio
async def test_heartbeats_do_not_extend_the_deadline(make_input, monkeypatch):
    # Heartbeats keep flowing while the query is quiet, and the deadline still
    # ends the run on time: a keepalive is not progress.
    monkeypatch.setattr("ag_ui_claude_sdk.adapter.SessionWorker", _StreamsThenHangsWorker)
    adapter = ClaudeAgentAdapter(name="t", query_timeout_seconds=0.3)
    # Below the public 1 s minimum so the test stays fast; with_heartbeat
    # itself takes any interval.
    adapter._heartbeat_interval = 0.02
    started = time.monotonic()
    try:
        events = await asyncio.wait_for(
            _collect(adapter.run(_input(make_input))), timeout=5.0
        )
    finally:
        await adapter.shutdown()
    elapsed = time.monotonic() - started

    heartbeats = [e for e in events if e.type == EventType.CUSTOM and e.name == HEARTBEAT_EVENT_NAME]
    assert len(heartbeats) >= 3
    assert [e.message for e in events if e.type == EventType.RUN_ERROR] == ["Query timed out after 0.3s"]
    assert events[-1].type == EventType.RUN_ERROR
    assert elapsed < 2.0


async def _collect(stream):
    return [event async for event in stream]


class _HangingNative:
    """Stand-in for ``NativeChildRecovery``: streams one text delta, then
    runs (here: sleeps) until ``stop()`` kills it, as the CLI process would."""

    instances = []

    def __init__(self, config, automatic=None):
        self.outcome = None
        self.session_id = None
        self.stopped = asyncio.Event()
        self.stop_calls = 0
        _HangingNative.instances.append(self)

    async def run(self, input_data, options, prompt):
        yield stream_event({"type": "message_start"})
        yield stream_event({
            "type": "content_block_delta",
            "delta": {"type": "text_delta", "text": "working"},
        })
        await self.stopped.wait()
        raise RuntimeError("native process killed")

    def stop(self):
        self.stop_calls += 1
        self.stopped.set()


@pytest.mark.asyncio
@pytest.mark.parametrize("heartbeat", [30, 0], ids=["heartbeat-on", "heartbeat-off"])
async def test_native_deadline_stops_execution_while_reader_is_paused(make_input, monkeypatch, heartbeat):
    # Native child recovery: the consumer stops reading after a streamed event
    # and stays away past the deadline. The native execution must be stopped at
    # the deadline, not only when reading resumes, and the run still ends in
    # exactly one RUN_ERROR once the consumer reads again.
    _HangingNative.instances = []
    monkeypatch.setattr("ag_ui_claude_sdk.native_recovery.NativeChildRecovery", _HangingNative)
    adapter = ClaudeAgentAdapter(name="t", query_timeout_seconds=0.2, heartbeat_interval=heartbeat,
                                 native_child_recovery=object())
    stream = adapter.run(_input(make_input))
    try:
        async for event in stream:
            if event.type == EventType.TEXT_MESSAGE_CONTENT:
                break
        native = _HangingNative.instances[0]
        try:
            await asyncio.wait_for(native.stopped.wait(), 2.0)
        except asyncio.TimeoutError:
            pytest.fail("native execution ran past query_timeout_seconds while the reader was paused")
        rest = await asyncio.wait_for(_collect(stream), 5.0)
    finally:
        await stream.aclose()
        await adapter.shutdown()
    terminals = [e for e in rest if e.type in (EventType.RUN_ERROR, EventType.RUN_FINISHED)]
    assert [(e.type, e.message) for e in terminals] == [(EventType.RUN_ERROR, "Query timed out after 0.2s")]
    assert rest[-1].type == EventType.RUN_ERROR


class _StartsAToolCallThenFailsWorker:
    """Starts streaming a tool call, then hangs (``hang``) or fails."""

    hang = True

    def __init__(self, *args, **kwargs):
        pass

    async def start(self):
        pass

    def is_alive(self):
        return True

    def query(self, prompt, session_id="default"):
        hang = self.hang

        async def _gen():
            yield stream_event({"type": "message_start", "message": {"id": "m1"}})
            yield stream_event({"type": "content_block_start",
                                "content_block": {"type": "tool_use", "id": "call-1", "name": "Bash"}})
            yield stream_event({"type": "content_block_delta",
                                "delta": {"type": "input_json_delta", "partial_json": '{"command": "sl'}})
            if hang:
                await asyncio.sleep(3600)
            raise RuntimeError("the CLI went away")

        return _gen()

    async def abandon_inflight(self, timeout):
        return True

    async def stop(self, timeout=None):
        pass


@pytest.mark.asyncio
@pytest.mark.parametrize("hang", [True, False], ids=["deadline", "error"])
async def test_a_tool_call_open_when_the_run_fails_is_ended_before_the_run_error(make_input, monkeypatch, hang):
    # AG-UI pairs every TOOL_CALL_START with a TOOL_CALL_END; a run cut off
    # mid-call (its deadline, or an error) still ends the call it started.
    worker = type("Worker", (_StartsAToolCallThenFailsWorker,), {"hang": hang})
    monkeypatch.setattr("ag_ui_claude_sdk.adapter.SessionWorker", worker)
    adapter = ClaudeAgentAdapter(name="t", query_timeout_seconds=0.2, heartbeat_interval=0)
    try:
        events = await asyncio.wait_for(_collect(adapter.run(_input(make_input))), timeout=5.0)
    finally:
        await adapter.shutdown()
    types = [(e.type, getattr(e, "tool_call_id", None)) for e in events]
    assert (EventType.TOOL_CALL_START, "call-1") in types
    assert types.count((EventType.TOOL_CALL_END, "call-1")) == 1
    assert types.index((EventType.TOOL_CALL_END, "call-1")) < types.index((EventType.RUN_ERROR, None))
    assert types[-1] == (EventType.RUN_ERROR, None)


class _StartsAToolCallThenFailsNative:
    """Stand-in for ``NativeChildRecovery``: starts streaming a tool call, then
    hangs until ``stop()`` (``hang``) or fails at once."""

    hang = True

    def __init__(self, config, automatic=None):
        self.outcome = None
        self.session_id = None
        self.stopped = asyncio.Event()

    async def run(self, input_data, options, prompt):
        yield stream_event({"type": "message_start", "message": {"id": "m1"}})
        yield stream_event({"type": "content_block_start",
                            "content_block": {"type": "tool_use", "id": "call-1", "name": "Bash"}})
        yield stream_event({"type": "content_block_delta",
                            "delta": {"type": "input_json_delta", "partial_json": '{"command": "sl'}})
        if self.hang:
            await self.stopped.wait()
        raise RuntimeError("native process killed")

    def stop(self):
        self.stopped.set()


@pytest.mark.asyncio
@pytest.mark.parametrize("hang", [True, False], ids=["deadline", "error"])
async def test_a_tool_call_open_when_a_native_run_fails_is_ended_before_the_run_error(make_input, monkeypatch, hang):
    native = type("Native", (_StartsAToolCallThenFailsNative,), {"hang": hang})
    monkeypatch.setattr("ag_ui_claude_sdk.native_recovery.NativeChildRecovery", native)
    adapter = ClaudeAgentAdapter(name="t", query_timeout_seconds=0.2, heartbeat_interval=0,
                                 native_child_recovery=object())
    try:
        events = await asyncio.wait_for(_collect(adapter.run(_input(make_input))), timeout=5.0)
    finally:
        await adapter.shutdown()
    types = [(e.type, getattr(e, "tool_call_id", None)) for e in events]
    assert (EventType.TOOL_CALL_START, "call-1") in types
    assert types.count((EventType.TOOL_CALL_END, "call-1")) == 1
    assert types.index((EventType.TOOL_CALL_END, "call-1")) < types.index((EventType.RUN_ERROR, None))
    assert types[-1] == (EventType.RUN_ERROR, None)
