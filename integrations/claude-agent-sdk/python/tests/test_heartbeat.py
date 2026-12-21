"""Keepalive events while a run is quiet (``heartbeat_interval``).

A long tool call (a job submitted to a cluster, say) can leave a run silent for
many minutes. Hosts and proxies read that silence as a dead connection, so the
adapter says it is still working: a ``CUSTOM`` event every ``heartbeat_interval``
seconds of quiet, only while a run is open.
"""

import asyncio
import gc
import logging
import weakref
from decimal import Decimal
from fractions import Fraction

import pytest
from ag_ui.core import (
    CustomEvent,
    EventType,
    RunErrorEvent,
    RunFinishedEvent,
    RunStartedEvent,
    TextMessageContentEvent,
)

from ag_ui_claude_sdk import HEARTBEAT_EVENT_NAME
from ag_ui_claude_sdk.adapter import ClaudeAgentAdapter
from ag_ui_claude_sdk.heartbeat import (
    DEFAULT_HEARTBEAT_SECONDS,
    HEARTBEAT_ENV_VAR,
    MAX_HEARTBEAT_SECONDS,
    MIN_HEARTBEAT_SECONDS,
    resolve_heartbeat_interval,
    with_heartbeat,
)

from .conftest import stream_event

TICK = 0.02


def _started():
    return RunStartedEvent(type=EventType.RUN_STARTED, thread_id="t", run_id="r")


def _finished():
    return RunFinishedEvent(type=EventType.RUN_FINISHED, thread_id="t", run_id="r")


def _text(delta="x"):
    return TextMessageContentEvent(
        type=EventType.TEXT_MESSAGE_CONTENT, message_id="m", delta=delta
    )


def _is_heartbeat(event):
    return event.type == EventType.CUSTOM and event.name == HEARTBEAT_EVENT_NAME


async def _collect(stream):
    return [event async for event in stream]


class _Beats:
    """Heartbeats the consumer has seen, so a source can wait for them.

    Gating the source on heartbeats actually delivered (instead of sleeping a
    multiple of the interval) keeps these tests independent of scheduler speed.
    """

    def __init__(self):
        self.count = 0
        self._changed = asyncio.Condition()

    async def seen(self, n):
        async with self._changed:
            await self._changed.wait_for(lambda: self.count >= n)

    async def collect(self, stream):
        out = []
        async for event in stream:
            out.append(event)
            if _is_heartbeat(event):
                async with self._changed:
                    self.count += 1
                    self._changed.notify_all()
        return out


# ---------------------------------------------------------------------------
# with_heartbeat: the stream-level wrapper
# ---------------------------------------------------------------------------


async def test_quiet_open_run_keeps_getting_heartbeats():
    beats = _Beats()

    async def events():
        yield _started()
        await beats.seen(5)
        yield _finished()

    out = await beats.collect(with_heartbeat(events(), TICK))

    assert out[0].type == EventType.RUN_STARTED
    assert out[-1].type == EventType.RUN_FINISHED
    hb = [e for e in out if _is_heartbeat(e)]
    assert len(hb) >= 5
    assert all(isinstance(e, CustomEvent) and e.value == {} for e in hb)
    assert hb[0].model_dump(exclude_none=True) == {
        "type": EventType.CUSTOM,
        "name": "claude:heartbeat",
        "value": {},
    }


async def test_no_heartbeat_while_events_flow():
    # Events every 1/25 of the interval: a generous margin for a slow scheduler.
    interval = 0.5

    async def events():
        yield _started()
        for _ in range(10):
            await asyncio.sleep(interval / 25)
            yield _text()
        yield _finished()

    out = await _collect(with_heartbeat(events(), interval))

    assert not any(_is_heartbeat(e) for e in out)
    assert len(out) == 12


async def test_underlying_events_keep_their_order():
    beats = _Beats()

    async def events():
        yield _started()
        for n, delta in enumerate("abc", start=1):
            await beats.seen(n)
            yield _text(delta)
        yield _finished()

    out = [e for e in await beats.collect(with_heartbeat(events(), TICK)) if not _is_heartbeat(e)]

    assert [e.type for e in out] == [
        EventType.RUN_STARTED,
        EventType.TEXT_MESSAGE_CONTENT,
        EventType.TEXT_MESSAGE_CONTENT,
        EventType.TEXT_MESSAGE_CONTENT,
        EventType.RUN_FINISHED,
    ]
    assert [e.delta for e in out[1:4]] == ["a", "b", "c"]


async def test_stream_is_not_read_ahead_of_the_consumer():
    # The adapter releases its per-thread run lock after yielding RUN_FINISHED;
    # reading ahead would release it before the consumer has seen RUN_FINISHED.
    progress = []

    async def events():
        yield _started()
        progress.append("after started")
        yield _finished()
        progress.append("after finished")

    stream = with_heartbeat(events(), TICK)
    assert (await stream.__anext__()).type == EventType.RUN_STARTED
    await asyncio.sleep(TICK * 3)
    assert progress == []
    assert (await stream.__anext__()).type == EventType.RUN_FINISHED
    await asyncio.sleep(TICK)
    assert progress == ["after started"]
    await stream.aclose()


async def test_no_heartbeat_before_run_started():
    async def events():
        await asyncio.sleep(TICK * 4)
        yield _started()
        yield _finished()

    out = await _collect(with_heartbeat(events(), TICK))

    assert [e.type for e in out] == [EventType.RUN_STARTED, EventType.RUN_FINISHED]


@pytest.mark.parametrize(
    "terminal",
    [
        _finished(),
        RunErrorEvent(type=EventType.RUN_ERROR, message="boom"),
    ],
)
async def test_no_heartbeat_after_terminal_event(terminal):
    async def events():
        yield _started()
        yield terminal
        # A producer still winding down after its terminal event.
        await asyncio.sleep(TICK * 4)

    out = await _collect(with_heartbeat(events(), TICK))

    assert [e.type for e in out] == [EventType.RUN_STARTED, terminal.type]


async def test_zero_interval_disables_and_returns_the_stream_itself():
    async def events():
        yield _started()
        await asyncio.sleep(TICK * 3)
        yield _finished()

    source = events()
    wrapped = with_heartbeat(source, 0)

    assert wrapped is source
    assert not any(_is_heartbeat(e) for e in await _collect(wrapped))


async def test_errors_from_the_stream_propagate():
    async def events():
        yield _started()
        await asyncio.sleep(TICK * 2)
        raise RuntimeError("stream broke")

    with pytest.raises(RuntimeError, match="stream broke"):
        await _collect(with_heartbeat(events(), TICK))


async def test_consumer_cancellation_leaves_no_task_and_closes_the_stream():
    closed = asyncio.Event()
    started = asyncio.Event()

    async def events():
        try:
            yield _started()
            await asyncio.sleep(3600)
            yield _finished()
        finally:
            closed.set()

    before = asyncio.all_tasks()

    async def consume():
        async for event in with_heartbeat(events(), TICK):
            if _is_heartbeat(event):
                started.set()

    consumer = asyncio.create_task(consume())
    await asyncio.wait_for(started.wait(), 1)
    consumer.cancel()
    with pytest.raises(asyncio.CancelledError):
        await consumer

    assert closed.is_set()
    leftover = asyncio.all_tasks() - before - {asyncio.current_task()}
    assert leftover == set()


async def test_consumer_stopping_early_closes_the_stream():
    closed = asyncio.Event()

    async def events():
        try:
            yield _started()
            await asyncio.sleep(3600)
        finally:
            closed.set()

    before = asyncio.all_tasks()
    stream = with_heartbeat(events(), TICK)
    async for event in stream:
        if _is_heartbeat(event):
            break
    await stream.aclose()

    assert closed.is_set()
    assert asyncio.all_tasks() - before - {asyncio.current_task()} == set()


# ---------------------------------------------------------------------------
# resolve_heartbeat_interval: constructor option, env var, default
# ---------------------------------------------------------------------------


def test_default_interval_is_thirty_seconds(monkeypatch):
    monkeypatch.delenv(HEARTBEAT_ENV_VAR, raising=False)
    assert DEFAULT_HEARTBEAT_SECONDS == 30
    assert resolve_heartbeat_interval(None) == 30


def test_env_var_sets_the_interval(monkeypatch):
    monkeypatch.setenv(HEARTBEAT_ENV_VAR, "12.5")
    assert resolve_heartbeat_interval(None) == 12.5


def test_env_var_zero_disables(monkeypatch):
    monkeypatch.setenv(HEARTBEAT_ENV_VAR, "0")
    assert resolve_heartbeat_interval(None) == 0


def test_explicit_option_wins_over_env(monkeypatch):
    monkeypatch.setenv(HEARTBEAT_ENV_VAR, "12")
    assert resolve_heartbeat_interval(5) == 5
    assert resolve_heartbeat_interval(0) == 0


# The TypeScript adapter (heartbeat.ts) accepts and rejects exactly these
# strings too: plain decimal seconds only, so one value means the same thing to
# both runtimes.
@pytest.mark.parametrize(
    "bad",
    [
        "soon",
        "-1",
        "+5",
        "nan",
        "inf",
        "Infinity",
        "0x10",
        "0b11",
        "0o7",
        "1e1",
        "1_000",
        "\u0661\u0660",  # Arabic-Indic "10"
        "5.",
        ".5",
        "1 0",
        "2147483.648",  # one ms over the maximum
    ],
)
def test_invalid_env_var_fails_loud(monkeypatch, bad):
    monkeypatch.setenv(HEARTBEAT_ENV_VAR, bad)
    with pytest.raises(ValueError, match=HEARTBEAT_ENV_VAR):
        resolve_heartbeat_interval(None)


@pytest.mark.parametrize(
    ("raw", "seconds"),
    [("15", 15.0), (" 15 ", 15.0), ("\t2.5\n", 2.5), ("1", 1.0), ("2147483.647", 2147483.647)],
)
def test_env_var_accepts_plain_decimal_seconds(monkeypatch, raw, seconds):
    monkeypatch.setenv(HEARTBEAT_ENV_VAR, raw)
    assert resolve_heartbeat_interval(None) == seconds


@pytest.mark.parametrize("blank", ["", " ", "\t\n "])
def test_blank_env_var_counts_as_unset(monkeypatch, blank):
    # A host that exports the variable empty (``AG_UI_HEARTBEAT_SECONDS=``)
    # gets the default, not a constructor error.
    monkeypatch.setenv(HEARTBEAT_ENV_VAR, blank)
    assert resolve_heartbeat_interval(None) == DEFAULT_HEARTBEAT_SECONDS


def test_negative_option_is_rejected():
    with pytest.raises(ValueError, match="heartbeat_interval"):
        resolve_heartbeat_interval(-1)


@pytest.mark.parametrize(
    "bad",
    ["30", b"30", True, False, Decimal("30"), [30], object(), complex(30, 0)],
    ids=["str", "bytes", "True", "False", "Decimal", "list", "object", "complex"],
)
def test_non_numeric_option_raises_value_error(bad):
    # A host that catches ValueError to report bad configuration must see
    # every bad value, so a type error never escapes as TypeError. bool is
    # rejected as query_timeout_seconds rejects it: True is not "1 second".
    with pytest.raises(ValueError, match="heartbeat_interval"):
        resolve_heartbeat_interval(bad)


@pytest.mark.parametrize(
    "bad", [float("nan"), float("inf"), -float("inf"), 2**1000], ids=["nan", "inf", "-inf", "2**1000"]
)
def test_non_finite_or_huge_option_is_rejected(bad):
    with pytest.raises(ValueError, match="heartbeat_interval"):
        resolve_heartbeat_interval(bad)


def test_option_accepts_any_real_number():
    assert resolve_heartbeat_interval(Fraction(3, 2)) == 1.5
    assert resolve_heartbeat_interval(MAX_HEARTBEAT_SECONDS) == MAX_HEARTBEAT_SECONDS
    with pytest.raises(ValueError, match="heartbeat_interval"):
        resolve_heartbeat_interval(MAX_HEARTBEAT_SECONDS + 0.001)


def test_maximum_matches_the_typescript_adapter():
    # heartbeat.ts MAX_HEARTBEAT_INTERVAL_MS (setTimeout's longest delay).
    assert MAX_HEARTBEAT_SECONDS * 1000 == 2_147_483_647


# ---------------------------------------------------------------------------
# ClaudeAgentAdapter.run: a quiet SDK stream (a long tool call) gets heartbeats
# ---------------------------------------------------------------------------


class _PausingClient:
    """``ClaudeSDKClient`` stand-in whose response pauses like a long tool call.

    The pause lasts until ``resume`` is set, so the test decides how long the
    tool runs (until enough heartbeats have arrived), not a sleep.
    """

    def __init__(self, resume, options=None, **_):
        self._resume = resume

    async def connect(self):
        pass

    async def query(self, prompt, session_id="default"):
        pass

    async def receive_response(self):
        from claude_agent_sdk import ResultMessage

        yield stream_event({"type": "message_start"})
        yield stream_event(
            {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "working"}}
        )
        await self._resume()
        yield stream_event({"type": "message_stop"})
        yield ResultMessage(
            subtype="success",
            duration_ms=1,
            duration_api_ms=1,
            is_error=False,
            num_turns=1,
            session_id="sess",
            total_cost_usd=0.0,
            usage={},
            result="done",
        )

    async def disconnect(self):
        pass

    async def interrupt(self):
        pass


def _install_pausing_client(monkeypatch, resume):
    import claude_agent_sdk

    monkeypatch.setattr(
        claude_agent_sdk, "ClaudeSDKClient", lambda options=None, **kw: _PausingClient(resume)
    )


@pytest.fixture
def fast_heartbeats(monkeypatch):
    """Lift the 1 s minimum so adapter runs can use a short interval.

    The minimum itself is covered by the resolve tests above.
    """
    import ag_ui_claude_sdk.heartbeat as heartbeat

    monkeypatch.setattr(heartbeat, "MIN_HEARTBEAT_SECONDS", 0.0)


async def test_adapter_run_sends_heartbeats_during_a_quiet_sdk_stream(
    make_input, monkeypatch, fast_heartbeats
):
    beats = _Beats()
    _install_pausing_client(monkeypatch, lambda: beats.seen(3))
    adapter = ClaudeAgentAdapter(name="t", heartbeat_interval=TICK)
    try:
        out = await beats.collect(adapter.run(make_input(thread_id="hb-1")))
    finally:
        await adapter.shutdown()

    types = [e.type for e in out]
    assert types[0] == EventType.RUN_STARTED
    assert types[-1] == EventType.RUN_FINISHED
    assert sum(1 for e in out if _is_heartbeat(e)) >= 3


async def test_adapter_run_reads_the_env_var(make_input, monkeypatch, fast_heartbeats):
    monkeypatch.setenv(HEARTBEAT_ENV_VAR, str(TICK))
    beats = _Beats()
    _install_pausing_client(monkeypatch, lambda: beats.seen(1))
    adapter = ClaudeAgentAdapter(name="t")
    try:
        out = await beats.collect(adapter.run(make_input(thread_id="hb-env")))
    finally:
        await adapter.shutdown()

    assert any(_is_heartbeat(e) for e in out)


async def test_adapter_run_with_heartbeat_disabled(make_input, monkeypatch, fast_heartbeats):
    # The env var alone would send a heartbeat every TICK, and the tool stays
    # quiet for ten of them: only the explicit 0 can keep the stream clean.
    monkeypatch.setenv(HEARTBEAT_ENV_VAR, str(TICK))
    _install_pausing_client(monkeypatch, lambda: asyncio.sleep(TICK * 10))
    adapter = ClaudeAgentAdapter(name="t", heartbeat_interval=0)
    try:
        out = await _collect(adapter.run(make_input(thread_id="hb-off")))
    finally:
        await adapter.shutdown()

    assert not any(_is_heartbeat(e) for e in out)
    assert out[-1].type == EventType.RUN_FINISHED


# ---------------------------------------------------------------------------
# Robustness: every way the stream ends reaches the consumer; cleanup is seen
# ---------------------------------------------------------------------------


async def _finish_within(task, seconds=5):
    """Wait for ``task`` to end; fail (and cancel it) if it does not."""
    done, _ = await asyncio.wait({task}, timeout=seconds)
    if task not in done:
        task.cancel()
        await asyncio.wait({task})
        pytest.fail("the consumer never ended")


async def test_cancelled_error_from_inside_the_stream_ends_the_consumer():
    # A CancelledError the stream raises for its own reasons (an inner task it
    # awaited was cancelled) must reach the consumer, as it would unwrapped,
    # not leave it sending heartbeats forever.
    async def events():
        yield _started()
        inner = asyncio.get_running_loop().create_future()
        inner.cancel()
        await inner
        yield _finished()

    consumer = asyncio.create_task(_collect(with_heartbeat(events(), TICK)))
    await _finish_within(consumer)

    assert consumer.cancelled()


async def test_stream_that_ends_without_events_ends_the_consumer():
    async def events():
        return
        yield  # pragma: no cover

    assert await _collect(with_heartbeat(events(), TICK)) == []


async def test_cleanup_error_after_consumer_left_is_logged(caplog):
    gone = asyncio.Event()

    async def events():
        try:
            yield _started()
            await asyncio.sleep(3600)
        finally:
            gone.set()
            raise RuntimeError("cleanup broke")

    async def consume():
        # Closed explicitly, as a server closes the stream of a client that
        # went away; nothing here relies on the garbage collector.
        stream = with_heartbeat(events(), TICK)
        try:
            async for event in stream:
                if _is_heartbeat(event):
                    raise asyncio.CancelledError  # the client went away
        finally:
            await stream.aclose()

    with caplog.at_level("WARNING", logger="ag_ui_claude_sdk.heartbeat"):
        with pytest.raises(asyncio.CancelledError):
            await consume()
        assert gone.is_set()
        await asyncio.sleep(0)

    assert "cleanup broke" in caplog.text


async def test_stream_cleanup_finishes_when_consumer_is_cancelled_during_it(caplog):
    # The consumer waits for the stream's cleanup; cancelling it again while it
    # waits must not orphan the cleanup or lose an error it raises.
    cleanup_started = asyncio.Event()
    cleanup_may_finish = asyncio.Event()
    cleanup_done = asyncio.Event()

    async def events():
        try:
            yield _started()
            await asyncio.sleep(3600)
        finally:
            cleanup_started.set()
            await cleanup_may_finish.wait()
            cleanup_done.set()
            raise RuntimeError("late cleanup broke")

    async def consume():
        async for _ in with_heartbeat(events(), TICK):
            pass

    with caplog.at_level("WARNING", logger="ag_ui_claude_sdk.heartbeat"):
        consumer = asyncio.create_task(consume())
        await asyncio.sleep(TICK / 2)
        consumer.cancel()
        await asyncio.wait_for(cleanup_started.wait(), 5)
        consumer.cancel()
        await asyncio.wait({consumer})
        gc.collect()
        cleanup_may_finish.set()
        await asyncio.wait_for(cleanup_done.wait(), 5)
        for _ in range(3):
            await asyncio.sleep(0)

    assert "late cleanup broke" in caplog.text


class _ClosableStream:
    """A plain async iterator (not a generator): only an explicit ``aclose``
    closes it, so the garbage collector cannot stand in for the wrapper."""

    def __init__(self, *, close_error=None, closing=None):
        self.closed = False
        self._close_error = close_error
        self._closing = closing
        self._sent = False

    def __aiter__(self):
        return self

    async def __anext__(self):
        if not self._sent:
            self._sent = True
            return _started()
        await asyncio.sleep(3600)
        raise StopAsyncIteration

    async def aclose(self):
        if self._closing is not None:
            await self._closing()
        self.closed = True
        if self._close_error is not None:
            raise self._close_error


async def test_consumer_leaving_closes_a_non_generator_stream():
    source = _ClosableStream()
    stream = with_heartbeat(source, TICK)
    async for event in stream:
        if _is_heartbeat(event):
            break
    await stream.aclose()

    assert source.closed


async def test_error_closing_the_stream_is_logged(caplog):
    source = _ClosableStream(close_error=RuntimeError("aclose broke"))
    stream = with_heartbeat(source, TICK)
    with caplog.at_level("WARNING", logger="ag_ui_claude_sdk.heartbeat"):
        async for event in stream:
            if _is_heartbeat(event):
                break
        await stream.aclose()
        for _ in range(3):
            await asyncio.sleep(0)

    assert source.closed
    records = [r for r in caplog.records if "aclose broke" in str(r.exc_info and r.exc_info[1])]
    assert len(records) == 1
    assert records[0].levelno == logging.WARNING


async def test_stream_error_raised_while_a_heartbeat_is_out_is_logged_when_consumer_leaves(
    caplog,
):
    # The stream fails while the consumer holds a heartbeat; the consumer then
    # leaves without asking for another event. The failure was never
    # delivered, so it must be logged rather than dropped.
    failed = asyncio.Event()
    beats = []

    async def events():
        yield _started()
        await asyncio.sleep(TICK * 1.5)
        failed.set()
        raise RuntimeError("failed while unread")

    stream = with_heartbeat(events(), TICK)
    with caplog.at_level("WARNING", logger="ag_ui_claude_sdk.heartbeat"):
        async for event in stream:
            if _is_heartbeat(event):
                beats.append(event)
                await asyncio.wait_for(failed.wait(), 5)
                for _ in range(3):
                    await asyncio.sleep(0)
                break
        await stream.aclose()
        await asyncio.sleep(0)

    assert beats
    assert "failed while unread" in caplog.text


async def test_cleanup_outlives_a_cancelled_consumer_without_other_references():
    # Once the consumer is cancelled during the stream's cleanup, nothing but
    # the wrapper's own registry holds the cleanup task: the event loop keeps
    # tasks only weakly. A collected task would abandon the cleanup midway.
    waiting = weakref.WeakSet()
    cleanup_started = asyncio.Event()

    async def closing():
        # Referenced only by this frame (and weakly by the test).
        gate = asyncio.get_running_loop().create_future()
        waiting.add(gate)
        cleanup_started.set()
        await gate

    source = _ClosableStream(closing=closing)

    async def consume():
        async for _ in with_heartbeat(source, TICK):
            pass

    consumer = asyncio.create_task(consume())
    await asyncio.sleep(TICK / 2)
    consumer.cancel()
    await asyncio.wait_for(cleanup_started.wait(), 5)
    consumer.cancel()
    await asyncio.wait({consumer})
    del consumer
    gc.collect()

    assert len(waiting) == 1, "the cleanup task was garbage-collected mid-cleanup"
    next(iter(waiting)).set_result(None)
    for _ in range(5):
        await asyncio.sleep(0)
    assert source.closed


# ---------------------------------------------------------------------------
# Minimum interval
# ---------------------------------------------------------------------------


def test_minimum_interval_is_one_second():
    assert MIN_HEARTBEAT_SECONDS == 1


@pytest.mark.parametrize("too_small", [1e-6, 0.02, 0.999])
def test_option_below_the_minimum_is_rejected(too_small):
    with pytest.raises(ValueError, match="at least 1"):
        resolve_heartbeat_interval(too_small)


@pytest.mark.parametrize("too_small", ["0.000001", "0.5"])
def test_env_var_below_the_minimum_is_rejected(monkeypatch, too_small):
    monkeypatch.setenv(HEARTBEAT_ENV_VAR, too_small)
    with pytest.raises(ValueError, match=HEARTBEAT_ENV_VAR):
        resolve_heartbeat_interval(None)


def test_adapter_rejects_an_interval_below_the_minimum():
    with pytest.raises(ValueError, match="heartbeat_interval"):
        ClaudeAgentAdapter(name="t", heartbeat_interval=0.001)


def test_minimum_itself_and_zero_are_accepted(monkeypatch):
    monkeypatch.delenv(HEARTBEAT_ENV_VAR, raising=False)
    assert resolve_heartbeat_interval(1) == 1
    assert resolve_heartbeat_interval(0) == 0


def test_wire_event_name_is_pinned():
    assert HEARTBEAT_EVENT_NAME == "claude:heartbeat"
