"""Regression tests for waiting on a previous execution in ADKAgent._start_new_execution."""

import asyncio
from unittest.mock import AsyncMock

import pytest
from ag_ui.core import EventType, RunAgentInput, UserMessage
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
