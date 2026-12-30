#!/usr/bin/env python
"""Test ExecutionState class functionality."""

import pytest
import asyncio
import time
from unittest.mock import MagicMock

from ag_ui_adk.execution_state import ExecutionState


class TestExecutionState:
    """Test cases for ExecutionState class."""

    @pytest.fixture
    def mock_task(self):
        """Create a mock asyncio task."""
        task = MagicMock()
        task.done.return_value = False
        task.cancel = MagicMock()
        return task

    @pytest.fixture
    def mock_queue(self):
        """Create a mock asyncio queue."""
        return MagicMock()

    @pytest.fixture
    def execution_state(self, mock_task, mock_queue):
        """Create a test ExecutionState instance."""
        return ExecutionState(
            task=mock_task,
            thread_id="test_thread_123",
            event_queue=mock_queue
        )

    def test_initialization(self, execution_state, mock_task, mock_queue):
        """Test ExecutionState initialization."""
        assert execution_state.task == mock_task
        assert execution_state.thread_id == "test_thread_123"
        assert execution_state.event_queue == mock_queue
        assert execution_state.is_complete is False
        assert isinstance(execution_state.start_time, float)
        assert execution_state.start_time <= time.time()

    def test_is_stale_fresh_execution(self, execution_state):
        """Test is_stale returns False for fresh execution."""
        # Should not be stale immediately
        assert execution_state.is_stale(600) is False
        assert execution_state.is_stale(1) is False

    def test_is_stale_old_execution(self, execution_state):
        """Test is_stale returns True for old execution."""
        # Artificially age the execution
        execution_state.start_time = time.time() - 700  # 700 seconds ago

        assert execution_state.is_stale(600) is True  # 10 minute timeout
        assert execution_state.is_stale(800) is False  # 13+ minute timeout

    def test_is_stale_uses_last_activity_after_touch(self, execution_state):
        """Test touch() keeps a long-running streaming execution from going stale."""
        execution_state.start_time = time.time() - 700
        assert execution_state.is_stale(600) is True

        execution_state.touch()
        assert execution_state.last_activity_time is not None
        assert execution_state.is_stale(600) is False

        execution_state.last_activity_time = time.time() - 700
        assert execution_state.is_stale(600) is True

    @pytest.mark.asyncio
    async def test_queue_put_records_activity_for_non_sentinel_events_only(self, monkeypatch):
        """Successful non-sentinel queue.put() refreshes idle timer; None and failed puts do not."""
        now = [1000.0]
        monkeypatch.setattr("ag_ui_adk.execution_state.time.time", lambda: now[0])

        queue: asyncio.Queue = asyncio.Queue(maxsize=1)
        task = asyncio.create_task(asyncio.sleep(10))
        try:
            state = ExecutionState(task=task, thread_id="q_track", event_queue=queue)
            assert state.last_activity_time is None

            # Sentinel None does not count as activity
            await queue.put(None)
            assert state.last_activity_time is None
            await queue.get()

            # Non-sentinel write refreshes last_activity_time and prevents staleness
            now[0] = 1700.0
            assert state.is_stale(600) is True
            await queue.put("event-1")
            assert state.last_activity_time == 1700.0
            assert state.is_stale(600) is False

            # Cancelled/failed put does not refresh last_activity_time (queue is full)
            now[0] = 2000.0
            put_task = asyncio.create_task(queue.put("event-2"))
            await asyncio.sleep(0)
            put_task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await put_task
            assert state.last_activity_time == 1700.0

            # Reading an old event does not refresh last_activity_time
            now[0] = 2400.0
            assert await queue.get() == "event-1"
            assert state.last_activity_time == 1700.0
            assert state.is_stale(600) is True
        finally:
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task

    def test_completed_and_done_execution_uses_start_time_for_slot_release(self, execution_state):
        """Completed pause slots with finished producers still expire from start_time."""
        execution_state.start_time = time.time() - 700
        execution_state.touch()
        execution_state.is_complete = True
        execution_state.task.done.return_value = True

        assert execution_state.is_stale(600) is True

    @pytest.mark.asyncio
    async def test_stream_events_single_run_active_then_idle_timeout(self, monkeypatch):
        """Single run survives an empty poll while writes are recent, then times out once idle."""
        from ag_ui.core import EventType, RunStartedEvent
        from ag_ui_adk.adk_agent import ADKAgent

        now = [1000.0]
        monkeypatch.setattr("ag_ui_adk.execution_state.time.time", lambda: now[0])

        agent = ADKAgent.__new__(ADKAgent)
        agent._execution_timeout = 600

        queue: asyncio.Queue = asyncio.Queue()
        task = asyncio.create_task(asyncio.sleep(10))
        state = ExecutionState(task=task, thread_id="single_run", event_queue=queue)

        # Age start beyond timeout, then queue a fresh event
        now[0] = 1700.0
        await queue.put(RunStartedEvent(type=EventType.RUN_STARTED, thread_id="single_run", run_id="r0"))

        orig_wait_for = asyncio.wait_for
        poll_count = [0]

        async def scripted_wait_for(coro, timeout):
            poll_count[0] += 1
            if poll_count[0] == 1:
                return await orig_wait_for(coro, timeout=1.0)
            if poll_count[0] == 2:
                # First empty poll while activity is still recent (t=1800 vs last_activity=1700)
                coro.close()
                now[0] = 1800.0
                await queue.put(RunStartedEvent(type=EventType.RUN_STARTED, thread_id="single_run", run_id="r1"))
                raise asyncio.TimeoutError
            if poll_count[0] == 3:
                return await orig_wait_for(coro, timeout=1.0)
            # Final empty poll after idle limit passes (t=2500 vs last_activity=1800)
            coro.close()
            now[0] = 2500.0
            raise asyncio.TimeoutError

        monkeypatch.setattr(asyncio, "wait_for", scripted_wait_for)
        events = [event async for event in agent._stream_events(state)]

        assert [e.type for e in events] == [
            EventType.RUN_STARTED,
            EventType.RUN_STARTED,
            EventType.RUN_ERROR,
        ]
        assert [e.run_id for e in events[:2]] == ["r0", "r1"]
        assert events[2].code == "EXECUTION_TIMEOUT"
        assert task.cancelled() is True

    @pytest.mark.asyncio
    async def test_cleanup_stale_executions_rechecks_freshness_before_cancel(self, monkeypatch):
        """An execution refreshed while an earlier entry is cancelling stays registered and running."""
        from ag_ui_adk.adk_agent import ADKAgent

        now = [1000.0]
        monkeypatch.setattr("ag_ui_adk.execution_state.time.time", lambda: now[0])

        agent = ADKAgent.__new__(ADKAgent)
        agent._execution_timeout = 600
        agent._active_executions = {}

        a_cancel_entered = asyncio.Event()
        a_cancel_release = asyncio.Event()

        queue_a: asyncio.Queue = asyncio.Queue()
        task_a = asyncio.create_task(asyncio.sleep(10))
        state_a = ExecutionState(task=task_a, thread_id="a", event_queue=queue_a)

        async def paused_cancel():
            a_cancel_entered.set()
            await a_cancel_release.wait()
            task_a.cancel()
            state_a.is_complete = True

        state_a.cancel = paused_cancel  # type: ignore[method-assign]

        queue_b: asyncio.Queue = asyncio.Queue()
        task_b = asyncio.create_task(asyncio.sleep(10))
        state_b = ExecutionState(task=task_b, thread_id="b", event_queue=queue_b)

        agent._active_executions[("a", "u", "app")] = state_a
        agent._active_executions[("b", "u", "app")] = state_b

        # Advance past timeout so both A and B are initially collected as stale
        now[0] = 1700.0
        sweep = asyncio.create_task(agent._cleanup_stale_executions())
        await a_cancel_entered.wait()

        # Refresh B while A's cancellation is suspended
        await queue_b.put("keep-alive")
        assert state_b.is_stale(600) is False

        a_cancel_release.set()
        await sweep

        try:
            assert ("a", "u", "app") not in agent._active_executions
            assert ("b", "u", "app") in agent._active_executions
            assert not task_b.done()
        finally:
            task_b.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task_b

    @pytest.mark.asyncio
    async def test_hitl_deferring_queue_tracks_insertions_not_buffers(self, monkeypatch):
        """Deferred HITL events refresh activity on flush insertion, not buffering."""
        from ag_ui.core import EventType, ToolCallEndEvent
        from ag_ui_adk.adk_agent import _HitlDeferringQueue

        now = [1000.0]
        monkeypatch.setattr("ag_ui_adk.execution_state.time.time", lambda: now[0])

        queue = _HitlDeferringQueue(long_running_tool_ids={"hitl-1"})
        task = asyncio.create_task(asyncio.sleep(10))
        try:
            state = ExecutionState(task=task, thread_id="hitl_q", event_queue=queue)
            assert state.last_activity_time is None

            # Buffering a deferred HITL ToolCallEndEvent does not insert or refresh activity
            now[0] = 1200.0
            await queue.put(
                ToolCallEndEvent(type=EventType.TOOL_CALL_END, tool_call_id="hitl-1")
            )
            assert state.last_activity_time is None

            # Sentinel-triggered flush inserts the deferred event (which refreshes activity)
            now[0] = 1400.0
            await queue.put(None)
            assert state.last_activity_time == 1400.0

            # Full-queue put_nowait failure does not refresh activity
            bounded: asyncio.Queue = asyncio.Queue(maxsize=1)
            bounded_state = ExecutionState(task=task, thread_id="full_q", event_queue=bounded)
            bounded.put_nowait("first")
            now[0] = 1600.0
            with pytest.raises(asyncio.QueueFull):
                bounded.put_nowait("overflow")
            assert bounded_state.last_activity_time == 1400.0
        finally:
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task

    @pytest.mark.asyncio
    async def test_cancel_with_pending_task(self, mock_queue):
        """Test cancelling execution with pending task."""
        # Create a real asyncio task for testing
        async def dummy_task():
            await asyncio.sleep(10)  # Long running task

        real_task = asyncio.create_task(dummy_task())

        execution_state = ExecutionState(
            task=real_task,
            thread_id="test_thread",
            event_queue=mock_queue
        )

        await execution_state.cancel()

        # Should cancel task
        assert real_task.cancelled() is True
        assert execution_state.is_complete is True

    @pytest.mark.asyncio
    async def test_cancel_with_completed_task(self, execution_state, mock_task):
        """Test cancelling execution with already completed task."""
        # Mock task as already done
        mock_task.done.return_value = True

        await execution_state.cancel()

        # Should not try to cancel completed task
        mock_task.cancel.assert_not_called()
        assert execution_state.is_complete is True

    def test_get_execution_time(self, execution_state):
        """Test get_execution_time returns reasonable value."""
        execution_time = execution_state.get_execution_time()

        assert isinstance(execution_time, float)
        assert execution_time >= 0
        assert execution_time < 1.0  # Should be very small for fresh execution

    def test_get_status_complete(self, execution_state):
        """Test get_status when execution is complete."""
        execution_state.is_complete = True

        assert execution_state.get_status() == "complete"

    def test_get_status_task_done(self, execution_state, mock_task):
        """Test get_status when task is done but execution not marked complete."""
        mock_task.done.return_value = True

        assert execution_state.get_status() == "task_done"

    def test_get_status_running(self, execution_state):
        """Test get_status when execution is running normally."""
        status = execution_state.get_status()
        assert status == "running"

    def test_string_representation(self, execution_state):
        """Test __repr__ method."""
        repr_str = repr(execution_state)

        assert "ExecutionState" in repr_str
        assert "test_thread_123" in repr_str
        assert "runtime=" in repr_str
        assert "status=" in repr_str

    def test_execution_time_progression(self, execution_state):
        """Test that execution time increases over time."""
        time1 = execution_state.get_execution_time()
        time.sleep(0.01)  # Small delay
        time2 = execution_state.get_execution_time()

        assert time2 > time1