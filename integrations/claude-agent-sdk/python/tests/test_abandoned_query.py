"""A run that ends while its query is still running stops that query.

A ``SessionWorker`` services one query at a time. When the consumer leaves a
run early, cancels it, or the run's deadline expires, the worker can still be
inside ``receive_response()`` for that run. Unless the query is stopped, the
thread's next run queues behind work nobody will read. These tests drive the
real adapter and the real ``SessionWorker``; only ``ClaudeSDKClient`` is
replaced, as in ``test_concurrency_integration.py``.
"""

import asyncio

import pytest

from ag_ui.core import EventType
from ag_ui_claude_sdk.adapter import ClaudeAgentAdapter

from .conftest import stream_event


class _Client:
    """Stand-in for ``ClaudeSDKClient``.

    A prompt containing "quiet" streams a little text and then goes quiet, as a
    long tool call does, until it is interrupted (or forever, if the client
    ignores interrupts). Any other prompt answers at once.
    """

    def __init__(self, instances, *, honors_interrupt, options=None, session_id=None):
        self.honors_interrupt = honors_interrupt
        self.options = options
        self.session_id = session_id
        self.prompts = []
        self.interrupts = 0
        self.disconnected = False
        self._interrupted = asyncio.Event()
        instances.append(self)

    async def connect(self):
        pass

    async def query(self, prompt, session_id="default"):
        self.prompts.append(prompt)

    async def receive_response(self):
        from claude_agent_sdk import ResultMessage, SystemMessage

        if self.session_id:
            yield SystemMessage(subtype="init", data={"session_id": self.session_id})
        yield stream_event({"type": "message_start"})
        yield stream_event({
            "type": "content_block_delta",
            "delta": {"type": "text_delta", "text": "working"},
        })
        if "quiet" in str(self.prompts[-1]):
            if not self.honors_interrupt:
                await asyncio.sleep(3600)
            await self._interrupted.wait()
            self._interrupted.clear()
            yield ResultMessage(subtype="error_during_execution", duration_ms=1, duration_api_ms=1,
                                is_error=True, num_turns=1, session_id="sess")
            return
        yield stream_event({"type": "message_stop"})
        yield ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1, is_error=False,
                            num_turns=1, session_id="sess", result="working")

    async def interrupt(self):
        self.interrupts += 1
        self._interrupted.set()

    async def disconnect(self):
        self.disconnected = True


def _install(monkeypatch, *, honors_interrupt=True, session_id=None):
    import claude_agent_sdk

    instances = []
    monkeypatch.setattr(
        claude_agent_sdk, "ClaudeSDKClient",
        lambda options=None: _Client(instances, honors_interrupt=honors_interrupt, options=options,
                                     session_id=session_id),
    )
    return instances


def _input(make_input, run_id, text):
    return make_input(thread_id="same-thread", run_id=run_id,
                      messages=[{"id": run_id, "role": "user", "content": text}])


async def _leave_early(adapter, inp):
    stream = adapter.run(inp)
    async for event in stream:
        if event.type == EventType.TEXT_MESSAGE_CONTENT:
            break
    await stream.aclose()


async def _cancel(adapter, inp):
    streaming = asyncio.Event()

    async def consume():
        async for event in adapter.run(inp):
            if event.type == EventType.TEXT_MESSAGE_CONTENT:
                streaming.set()

    task = asyncio.create_task(consume())
    await asyncio.wait_for(streaming.wait(), timeout=5.0)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task


async def _time_out(adapter, inp):
    events = [event async for event in adapter.run(inp)]
    assert [e.message for e in events if e.type == EventType.RUN_ERROR] == ["Query timed out after 0.2s"]


async def _run(adapter, inp):
    return [event async for event in adapter.run(inp)]


@pytest.mark.asyncio
@pytest.mark.parametrize("stop", [_leave_early, _cancel, _time_out], ids=["consumer-leaves", "cancelled", "timed-out"])
async def test_next_run_on_thread_starts_promptly_after_stopped_quiet_query(make_input, monkeypatch, stop):
    instances = _install(monkeypatch)
    adapter = ClaudeAgentAdapter(name="t", query_timeout_seconds=0.2 if stop is _time_out else 30)
    try:
        await asyncio.wait_for(stop(adapter, _input(make_input, "r1", "quiet please")), timeout=5.0)
        events = await asyncio.wait_for(_run(adapter, _input(make_input, "r2", "hello")), timeout=2.0)
    finally:
        await adapter.shutdown()
    assert [e.type for e in events][-1] == EventType.RUN_FINISHED
    # The quiet query was interrupted and drained, so the same live worker
    # (and Claude session) served the next run: no restart.
    assert len(instances) == 1
    assert instances[0].interrupts == 1
    assert len(instances[0].prompts) == 2


@pytest.mark.asyncio
async def test_worker_that_ignores_the_interrupt_is_retired(make_input, monkeypatch):
    instances = _install(monkeypatch, honors_interrupt=False)
    monkeypatch.setattr(ClaudeAgentAdapter, "_ABANDON_TIMEOUT_SECONDS", 0.2, raising=False)
    adapter = ClaudeAgentAdapter(name="t")
    try:
        await asyncio.wait_for(_leave_early(adapter, _input(make_input, "r1", "quiet please")), timeout=5.0)
        events = await asyncio.wait_for(_run(adapter, _input(make_input, "r2", "hello")), timeout=2.0)
    finally:
        await adapter.shutdown()
    assert [e.type for e in events][-1] == EventType.RUN_FINISHED
    # The stuck worker was stopped and a fresh one served the next run.
    assert len(instances) == 2
    assert instances[0].interrupts >= 1
    assert instances[0].disconnected
    assert instances[1].prompts and "hello" in str(instances[1].prompts[-1])


@pytest.mark.asyncio
async def test_retired_disconnect_does_not_block_successor(make_input, monkeypatch):
    instances = _install(monkeypatch, honors_interrupt=False)
    disconnecting = asyncio.Event()
    release = asyncio.Event()
    original = _Client.disconnect

    async def slow_disconnect(client):
        if client is instances[0]:
            disconnecting.set()
            await release.wait()
        await original(client)

    monkeypatch.setattr(_Client, "disconnect", slow_disconnect)
    adapter = ClaudeAgentAdapter(name="t")
    monkeypatch.setattr(adapter, "_ABANDON_TIMEOUT_SECONDS", 0.05)
    try:
        await asyncio.wait_for(_leave_early(adapter, _input(make_input, "r1", "quiet")), 3)
        await asyncio.wait_for(disconnecting.wait(), 2)
        events = await asyncio.wait_for(_run(adapter, _input(make_input, "r2", "hello")), 2)
        assert events[-1].type == EventType.RUN_FINISHED
        assert len(instances) == 2
        assert not instances[0].disconnected
    finally:
        release.set()
        await asyncio.wait_for(asyncio.gather(*list(adapter._pending_tasks)), 3)
        await adapter.shutdown()
    assert instances[0].disconnected


@pytest.mark.asyncio
@pytest.mark.parametrize("heartbeat", [0, 30])
async def test_deadline_interrupts_while_reader_is_paused(make_input, monkeypatch, heartbeat):
    instances = _install(monkeypatch)
    interrupted = asyncio.Event()
    original = _Client.interrupt

    async def observe_interrupt(client):
        await original(client)
        interrupted.set()

    monkeypatch.setattr(_Client, "interrupt", observe_interrupt)
    adapter = ClaudeAgentAdapter(name="t", query_timeout_seconds=0.2, heartbeat_interval=heartbeat)
    stream = adapter.run(_input(make_input, "r1", "quiet"))
    try:
        async for event in stream:
            if event.type == EventType.TEXT_MESSAGE_CONTENT:
                break
        await asyncio.wait_for(interrupted.wait(), 2)
        rest = [event async for event in stream]
        assert [e.type for e in rest if e.type in (EventType.RUN_ERROR, EventType.RUN_FINISHED)] == [
            EventType.RUN_ERROR
        ]
        assert instances[0].interrupts == 1
    finally:
        await stream.aclose()
        await adapter.shutdown()


@pytest.mark.asyncio
async def test_completed_runs_reuse_the_same_worker(make_input, monkeypatch):
    instances = _install(monkeypatch)
    adapter = ClaudeAgentAdapter(name="t")
    try:
        first = await asyncio.wait_for(_run(adapter, _input(make_input, "r1", "hello")), timeout=2.0)
        worker = adapter._workers["same-thread"]["worker"]
        second = await asyncio.wait_for(_run(adapter, _input(make_input, "r2", "again")), timeout=2.0)
        assert adapter._workers["same-thread"]["worker"] is worker
    finally:
        await adapter.shutdown()
    assert first[-1].type == EventType.RUN_FINISHED
    assert second[-1].type == EventType.RUN_FINISHED
    assert len(instances) == 1
    assert instances[0].interrupts == 0
    assert len(instances[0].prompts) == 2


async def _first_event(stream):
    return await stream.__anext__()


@pytest.mark.asyncio
async def test_stopping_a_worker_mid_query_interrupts_it(monkeypatch):
    # stop() used to queue its shutdown behind the running query and wait up
    # to 15 s for it; the error path and clear_session() stop a worker that may
    # still be mid-query. It now stops the query first.
    from ag_ui_claude_sdk.session import SessionWorker

    instances = _install(monkeypatch)
    worker = SessionWorker("t", options=None)
    await worker.start()
    stream = worker.query("quiet please")
    await asyncio.wait_for(_first_event(stream), timeout=2.0)
    await asyncio.wait_for(worker.stop(), timeout=2.0)
    assert instances[0].interrupts == 1
    assert instances[0].disconnected
    await stream.aclose()


@pytest.mark.asyncio
async def test_abandoned_query_not_yet_started_is_never_sent(monkeypatch):
    from ag_ui_claude_sdk.session import SessionWorker

    instances = _install(monkeypatch)
    worker = SessionWorker("t", options=None)
    await worker.start()
    running = worker.query("quiet please")
    await asyncio.wait_for(_first_event(running), timeout=2.0)
    queued = worker.query("never sent")
    waiting = asyncio.create_task(_first_event(queued))  # enqueues it behind the quiet query
    await asyncio.sleep(0)
    try:
        assert await asyncio.wait_for(worker.abandon_inflight(2.0), timeout=3.0)
        assert instances[0].prompts == ["quiet please"]
        with pytest.raises(StopAsyncIteration):
            await asyncio.wait_for(waiting, timeout=2.0)
    finally:
        await worker.stop()
        await running.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("heartbeat", [0, 30])
async def test_completed_query_paused_at_final_snapshot_still_finishes(make_input, monkeypatch, heartbeat):
    # The SDK stream has ended and the run yields its final MESSAGES_SNAPSHOT.
    # A consumer that pauses there past the deadline must still get
    # RUN_FINISHED: the query completed, so the deadline no longer applies.
    instances = _install(monkeypatch)
    adapter = ClaudeAgentAdapter(name="t", query_timeout_seconds=0.2, heartbeat_interval=heartbeat)
    events = []
    try:
        async def consume():
            async for event in adapter.run(_input(make_input, "r1", "hello")):
                events.append(event)
                if event.type == EventType.MESSAGES_SNAPSHOT:
                    await asyncio.sleep(0.4)  # well past the deadline

        await asyncio.wait_for(consume(), 5)
    finally:
        await adapter.shutdown()
    types = [e.type for e in events]
    assert EventType.MESSAGES_SNAPSHOT in types
    assert EventType.RUN_ERROR not in types
    assert types[-1] == EventType.RUN_FINISHED
    # The completed query was not interrupted.
    assert instances[0].interrupts == 0


@pytest.mark.asyncio
async def test_shutdown_waits_for_retired_worker_disconnect(make_input, monkeypatch):
    # A worker retired after an early close disconnects in the background.
    # shutdown() must not return while that disconnect is still running.
    instances = _install(monkeypatch, honors_interrupt=False)
    disconnecting = asyncio.Event()
    release = asyncio.Event()
    original = _Client.disconnect

    async def slow_disconnect(client):
        if client is instances[0]:
            disconnecting.set()
            await release.wait()
        await original(client)

    monkeypatch.setattr(_Client, "disconnect", slow_disconnect)
    adapter = ClaudeAgentAdapter(name="t")
    monkeypatch.setattr(adapter, "_ABANDON_TIMEOUT_SECONDS", 0.05)
    try:
        await asyncio.wait_for(_leave_early(adapter, _input(make_input, "r1", "quiet")), 3)
        await asyncio.wait_for(disconnecting.wait(), 2)
        asyncio.get_running_loop().call_later(0.1, release.set)
        await asyncio.wait_for(adapter.shutdown(), 3)
        assert instances[0].disconnected
        assert not adapter._pending_tasks
    finally:
        release.set()
        await asyncio.gather(*list(adapter._pending_tasks), return_exceptions=True)


@pytest.mark.asyncio
async def test_shutdown_bounds_its_wait_for_retired_workers(make_input, monkeypatch, caplog):
    # A retired worker whose disconnect never returns does not hang shutdown:
    # it waits up to _SHUTDOWN_TIMEOUT_SECONDS and logs what did not finish.
    instances = _install(monkeypatch, honors_interrupt=False)
    disconnecting = asyncio.Event()
    release = asyncio.Event()
    original = _Client.disconnect

    async def stuck_disconnect(client):
        if client is instances[0]:
            disconnecting.set()
            await release.wait()
        await original(client)

    monkeypatch.setattr(_Client, "disconnect", stuck_disconnect)
    monkeypatch.setattr(ClaudeAgentAdapter, "_SHUTDOWN_TIMEOUT_SECONDS", 0.2, raising=False)
    adapter = ClaudeAgentAdapter(name="t")
    monkeypatch.setattr(adapter, "_ABANDON_TIMEOUT_SECONDS", 0.05)
    try:
        await asyncio.wait_for(_leave_early(adapter, _input(make_input, "r1", "quiet")), 3)
        await asyncio.wait_for(disconnecting.wait(), 2)
        with caplog.at_level("WARNING", logger="ag_ui_claude_sdk.adapter"):
            await asyncio.wait_for(adapter.shutdown(), 2)
        assert not instances[0].disconnected
        assert any("did not finish" in r.getMessage() for r in caplog.records)
    finally:
        release.set()
        await asyncio.wait_for(asyncio.gather(*list(adapter._pending_tasks), return_exceptions=True), 3)
    assert instances[0].disconnected


def _transcripts(monkeypatch, *, exists=True):
    """Stand in for the SDK's transcript lookup used before a resume."""
    from types import SimpleNamespace
    import claude_agent_sdk

    looked_up = []

    def get_session_info(session_id, *args, **kwargs):
        looked_up.append(session_id)
        return SimpleNamespace(session_id=session_id) if exists else None

    monkeypatch.setattr(claude_agent_sdk, "get_session_info", get_session_info)
    return looked_up


@pytest.mark.asyncio
async def test_successor_resumes_a_retired_workers_session(make_input, monkeypatch):
    # The worker ignores the interrupt and is retired. Its Claude session is
    # handed off, so the thread's next run resumes it on a fresh client rather
    # than starting a new conversation (or reusing the wedged client).
    instances = _install(monkeypatch, honors_interrupt=False, session_id="sess")
    _transcripts(monkeypatch)
    adapter = ClaudeAgentAdapter(name="t")
    monkeypatch.setattr(adapter, "_ABANDON_TIMEOUT_SECONDS", 0.05)
    try:
        await asyncio.wait_for(_leave_early(adapter, _input(make_input, "r1", "quiet please")), 3)
        events = await asyncio.wait_for(_run(adapter, _input(make_input, "r2", "hello")), 2)
    finally:
        await adapter.shutdown()
    assert events[-1].type == EventType.RUN_FINISHED
    assert len(instances) == 2
    assert instances[0].options.resume is None
    assert instances[1].options.resume == "sess"
    assert "hello" in str(instances[1].prompts[-1])


@pytest.mark.asyncio
async def test_retired_session_without_a_transcript_is_not_handed_off(make_input, monkeypatch):
    # Nothing to resume: the next run starts fresh instead of failing on a
    # session the SDK cannot find.
    instances = _install(monkeypatch, honors_interrupt=False, session_id="sess")
    _transcripts(monkeypatch, exists=False)
    adapter = ClaudeAgentAdapter(name="t")
    monkeypatch.setattr(adapter, "_ABANDON_TIMEOUT_SECONDS", 0.05)
    try:
        await asyncio.wait_for(_leave_early(adapter, _input(make_input, "r1", "quiet please")), 3)
        events = await asyncio.wait_for(_run(adapter, _input(make_input, "r2", "hello")), 2)
    finally:
        await adapter.shutdown()
    assert events[-1].type == EventType.RUN_FINISHED
    assert len(instances) == 2
    assert instances[1].options.resume is None
    assert "same-thread" not in adapter._memory_bindings


@pytest.mark.asyncio
@pytest.mark.parametrize("first", ["completed", "drained"])
async def test_kept_worker_records_no_handoff(make_input, monkeypatch, first):
    # A worker that is kept (the run completed, or its query stopped when
    # asked) keeps serving the thread; nothing is handed off.
    instances = _install(monkeypatch, session_id="sess")
    looked_up = _transcripts(monkeypatch)
    adapter = ClaudeAgentAdapter(name="t")
    try:
        if first == "completed":
            await asyncio.wait_for(_run(adapter, _input(make_input, "r1", "hello")), 2)
        else:
            await asyncio.wait_for(_leave_early(adapter, _input(make_input, "r1", "quiet please")), 3)
        events = await asyncio.wait_for(_run(adapter, _input(make_input, "r2", "again")), 2)
        assert "same-thread" not in adapter._memory_bindings
    finally:
        await adapter.shutdown()
    assert events[-1].type == EventType.RUN_FINISHED
    assert len(instances) == 1
    assert instances[0].options.resume is None
    assert looked_up == []

