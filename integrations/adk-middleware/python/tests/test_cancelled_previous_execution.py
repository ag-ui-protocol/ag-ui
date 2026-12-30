"""Regression tests for waiting on a previous execution in ADKAgent._start_new_execution."""

import asyncio
from unittest.mock import AsyncMock

import pytest
from ag_ui.core import EventType, ResumeEntry, RunAgentInput, UserMessage
from google.adk.agents import Agent

from ag_ui_adk import ADKAgent
from ag_ui_adk.execution_state import ExecutionState


def _make_input(thread_id: str = "thread-1", run_id: str = "run-2") -> RunAgentInput:
    return RunAgentInput(
        thread_id=thread_id,
        run_id=run_id,
        messages=[UserMessage(id="msg-1", role="user", content="hello")],
        state={},
        context=[],
        tools=[],
        forwarded_props={},
    )


def _make_agent() -> ADKAgent:
    return ADKAgent(
        adk_agent=Agent(name="test_agent", instruction="Test"),
        app_name="test_app",
        user_id="test_user",
        use_in_memory_services=True,
    )


def _attach_next_execution(agent: ADKAgent, thread_id: str = "thread-1") -> None:
    async def _start_bg(*_args, **_kwargs) -> ExecutionState:
        queue: asyncio.Queue = asyncio.Queue()

        async def _produce() -> None:
            await queue.put(None)

        return ExecutionState(
            task=asyncio.create_task(_produce()),
            thread_id=thread_id,
            event_queue=queue,
        )

    agent._start_background_execution = AsyncMock(side_effect=_start_bg)


@pytest.mark.asyncio
async def test_new_run_finishes_after_cancelled_previous_execution():
    agent = _make_agent()
    _attach_next_execution(agent)

    started = asyncio.Event()
    release_cleanup = asyncio.Event()

    async def _slow_cancel() -> None:
        started.set()
        try:
            await asyncio.sleep(10)
        except asyncio.CancelledError:
            await release_cleanup.wait()
            raise

    prev_task = asyncio.create_task(_slow_cancel())
    await started.wait()
    prev_task.cancel()

    exec_key = ("thread-1", "test_user", "test_app")
    agent._active_executions[exec_key] = ExecutionState(
        task=prev_task,
        thread_id="thread-1",
        event_queue=asyncio.Queue(),
    )

    events = []

    async def _collect() -> None:
        async for event in agent._start_new_execution(_make_input()):
            events.append(event)

    new_run_task = asyncio.create_task(_collect())
    await asyncio.sleep(0.05)
    assert not new_run_task.done()

    release_cleanup.set()
    await new_run_task

    assert prev_task.cancelled()
    assert [e.type for e in events] == [EventType.RUN_STARTED, EventType.RUN_FINISHED]


@pytest.mark.asyncio
async def test_cancelling_waiting_run_does_not_cancel_previous_execution():
    agent = _make_agent()
    _attach_next_execution(agent)

    release_prev = asyncio.Event()

    async def _prev_work() -> None:
        await release_prev.wait()

    prev_task = asyncio.create_task(_prev_work())
    exec_key = ("thread-1", "test_user", "test_app")
    agent._active_executions[exec_key] = ExecutionState(
        task=prev_task,
        thread_id="thread-1",
        event_queue=asyncio.Queue(),
    )

    async def _collect() -> None:
        async for _ in agent._start_new_execution(_make_input()):
            pass

    waiting_run = asyncio.create_task(_collect())
    await asyncio.sleep(0.05)
    waiting_run.cancel()

    with pytest.raises(asyncio.CancelledError):
        await waiting_run

    assert not prev_task.cancelled()
    assert not prev_task.done()

    release_prev.set()
    await prev_task


@pytest.mark.asyncio
async def test_new_run_finishes_after_failed_previous_execution():
    agent = _make_agent()
    _attach_next_execution(agent)

    async def _fail() -> None:
        raise RuntimeError("boom")

    prev_task = asyncio.create_task(_fail())
    await asyncio.sleep(0)

    exec_key = ("thread-1", "test_user", "test_app")
    agent._active_executions[exec_key] = ExecutionState(
        task=prev_task,
        thread_id="thread-1",
        event_queue=asyncio.Queue(),
    )

    events = [event async for event in agent._start_new_execution(_make_input())]

    assert prev_task.done()
    assert [e.type for e in events] == [EventType.RUN_STARTED, EventType.RUN_FINISHED]


@pytest.mark.asyncio
async def test_two_waiters_serialize_after_cancelled_previous_execution():
    agent = _make_agent()
    exec_key = ("thread-1", "test_user", "test_app")

    active_producers = 0
    peak_producers = 0
    untracked_while_running = False
    started_count = 0
    first_producer_entered = asyncio.Event()
    release_first_producer = asyncio.Event()

    async def _start_bg(run_input: RunAgentInput, **_kwargs) -> ExecutionState:
        nonlocal active_producers, peak_producers, untracked_while_running, started_count
        queue: asyncio.Queue = asyncio.Queue()
        started_count += 1
        is_first = started_count == 1
        state: ExecutionState

        async def _produce() -> None:
            nonlocal active_producers, peak_producers, untracked_while_running
            active_producers += 1
            peak_producers = max(peak_producers, active_producers)
            try:
                if is_first:
                    first_producer_entered.set()
                    await release_first_producer.wait()
                if agent._active_executions.get(exec_key) is not state:
                    untracked_while_running = True
                await queue.put(None)
            finally:
                active_producers -= 1

        state = ExecutionState(
            task=asyncio.create_task(_produce()),
            thread_id=run_input.thread_id,
            event_queue=queue,
        )
        return state

    agent._start_background_execution = AsyncMock(side_effect=_start_bg)

    prev_started = asyncio.Event()
    release_cleanup = asyncio.Event()

    async def _slow_cancel() -> None:
        prev_started.set()
        try:
            await asyncio.sleep(10)
        except asyncio.CancelledError:
            await release_cleanup.wait()
            raise

    prev_task = asyncio.create_task(_slow_cancel())
    await prev_started.wait()
    prev_task.cancel()
    agent._active_executions[exec_key] = ExecutionState(
        task=prev_task,
        thread_id="thread-1",
        event_queue=asyncio.Queue(),
    )

    waiter_events: dict[str, list] = {"run-a": [], "run-b": []}

    async def _collect(run_id: str) -> None:
        async for event in agent._start_new_execution(_make_input(run_id=run_id)):
            waiter_events[run_id].append(event)

    waiter_a = asyncio.create_task(_collect("run-a"))
    waiter_b = asyncio.create_task(_collect("run-b"))
    await asyncio.sleep(0.05)
    assert started_count == 0

    release_cleanup.set()
    await first_producer_entered.wait()
    assert agent._active_executions.get(exec_key) is not None
    release_first_producer.set()
    await asyncio.gather(waiter_a, waiter_b)

    assert started_count == 2
    assert peak_producers == 1
    assert not untracked_while_running
    assert [e.type for e in waiter_events["run-a"]] == [EventType.RUN_STARTED, EventType.RUN_FINISHED]
    assert [e.type for e in waiter_events["run-b"]] == [EventType.RUN_STARTED, EventType.RUN_FINISHED]


@pytest.mark.asyncio
async def test_close_prevents_waiting_run_from_starting_successor():
    agent = _make_agent()
    exec_key = ("thread-1", "test_user", "test_app")
    successor_starts = 0

    async def _start_bg(*_args, **_kwargs) -> ExecutionState:
        nonlocal successor_starts
        successor_starts += 1
        raise AssertionError("successor must not start after close()")

    agent._start_background_execution = AsyncMock(side_effect=_start_bg)

    prev_started = asyncio.Event()
    waiter_entered = asyncio.Event()
    release_cleanup = asyncio.Event()

    async def _slow_cancel() -> None:
        prev_started.set()
        try:
            await asyncio.sleep(10)
        except asyncio.CancelledError:
            waiter_entered.set()
            await release_cleanup.wait()
            raise

    prev_task = asyncio.create_task(_slow_cancel())
    await prev_started.wait()
    agent._active_executions[exec_key] = ExecutionState(
        task=prev_task,
        thread_id="thread-1",
        event_queue=asyncio.Queue(),
    )

    events = []

    async def _collect() -> None:
        async for event in agent._start_new_execution(_make_input(run_id="run-after-close")):
            events.append(event)

    waiter = asyncio.create_task(_collect())
    await asyncio.sleep(0.05)

    close_task = asyncio.create_task(agent.close())
    await waiter_entered.wait()
    release_cleanup.set()
    await asyncio.gather(close_task, waiter)

    assert successor_starts == 0
    assert agent._active_executions == {}
    assert agent._pending_executions == {}
    assert [e.type for e in events] == [EventType.RUN_STARTED, EventType.RUN_ERROR]


@pytest.mark.asyncio
async def test_stale_same_key_execution_cleaned_up_at_capacity():
    agent = ADKAgent(
        adk_agent=Agent(name="test_agent", instruction="Test"),
        app_name="test_app",
        user_id="test_user",
        use_in_memory_services=True,
        max_concurrent_executions=1,
        execution_timeout_seconds=1,
    )
    _attach_next_execution(agent)

    blocked = asyncio.Event()

    async def _hang() -> None:
        blocked.set()
        await asyncio.sleep(60)

    stale_task = asyncio.create_task(_hang())
    await blocked.wait()

    exec_key = ("thread-1", "test_user", "test_app")
    stale_state = ExecutionState(
        task=stale_task,
        thread_id="thread-1",
        event_queue=asyncio.Queue(),
    )
    stale_state.start_time -= 60
    agent._active_executions[exec_key] = stale_state

    events = [event async for event in agent._start_new_execution(_make_input(run_id="run-after-stale"))]

    assert stale_task.cancelled()
    assert [e.type for e in events] == [EventType.RUN_STARTED, EventType.RUN_FINISHED]


@pytest.mark.asyncio
async def test_close_during_registration_does_not_call_on_accepted():
    agent = _make_agent()
    old_key = ("thread-old", "test_user", "test_app")
    old_started = asyncio.Event()
    old_cleanup_entered = asyncio.Event()
    release_old_cleanup = asyncio.Event()

    async def _old_work() -> None:
        old_started.set()
        try:
            await asyncio.sleep(10)
        except asyncio.CancelledError:
            old_cleanup_entered.set()
            await release_old_cleanup.wait()
            raise

    old_task = asyncio.create_task(_old_work())
    await old_started.wait()
    agent._active_executions[old_key] = ExecutionState(
        task=old_task,
        thread_id="thread-old",
        event_queue=asyncio.Queue(),
    )

    real_start_bg = agent._start_background_execution
    bg_created = asyncio.Event()
    release_spy = asyncio.Event()
    pending_answer = {"confirm-1": "approved"}
    accepted_calls = 0

    async def _on_accepted() -> None:
        nonlocal accepted_calls
        accepted_calls += 1
        pending_answer.pop("confirm-1", None)

    async def _spy_start_bg(*args, **kwargs) -> ExecutionState:
        state = await real_start_bg(*args, **kwargs)
        bg_created.set()
        await release_spy.wait()
        return state

    agent._start_background_execution = _spy_start_bg  # type: ignore[method-assign]

    events = []

    async def _collect() -> None:
        async for event in agent._start_new_execution(
            _make_input(run_id="run-queued"),
            on_accepted=_on_accepted,
        ):
            events.append(event)

    # Let the starter reserve the key and schedule its real producer, then let
    # close() win _execution_lock and pause inside the old producer's cleanup.
    starter_task = asyncio.create_task(_collect())
    await bg_created.wait()

    close_task = asyncio.create_task(agent.close())
    await old_cleanup_entered.wait()
    release_spy.set()

    await asyncio.sleep(0.05)
    assert accepted_calls == 0
    assert pending_answer == {"confirm-1": "approved"}

    release_old_cleanup.set()
    await asyncio.gather(close_task, starter_task)

    assert accepted_calls == 0
    assert pending_answer == {"confirm-1": "approved"}
    assert [e.type for e in events] == [EventType.RUN_STARTED, EventType.RUN_ERROR]


@pytest.mark.asyncio
async def test_interrupt_rechecked_after_waiting_at_capacity():
    agent = ADKAgent(
        adk_agent=Agent(name="test_agent", instruction="Test"),
        app_name="test_app",
        user_id="test_user",
        use_in_memory_services=True,
        max_concurrent_executions=1,
        emit_interrupt_outcome=True,
    )
    exec_key = ("thread-1", "test_user", "test_app")
    session, backend_session_id = await agent._ensure_session_exists(
        "test_app", "test_user", "thread-1", {}
    )
    assert session is not None

    started_count = 0

    async def _start_bg(*_args, **_kwargs) -> ExecutionState:
        nonlocal started_count
        started_count += 1
        queue: asyncio.Queue = asyncio.Queue()

        async def _produce() -> None:
            await queue.put(None)

        return ExecutionState(
            task=asyncio.create_task(_produce()),
            thread_id="thread-1",
            event_queue=queue,
        )

    agent._start_background_execution = AsyncMock(side_effect=_start_bg)

    release_prev = asyncio.Event()

    async def _prev_work() -> None:
        await release_prev.wait()
        await agent._add_pending_confirm_changes(
            backend_session_id, "test_app", "test_user", ["confirm-1"]
        )

    prev_task = asyncio.create_task(_prev_work())
    agent._active_executions[exec_key] = ExecutionState(
        task=prev_task,
        thread_id="thread-1",
        event_queue=asyncio.Queue(),
    )

    follow_up_events = []

    async def _collect_follow_up() -> None:
        async for event in agent.run(_make_input(run_id="run-follow-up")):
            follow_up_events.append(event)

    follow_up_task = asyncio.create_task(_collect_follow_up())
    await asyncio.sleep(0.05)
    assert not follow_up_task.done()

    release_prev.set()
    await follow_up_task

    assert started_count == 0
    error_events = [e for e in follow_up_events if e.type == EventType.RUN_ERROR]
    assert len(error_events) == 1
    assert error_events[0].code == "INTERRUPT_RESUME_REQUIRED"

    resume_input = RunAgentInput(
        thread_id="thread-1",
        run_id="run-resume",
        messages=[UserMessage(id="msg-1", role="user", content="hello")],
        state={},
        context=[],
        tools=[],
        forwarded_props={},
        resume=[ResumeEntry(interrupt_id="confirm-1", status="resolved", payload={"accepted": True})],
    )
    resume_events = [event async for event in agent.run(resume_input)]
    assert started_count == 1
    assert any(e.type == EventType.RUN_FINISHED for e in resume_events)


@pytest.mark.asyncio
async def test_confirmation_saved_during_first_capacity_sweep():
    agent = ADKAgent(
        adk_agent=Agent(name="test_agent", instruction="Test"),
        app_name="test_app",
        user_id="test_user",
        use_in_memory_services=True,
        max_concurrent_executions=1,
        emit_interrupt_outcome=True,
    )
    _attach_next_execution(agent)
    thread = "first-sweep"
    _, sid = await agent._ensure_session_exists("test_app", "test_user", thread, {})
    release = asyncio.Event()

    async def previous():
        await release.wait()
        await agent._add_pending_confirm_changes(sid, "test_app", "test_user", ["confirm-1"])

    task = asyncio.create_task(previous())
    key = (thread, "test_user", "test_app")
    agent._active_executions[key] = ExecutionState(task, thread, asyncio.Queue())

    sweep = agent._cleanup_stale_executions

    async def sweep_after_save():
        release.set()
        await asyncio.wait_for(task, timeout=5)
        await sweep()

    agent._cleanup_stale_executions = sweep_after_save
    try:
        request = _make_input(thread_id=thread, run_id="next")
        events = [event async for event in agent.run(request)]
        agent._start_background_execution.assert_not_awaited()
        assert [e.type for e in events] == [EventType.RUN_STARTED, EventType.RUN_ERROR]
        assert events[-1].code == "INTERRUPT_RESUME_REQUIRED"
        assert not agent._pending_executions
    finally:
        await agent.close()


@pytest.mark.asyncio
async def test_caller_cancellation_during_second_pass_stale_cleanup():
    agent = ADKAgent(
        adk_agent=Agent(name="test_agent", instruction="Test"),
        app_name="test_app",
        user_id="test_user",
        use_in_memory_services=True,
        max_concurrent_executions=2,
        execution_timeout_seconds=1,
    )
    key_a = ("thread-a", "test_user", "test_app")
    key_b = ("thread-b", "test_user", "test_app")
    successor_starts = 0

    async def _start_bg(*_args, **_kwargs) -> ExecutionState:
        nonlocal successor_starts
        successor_starts += 1
        raise AssertionError("cancelled waiter must not start a successor")

    agent._start_background_execution = AsyncMock(side_effect=_start_bg)

    release_a = asyncio.Event()
    b_cleanup_entered = asyncio.Event()
    release_b_cleanup = asyncio.Event()

    async def _task_a() -> None:
        await release_a.wait()

    async def _task_b() -> None:
        try:
            await asyncio.sleep(60)
        except asyncio.CancelledError:
            b_cleanup_entered.set()
            await release_b_cleanup.wait()
            raise

    task_a = asyncio.create_task(_task_a())
    task_b = asyncio.create_task(_task_b())
    await asyncio.sleep(0)

    state_a = ExecutionState(task=task_a, thread_id="thread-a", event_queue=asyncio.Queue())
    state_b = ExecutionState(task=task_b, thread_id="thread-b", event_queue=asyncio.Queue())
    agent._active_executions[key_a] = state_a
    agent._active_executions[key_b] = state_b

    async def _collect() -> None:
        async for _ in agent._start_new_execution(_make_input(thread_id="thread-a", run_id="run-wait")):
            pass

    waiter = asyncio.create_task(_collect())
    await asyncio.sleep(0.05)

    # Age B past timeout and finish A while keeping A registered so the waiter's
    # second loop pass enters _cleanup_stale_executions() for B.
    state_b.start_time -= 60
    release_a.set()
    await b_cleanup_entered.wait()

    waiter.cancel()
    await asyncio.sleep(0.05)
    release_b_cleanup.set()

    with pytest.raises(asyncio.CancelledError):
        await waiter

    assert task_b.cancelled()
    assert successor_starts == 0
    assert agent._pending_executions == {}


@pytest.mark.asyncio
async def test_same_key_continuation_waits_for_completed_task_cleanup_at_capacity_one():
    agent = ADKAgent(
        adk_agent=Agent(name="test_agent", instruction="Test"),
        app_name="test_app",
        user_id="test_user",
        use_in_memory_services=True,
        max_concurrent_executions=1,
    )
    thread = "cleanup-after-sentinel"
    key = (thread, "test_user", "test_app")
    _, sid = await agent._ensure_session_exists("test_app", "test_user", thread, {})
    release_cleanup = asyncio.Event()
    observed: dict[str, object] = {}

    async def _previous() -> None:
        await release_cleanup.wait()
        await agent._store_lro_id_remap(
            {"client-id-1": "persisted-adk-id-1"},
            sid,
            "test_app",
            "test_user",
        )

    prev_task = asyncio.create_task(_previous())
    prev_state = ExecutionState(
        task=prev_task,
        thread_id=thread,
        event_queue=asyncio.Queue(),
    )
    # Simulate the consumer already having read the None sentinel while the
    # producer's finally block is still running cleanup and flushing the remap.
    prev_state.is_complete = True
    agent._active_executions[key] = prev_state

    async def _start_bg(*_args, **kwargs) -> ExecutionState:
        observed["prev_done"] = prev_task.done()
        observed["remap"] = await agent._get_lro_id_remap(sid, "test_app", "test_user")
        start_event = kwargs.get("start_event")

        async def _done() -> None:
            if start_event is not None:
                await start_event.wait()

        queue: asyncio.Queue = asyncio.Queue()
        await queue.put(None)
        return ExecutionState(
            task=asyncio.create_task(_done()),
            thread_id=thread,
            event_queue=queue,
        )

    agent._start_background_execution = AsyncMock(side_effect=_start_bg)

    try:
        prev_state.start_time -= agent._execution_timeout + 1
        await asyncio.wait_for(agent._cleanup_stale_executions(), timeout=5)
        assert agent._active_executions.get(key) is prev_state
        assert not prev_task.done()

        continuation = asyncio.create_task(
            _collect_events(agent._start_new_execution(_make_input(thread_id=thread, run_id="run-next")))
        )
        await asyncio.sleep(0.05)
        assert not continuation.done()
        assert observed == {}

        release_cleanup.set()
        events = await asyncio.wait_for(continuation, timeout=5)
        assert any(e.type == EventType.RUN_FINISHED for e in events)
        assert observed == {
            "prev_done": True,
            "remap": {"client-id-1": "persisted-adk-id-1"},
        }
    finally:
        release_cleanup.set()
        await agent.close()


async def _collect_events(stream):
    return [event async for event in stream]
