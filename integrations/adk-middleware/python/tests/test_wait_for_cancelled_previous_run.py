"""A new run on a thread must not die because the previous run was cancelled.

When a client stops a run (its producer task is cancelled) and sends the next
message before that task has finished unwinding, ``_start_new_execution`` waits
for the old task. Waiting must not re-raise the old task's ``CancelledError``
into the new run: ``CancelledError`` is a ``BaseException``, so it escapes the
``except Exception`` there and ends the new run with no RUN_FINISHED and no
RUN_ERROR, and the client waits forever.
"""

import asyncio
from uuid import uuid4

import pytest
from ag_ui.core import EventType, RunAgentInput, UserMessage
from google.adk.agents import LlmAgent

from ag_ui_adk import ADKAgent
from ag_ui_adk.execution_state import ExecutionState


def _input(thread_id: str, run_id: str) -> RunAgentInput:
    return RunAgentInput(
        thread_id=thread_id,
        run_id=run_id,
        state={},
        context=[],
        tools=[],
        messages=[UserMessage(id=f"m-{run_id}", role="user", content="Hi")],
        forwarded_props={},
    )


@pytest.mark.asyncio
async def test_new_run_survives_previous_run_cancelled_while_unwinding():
    agent = ADKAgent(
        adk_agent=LlmAgent(name="root"),
        app_name="app",
        user_id="user",
        use_in_memory_services=True,
    )
    thread_id = f"thread-{uuid4().hex}"
    exec_key = (thread_id, "user", "app")

    # The previous run: cancelled by a Stop, still unwinding (a model client
    # that takes a moment to close its stream), not yet marked complete.
    unwinding = asyncio.Event()

    async def previous_producer():
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            unwinding.set()
            await asyncio.sleep(0.05)
            raise

    old_task = asyncio.create_task(previous_producer())
    await asyncio.sleep(0)
    previous = ExecutionState(old_task, thread_id, asyncio.Queue())
    agent._active_executions[exec_key] = previous
    old_task.cancel()
    await unwinding.wait()

    # The new run's own producer finishes at once.
    async def start_background(input, **kwargs):
        queue = asyncio.Queue()
        queue.put_nowait(None)
        return ExecutionState(asyncio.create_task(asyncio.sleep(0)), input.thread_id, queue)

    agent._start_background_execution = start_background

    try:
        events = [
            event.type
            async for event in agent._start_new_execution(_input(thread_id, "run-2"))
        ]
    finally:
        await agent.close()

    assert old_task.cancelled()
    assert events == [EventType.RUN_STARTED, EventType.RUN_FINISHED]


@pytest.mark.asyncio
async def test_waiting_run_cancelled_does_not_cancel_previous_run():
    """The wait is only a wait: if the new run is itself cancelled while it
    waits (its client went away), the previous run is left to finish."""
    agent = ADKAgent(
        adk_agent=LlmAgent(name="root"),
        app_name="app",
        user_id="user",
        use_in_memory_services=True,
    )
    thread_id = f"thread-{uuid4().hex}"
    release = asyncio.Event()

    async def previous_producer():
        await release.wait()

    old_task = asyncio.create_task(previous_producer())
    agent._active_executions[(thread_id, "user", "app")] = ExecutionState(
        old_task, thread_id, asyncio.Queue()
    )
    seen = []

    async def consume():
        async for event in agent._start_new_execution(_input(thread_id, "run-2")):
            seen.append(event.type)

    waiter = asyncio.create_task(consume())
    await asyncio.sleep(0.05)  # RUN_STARTED sent, now waiting on the old run
    assert seen == [EventType.RUN_STARTED]
    waiter.cancel()
    with pytest.raises(asyncio.CancelledError):
        await waiter
    try:
        assert not old_task.done(), "Cancelling the waiting run cancelled the previous run"
    finally:
        release.set()
        await old_task
        await agent.close()
