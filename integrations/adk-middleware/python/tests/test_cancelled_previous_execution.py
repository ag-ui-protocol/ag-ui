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
