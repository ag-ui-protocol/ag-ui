# src/ag_ui_adk/execution_state.py

"""Execution state management for background ADK runs with tool support."""

import asyncio
import time
from typing import Any, List, Optional, Set
import logging

logger = logging.getLogger(__name__)


class ExecutionState:
    """Manages the state of a background ADK execution.

    This class tracks:
    - The background asyncio task running the ADK agent
    - Event queue for streaming results to the client
    - Execution timing and completion state
    """

    def __init__(
        self,
        task: asyncio.Task,
        thread_id: str,
        event_queue: asyncio.Queue,
        long_running_tool_ids: Optional[Set[str]] = None,
        interrupts: Optional[List[Any]] = None,
    ):
        """Initialize execution state.

        Args:
            task: The asyncio task running the ADK agent
            thread_id: The thread ID for this execution
            event_queue: Queue containing events to stream to client
            long_running_tool_ids: Shared set of tool call IDs that are
                long-running (HITL). Populated by the producer side
                (EventTranslator's LRO branch and ClientProxyTool) before
                TOOL_CALL_END is enqueued, so the consumer can distinguish
                HITL tool calls from in-stream backend tool calls and skip
                session-state writes for the latter. See issue #1652.
            interrupts: Shared list the producer fills with the AG-UI
                ``Interrupt`` objects the run paused on; the consumer reports
                them in ``RUN_FINISHED.outcome``.
        """
        self.task = task
        self.thread_id = thread_id
        self.event_queue = event_queue
        self.start_time = time.time()
        self.last_activity_time: Optional[float] = None
        self.is_complete = False
        self.pending_tool_calls: Set[str] = set()  # Track outstanding tool call IDs for HITL
        self.long_running_tool_ids: Set[str] = (
            long_running_tool_ids if long_running_tool_ids is not None else set()
        )
        self.interrupts: List[Any] = interrupts if interrupts is not None else []

        if isinstance(event_queue, asyncio.Queue):
            orig_put_nowait = event_queue.put_nowait

            def _tracked_put_nowait(item: Any) -> None:
                orig_put_nowait(item)
                if item is not None:
                    self.touch()

            event_queue.put_nowait = _tracked_put_nowait  # type: ignore[method-assign]

        logger.debug(f"Created execution state for thread {thread_id}")

    def touch(self) -> None:
        """Record recent event activity so active streaming runs do not go stale."""
        self.last_activity_time = time.time()

    def is_stale(self, timeout_seconds: int) -> bool:
        """Check if this execution has been idle too long.

        Active runs measure from the most recent non-sentinel event recorded
        via ``touch()`` (or queued via ``event_queue.put()``), falling back to
        ``start_time`` before any event activity has been recorded. Completed
        runs whose producer task has finished measure from ``start_time`` so
        finished pause slots release capacity on the existing schedule.

        Args:
            timeout_seconds: Maximum idle time in seconds

        Returns:
            True if execution has exceeded timeout
        """
        if self.is_complete and self.task.done():
            return time.time() - self.start_time > timeout_seconds
        reference_time = (
            self.last_activity_time
            if self.last_activity_time is not None
            else self.start_time
        )
        return time.time() - reference_time > timeout_seconds

    async def cancel(self):
        """Cancel the execution and clean up resources."""
        logger.info(f"Cancelling execution for thread {self.thread_id}")

        # Cancel the background task
        if not self.task.done():
            self.task.cancel()
            try:
                await self.task
            except asyncio.CancelledError:
                pass

        self.is_complete = True

    def get_execution_time(self) -> float:
        """Get the total execution time in seconds.

        Returns:
            Time in seconds since execution started
        """
        return time.time() - self.start_time

    def add_pending_tool_call(self, tool_call_id: str):
        """Add a tool call ID to the pending set.

        Args:
            tool_call_id: The tool call ID to track
        """
        self.pending_tool_calls.add(tool_call_id)
        logger.debug(f"Added pending tool call {tool_call_id} to thread {self.thread_id}")

    def remove_pending_tool_call(self, tool_call_id: str):
        """Remove a tool call ID from the pending set.

        Args:
            tool_call_id: The tool call ID to remove
        """
        self.pending_tool_calls.discard(tool_call_id)
        logger.debug(f"Removed pending tool call {tool_call_id} from thread {self.thread_id}")

    def has_pending_tool_calls(self) -> bool:
        """Check if there are outstanding tool calls waiting for responses.

        Returns:
            True if there are pending tool calls (HITL scenario)
        """
        return len(self.pending_tool_calls) > 0

    def get_status(self) -> str:
        """Get a human-readable status of the execution.

        Returns:
            Status string describing the current state
        """
        if self.is_complete:
            if self.has_pending_tool_calls():
                return "complete_awaiting_tools"
            else:
                return "complete"
        elif self.task.done():
            return "task_done"
        else:
            return "running"

    def __repr__(self) -> str:
        """String representation of the execution state."""
        return (
            f"ExecutionState(thread_id='{self.thread_id}', "
            f"status='{self.get_status()}', "
            f"runtime={self.get_execution_time():.1f}s)"
        )