"""Keepalive events for a run that has gone quiet.

A run can say nothing for a long time while a tool works: a job submitted to a
compute cluster may take an hour to come back. Hosts, proxies and load
balancers read a silent stream as a dead connection and cut it, so while a run
is open and nothing has been sent for ``interval`` seconds, the adapter sends a
``CUSTOM`` event named :data:`HEARTBEAT_EVENT_NAME`.

Why a ``CUSTOM`` event and not an SSE comment (``: keep-alive``): a comment
keeps the TCP connection and byte-counting proxies busy, but it never reaches an
AG-UI client as an event, so a host that watches for *events* (rather than
bytes) still sees a silent run. A ``CUSTOM`` event does both, and the AG-UI spec
requires a consumer that does not recognise its name to ignore it. ``CUSTOM``
MAY appear anywhere within an open run; it is never sent before ``RUN_STARTED``
or after ``RUN_FINISHED``/``RUN_ERROR``.
"""

from __future__ import annotations

import asyncio
import logging
import os
import re
from collections.abc import AsyncIterator
from numbers import Real
from typing import Any

from ag_ui.core import BaseEvent, CustomEvent, EventType

HEARTBEAT_EVENT_NAME = "claude:heartbeat"
"""Name of the keepalive ``CUSTOM`` event. Consumers that do not know it ignore it."""

HEARTBEAT_ENV_VAR = "AG_UI_HEARTBEAT_SECONDS"
"""Environment variable that sets the interval when the constructor does not."""

DEFAULT_HEARTBEAT_SECONDS = 30.0
"""Default seconds of quiet before a keepalive is sent."""

MIN_HEARTBEAT_SECONDS = 1.0
"""Smallest interval accepted (other than 0, which turns heartbeats off).

A keepalive only has to beat a proxy's idle timeout, which is measured in tens
of seconds; a sub-second interval would flood the stream instead."""

MAX_HEARTBEAT_SECONDS = 2_147_483.647
"""Largest interval accepted (about 24.8 days).

The TypeScript adapter's limit (the longest delay ``setTimeout`` honours), so
one value means the same thing to both adapters."""

# The only form AG_UI_HEARTBEAT_SECONDS takes, here and in the TypeScript
# adapter: ASCII digits with an optional fraction ("15", "2.5"). No sign,
# exponent, hex/binary/octal prefix, underscore or non-ASCII digit, which the
# two languages' own number parsers would read differently.
_ENV_SECONDS = re.compile(r"[0-9]+(?:\.[0-9]+)?", re.ASCII)

logger = logging.getLogger(__name__)

_TERMINAL = (EventType.RUN_FINISHED, EventType.RUN_ERROR)
_DONE = object()

# Pump tasks still running. A consumer cancelled while it waits for the stream's
# cleanup drops its own reference to the pump; this keeps the pump alive (the
# event loop holds tasks only weakly) until that cleanup has run.
_PUMPS: set[asyncio.Task] = set()


def _checked(value: object, source: str) -> float:
    # bool is an int, but True is not "1 second"; Decimal is not a Real.
    # Comparisons, not math.isfinite: they reject NaN and infinities too,
    # and work for any Real (an int too large for a float included).
    if (
        isinstance(value, bool)
        or not isinstance(value, Real)
        or not (value == 0 or MIN_HEARTBEAT_SECONDS <= value <= MAX_HEARTBEAT_SECONDS)
    ):
        raise ValueError(
            f"{source} must be 0 (heartbeats off) or a number of seconds at least "
            f"{MIN_HEARTBEAT_SECONDS:g} and at most {MAX_HEARTBEAT_SECONDS:.3f}; got {value!r}"
        )
    return float(value)


def resolve_heartbeat_interval(value: object) -> float:
    """The keepalive interval in seconds: ``value``, else the env var, else 30.

    ``0`` disables. Anything else must be a real number (not a ``bool``) from
    :data:`MIN_HEARTBEAT_SECONDS` to :data:`MAX_HEARTBEAT_SECONDS`. The env
    var must be plain decimal seconds (``15``, ``2.5``); surrounding whitespace
    is ignored, and an empty or blank value counts as unset. Any bad value,
    whatever its type, raises ``ValueError``.
    """
    if value is not None:
        return _checked(value, "heartbeat_interval")
    raw = os.environ.get(HEARTBEAT_ENV_VAR, "").strip()
    if not raw:
        return DEFAULT_HEARTBEAT_SECONDS
    if not _ENV_SECONDS.fullmatch(raw):
        raise ValueError(
            f"{HEARTBEAT_ENV_VAR} must be 0 (heartbeats off) or plain decimal seconds at least "
            f"{MIN_HEARTBEAT_SECONDS:g} and at most {MAX_HEARTBEAT_SECONDS:.3f}; got {raw!r}"
        )
    return _checked(float(raw), HEARTBEAT_ENV_VAR)


def heartbeat_event() -> CustomEvent:
    return CustomEvent(type=EventType.CUSTOM, name=HEARTBEAT_EVENT_NAME, value={})


def with_heartbeat(
    events: AsyncIterator[BaseEvent], interval: float
) -> AsyncIterator[BaseEvent]:
    """Pass ``events`` through, adding a keepalive after each ``interval`` seconds of quiet in an open run.

    ``interval`` of 0 returns ``events`` itself, unwrapped. ``interval`` is not
    checked here; :func:`resolve_heartbeat_interval` enforces the minimum.

    The stream is never cancelled, read ahead, or reordered by a keepalive: it
    is driven by a single task of its own (so anything it holds across its own
    awaits stays in one task), one event per event the consumer asks for, while
    this side waits on it with a timeout. However the stream ends (exhausted,
    raising, or raising ``CancelledError`` of its own), the consumer ends the
    same way. When the consumer stops early or is cancelled, that task is
    cancelled and awaited and the stream is closed, so nothing outlives the run.
    An error the consumer never received (raised while closing, or while the
    consumer held a keepalive and then left) is logged, not lost.
    """
    if not interval:
        return events
    return _heartbeat(events, interval)


async def _heartbeat(
    events: AsyncIterator[BaseEvent], interval: float
) -> AsyncIterator[BaseEvent]:
    # Lock-step with the consumer: the stream is asked for its next event only
    # once the consumer has asked for one, exactly as if it were iterated
    # directly. Running even one event ahead would let the stream go past a
    # yield (e.g. release a per-thread run lock after RUN_FINISHED) before the
    # consumer has seen that event.
    wanted = asyncio.Event()
    results: asyncio.Queue[tuple[Any, BaseException | None]] = asyncio.Queue()
    # Set once the consumer has left; nothing reads ``results`` after that.
    abandoned = False

    async def pump() -> None:
        # Every way out posts exactly one ``_DONE``, so the consumer always ends.
        error: BaseException | None = None
        try:
            while True:
                await wanted.wait()
                wanted.clear()
                try:
                    event = await events.__anext__()
                except StopAsyncIteration:
                    return
                results.put_nowait((event, None))
        except asyncio.CancelledError as exc:
            # Either the consumer stopped us, or the stream raised it itself
            # (an inner task it awaited was cancelled). Either way the stream
            # is over; the consumer re-raises it unless it has already left.
            error = exc
            raise
        except BaseException as exc:  # noqa: BLE001 -- handed to the consumer, re-raised there
            error = exc
            if abandoned:
                logger.warning(
                    "Run event stream raised while closing after its consumer left", exc_info=exc
                )
        finally:
            results.put_nowait((_DONE, error))
            aclose = getattr(events, "aclose", None)
            if aclose is not None:
                await aclose()

    pumping = asyncio.create_task(pump())
    _PUMPS.add(pumping)
    pumping.add_done_callback(_reap)
    getting: asyncio.Future | None = None
    run_open = False
    try:
        while True:
            if getting is None:
                wanted.set()
                getting = asyncio.ensure_future(results.get())
            done, _ = await asyncio.wait({getting}, timeout=interval if run_open else None)
            if not done:
                # Quiet for a whole interval. The pending get is kept, not cancelled.
                yield heartbeat_event()
                continue
            event, error = getting.result()
            getting = None
            if event is _DONE:
                if error is not None:
                    raise error
                return
            if event.type == EventType.RUN_STARTED:
                run_open = True
            elif event.type in _TERMINAL:
                run_open = False
            yield event
    finally:
        abandoned = True
        # The stream may already have ended while the consumer held a
        # heartbeat: its outcome then sits unread in ``getting`` or
        # ``results``. Log an error found there; nothing else will see it.
        unread = []
        if getting is not None:
            if getting.done() and not getting.cancelled():
                unread.append(getting.result())
            else:
                getting.cancel()
        while not results.empty():
            unread.append(results.get_nowait())
        for event, error in unread:
            if event is _DONE and isinstance(error, Exception):
                logger.warning("Run event stream raised after its consumer left", exc_info=error)
        pumping.cancel()
        # Wait for the stream's own cleanup. ``asyncio.wait`` raises only if
        # this task is itself cancelled, never for the pump's outcome; if it is,
        # ``_PUMPS`` keeps the pump running and ``_reap`` reports its outcome.
        await asyncio.wait({pumping})


def _reap(task: asyncio.Task) -> None:
    _PUMPS.discard(task)
    if task.cancelled():
        return
    error = task.exception()  # retrieved, so it is never reported as unhandled
    if error is not None:
        logger.warning("Run event stream raised while closing", exc_info=error)
