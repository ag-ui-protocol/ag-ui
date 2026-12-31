"""Claude Agent SDK adapter for AG-UI protocol."""

import asyncio
import collections
import dataclasses
import math
import os
import logging
import json
import uuid
from dataclasses import asdict, is_dataclass
from datetime import datetime
from typing import AsyncIterator, Optional, List, Dict, Any, Union, TYPE_CHECKING, cast

from ag_ui.core import (
    EventType,
    PROTOCOL_VERSION,
    RunAgentInput,
    BaseEvent,
    AssistantMessage as AguiAssistantMessage,
    ToolCall as AguiToolCall,
    FunctionCall as AguiFunctionCall,
    RunStartedEvent,
    RunFinishedEvent,
    RunErrorEvent,
    TextMessageStartEvent,
    TextMessageContentEvent,
    TextMessageEndEvent,
    ToolCallStartEvent,
    ToolCallArgsEvent,
    ToolCallEndEvent,
    ToolCallResultEvent,
    ToolMessage as AguiToolMessage,
    StateSnapshotEvent,
    MessagesSnapshotEvent,
    CustomEvent,
    ReasoningStartEvent,
    ReasoningMessageStartEvent,
    ReasoningMessageContentEvent,
    ReasoningMessageEndEvent,
    ReasoningEndEvent,
    ReasoningEncryptedValueEvent,
)

if TYPE_CHECKING:
    from claude_agent_sdk import ClaudeAgentOptions

from .utils import (
    build_state_context_addendum,
    convert_agui_tool_to_claude_sdk,
    create_state_management_tool,
    apply_forwarded_props,
    extract_tool_names,
    strip_mcp_prefix,
    build_agui_assistant_message,
    build_agui_tool_message,
    merge_state_update,
    unsupported_input_parts,
    _is_state_management_tool,
    fix_surrogates,
    fix_surrogates_deep,
)
from .config import (
    ALLOWED_FORWARDED_PROPS,
    STATE_MANAGEMENT_TOOL_FULL_NAME,
    AG_UI_MCP_SERVER_NAME,
)
from .handlers import (
    SUBAGENT_TASK_TOOL_NAMES,
    close_open_task_activities,
    handle_tool_use_block,
    handle_tool_result_block,
    open_task_activity,
)
from .session import SessionWorker
from .heartbeat import resolve_heartbeat_interval, with_heartbeat
from .config import resolve_query_timeout
from .loopback_mcp import LoopbackMcpServer
from .utils import recovery_user_messages
from .recovery import unresolved_tool_uses, historical_tool_results, SessionBinding, RecoveryRun, clear_stale_children, ABANDONED_CHILD_TOOL_RESULT
from .run_guidance import append_prompt, prepare_run_guidance
from . import prompt_files
from .openbot_files import (
    DOWNLOAD_FULL_NAME,
    SEND_FILE_FULL_NAME,
    SEND_FILE_HOOK_MARGIN_SECONDS,
    SEND_FILE_TOOL_NAME,
    SEND_FILE_WAIT_SECONDS,
    UNREADABLE_ARGUMENTS,
    FileRefused,
    FileSender,
    OpenBotConnection,
    create_download_tool,
    offers_file_id,
    run_assertion_of,
    run_assertion_problem,
    send_file_tool_def,
)
from .settings_hooks import matcher_covers, settings_hook_covering

logger = logging.getLogger(__name__)

if not logger.handlers:
    handler = logging.StreamHandler()
    handler.setFormatter(logging.Formatter('%(asctime)s - %(name)s - %(levelname)s - %(message)s'))
    logger.addHandler(handler)
    logger.setLevel(getattr(logging, os.getenv("LOGLEVEL", "INFO").upper(), logging.INFO))


class _QueryDeadline:
    """The SDK message stream, ending in ``TimeoutError`` once ``seconds`` have passed.

    The clock runs from construction, so the cap is on the whole query, and
    time the consumer spends away (backpressure) counts too. The timeout is
    armed only while a message is being awaited, never across the run's own
    ``yield``: ``asyncio.timeout`` cancels the task that entered it, and
    between yields that task is busy elsewhere (the heartbeat pump waiting for
    the next pull, or the consumer itself), where the cancellation would end
    the run as a bare cancellation instead of a ``RUN_ERROR``. A deadline that
    passed while nobody was pulling is reported at the next pull.

    Work that must stop at the deadline itself, even while nobody is pulling,
    is registered with ``call_at_deadline``. Once the SDK stream is exhausted
    the query has finished: ``exhausted`` is set and that callback disarmed.
    """

    def __init__(self, stream, seconds: float):
        self._stream = stream.__aiter__()
        self._deadline = asyncio.get_running_loop().time() + seconds
        self._timer = None
        self.exhausted = False

    def call_at_deadline(self, callback) -> None:
        """Run ``callback`` when the deadline passes, unless the stream has
        ended or ``disarm()`` was called first."""
        self._timer = asyncio.get_running_loop().call_at(self._deadline, callback)

    def disarm(self) -> None:
        if self._timer is not None:
            self._timer.cancel()

    def __aiter__(self):
        return self

    async def __anext__(self):
        if asyncio.get_running_loop().time() >= self._deadline:
            raise TimeoutError()
        try:
            async with asyncio.timeout_at(self._deadline):
                return await self._stream.__anext__()
        except StopAsyncIteration:
            self.exhausted = True
            self.disarm()
            raise


def _with_query_deadline(stream, seconds: Optional[float]):
    return _QueryDeadline(stream, seconds) if seconds else stream


def _forwarded_props(input_data: RunAgentInput) -> dict:
    """The request's forwarded props when they are an object; ``{}`` otherwise.

    AG-UI allows any JSON value there. Only an object can carry the keys the
    adapter reads (``resume``), so an array or string is read as none.
    """
    props = input_data.forwarded_props
    return props if isinstance(props, dict) else {}


def _unsendable_path_reason(cause: str) -> str:
    """What Claude is told when a send_file naming a path can't be sent in this run, for ``cause``."""
    return (f"A file can't be sent by path in this run: {cause}. "
            "Leave out path and give the file's contents instead. Nothing was sent.")


#: The attribute build_options sets on the options it builds: whether Claude
#: was offered send_file with ``path`` in them. _file_sender reads it, so a run
#: holds send_file calls back only when the path it handles was offered.
_SEND_FILE_PATH_OFFERED = "_ag_ui_send_file_path_offered"

#: build_options' ``settings_hook`` when its caller has not looked for one.
_NOT_LOOKED_UP: Any = object()


@dataclasses.dataclass
class _HeldSendFile:
    """A streamed send_file call held back from the client until its file is sent."""

    #: The message it belongs to.
    parent: str | None
    display_name: str
    #: ``parent_tool_use_id`` of its stream events: None for the main agent, the
    #: Task call's id for a subagent's. Another source's events may come between
    #: its own.
    source: str | None
    #: Its arguments as streamed, kept while another call is streaming.
    json: str = ""
    #: Set aside by another source's tool call, so its own deltas and
    #: content_block_stop may still come. A call set aside by its own source's
    #: next call gets no more events: only its whole message decides it.
    open: bool = False


def _names_a_path(tool_input: Any) -> bool:
    """Whether send_file arguments name a file by path; a null or empty ``path`` names none."""
    return isinstance(tool_input, dict) and tool_input.get('path') not in (None, "")


class _PathRefuser(FileSender):
    """send_file handling for a resumed run that offers ``path`` only so its deferred call replays.

    The run cannot upload (no run assertion, or OpenBot off), so a new call
    naming a path is refused, and held back from the client like any refused
    call. Any other call goes ahead as the model made it, an empty or null
    ``path`` dropped. Nothing is ever uploaded.
    """

    def __init__(self, cwd: Any, *, wait_seconds: float, reason: str):
        super().__init__(cwd, cast(OpenBotConnection, None), "", wait_seconds=wait_seconds)
        self._reason = reason

    def uploads(self, args: Any) -> bool:
        return False  # a call naming a path is refused as it is read: nothing leaves

    async def _forward(self, args: Any) -> Any:
        if _names_a_path(args):
            raise FileRefused(self._reason)
        return await super()._forward(args)


class _Lookahead:
    """The SDK message stream, able to read ahead while the consumer waits for a send_file call's decision.

    A call naming a path, and any call the host has hooks for, is decided by
    the run's PreToolUse hook, which the CLI calls before it goes on from the
    call. While the consumer waits for that decision, the messages the CLI
    sends meanwhile are read and kept, in order, for the consumer to take next;
    the CLI going on from the call (its tool result, or the end of the turn)
    without the hook having decided it means the hook was never asked (the tool
    was not offered, say), and the call is refused, nothing uploaded.
    """

    def __init__(self, stream: Any):
        self._stream = stream.__aiter__()
        self._kept: collections.deque = collections.deque()
        self._next: Optional[asyncio.Future] = None

    def __aiter__(self):
        return self

    async def __anext__(self):
        if self._kept:
            done = self._kept.popleft()
            return done.result()  # raises what the stream raised, StopAsyncIteration included
        if self._next is not None:
            reading, self._next = self._next, None
            return await reading
        return await self._stream.__anext__()

    async def until_decided(self, file_sender: FileSender, call_id: str) -> Optional[Any]:
        """The arguments forwarded for ``call_id``, or None when it is refused, once it is decided."""
        decided = file_sender.decided(call_id)
        # Each message is looked at once: those already kept here, the others as they are read.
        gone_on = not decided.done() and any(self._goes_on_from(reading, call_id) for reading in self._kept)
        while not decided.done():
            if gone_on:
                file_sender.not_run(call_id)
                break
            reading = self._next
            if reading is None:
                reading = self._next = asyncio.ensure_future(self._stream.__anext__())
                # Its outcome is read by __anext__; if nobody reads it (the run left), it is not reported.
                reading.add_done_callback(lambda read: read.cancelled() or read.exception())
            try:
                await asyncio.wait({decided, reading}, return_when=asyncio.FIRST_COMPLETED)
            except BaseException:
                reading.cancel()
                self._next = None
                raise
            if reading.done():
                self._kept.append(reading)
                self._next = None
                gone_on = self._goes_on_from(reading, call_id)
        return file_sender.forwarded(call_id)

    @staticmethod
    def _goes_on_from(reading: asyncio.Future, call_id: str) -> bool:
        """Whether the CLI is past ``call_id``: the stream ended or failed, the turn ended, or the call has a result."""
        if reading.cancelled() or reading.exception() is not None:
            return True
        from claude_agent_sdk import ResultMessage, ToolResultBlock
        message = reading.result()
        if isinstance(message, ResultMessage):
            return True
        content = getattr(message, "content", None)
        return isinstance(content, list) and any(
            isinstance(block, ToolResultBlock) and block.tool_use_id == call_id for block in content)


def _matcher_field(matcher: Any, key: str) -> Any:
    return matcher.get(key) if isinstance(matcher, dict) else getattr(matcher, key, None)


def _skipping_send_file(hook: Any) -> Any:
    """``hook``, answering nothing when the CLI asks it about a send_file call: the adapter's own hook asks it first."""
    async def skipping_send_file(hook_input, tool_use_id, context):
        if isinstance(hook_input, dict) and hook_input.get('tool_name') == SEND_FILE_FULL_NAME:
            return {}
        return await hook(hook_input, tool_use_id, context)

    return skipping_send_file


def _keeping_input(hook: Any, call_id: str) -> Any:
    """``hook``, without the ``updatedInput`` of its answer about the call ``call_id``."""
    async def keeping_input(hook_input, tool_use_id, context):
        answer = await hook(hook_input, tool_use_id, context)
        specific = answer.get('hookSpecificOutput') if isinstance(answer, dict) else None
        asked = hook_input.get('tool_use_id') if isinstance(hook_input, dict) else None
        if (asked or tool_use_id) != call_id or not isinstance(specific, dict) or 'updatedInput' not in specific:
            return answer
        return {**answer, 'hookSpecificOutput': {key: value for key, value in specific.items() if key != 'updatedInput'}}

    return keeping_input


def _hooks_keeping_input(hooks: Any, call_id: str) -> dict:
    """The options' hooks, with PreToolUse hooks that no longer rewrite the call ``call_id``.

    For the replay of a call the client has run: rewriting it once more would
    part it from the saved call its result belongs to.
    """
    hooks = dict(hooks or {})
    matchers = []
    for matcher in hooks.get("PreToolUse") or []:
        wrapped = [_keeping_input(hook, call_id) for hook in _matcher_field(matcher, "hooks") or []]
        matchers.append({**matcher, "hooks": wrapped} if isinstance(matcher, dict)
                        else dataclasses.replace(matcher, hooks=wrapped))
    if matchers:
        hooks["PreToolUse"] = matchers
    return hooks


def _send_file_hooks_first(hooks: Any) -> tuple[dict, list]:
    """The options' hooks with the host's PreToolUse hooks that may match send_file left to the adapter's own hook.

    The CLI runs every matching PreToolUse hook at once, so the adapter's hook
    cannot wait for the host's. Those hooks therefore answer nothing when the
    CLI asks them about a send_file call, and the adapter's hook asks them
    itself, in order, before it uploads anything. Returns the hooks to give the
    CLI and the host matchers the adapter's hook asks.
    """
    hooks = dict(hooks or {})
    first: list = []
    matchers: list = []
    for matcher in hooks.get("PreToolUse") or []:
        if not matcher_covers(_matcher_field(matcher, "matcher"), SEND_FILE_FULL_NAME):
            matchers.append(matcher)
            continue
        first.append(matcher)
        wrapped = [_skipping_send_file(hook) for hook in _matcher_field(matcher, "hooks") or []]
        matchers.append({**matcher, "hooks": wrapped} if isinstance(matcher, dict)
                        else dataclasses.replace(matcher, hooks=wrapped))
    if first:
        hooks["PreToolUse"] = matchers
    return hooks, first


#: How long the CLI gives a hook whose matcher sets no timeout.
_DEFAULT_HOOK_TIMEOUT_SECONDS = 60


def _stops_the_turn(output: dict) -> bool:
    """``continue: false``, in the SDK's Python spelling (``continue_``, which it sends the CLI as ``continue``) or the CLI's."""
    return output.get('continue_') is False or output.get('continue') is False


def _blocks(output: Any) -> bool:
    """Whether a PreToolUse hook's output stops the call."""
    if not isinstance(output, dict):
        return False
    specific = output.get('hookSpecificOutput')
    return (_stops_the_turn(output) or output.get('decision') == 'block'
            or (isinstance(specific, dict) and specific.get('permissionDecision') == 'deny'))


def _stopping(output: dict) -> dict:
    """``output``, which stops the call, as the CLI is sure to read it: not as an async answer, nor as two of ``continue``."""
    dropped = {'async', 'async_', 'asyncTimeout'} | ({'continue', 'continue_'} if _stops_the_turn(output) else set())
    kept = {key: value for key, value in output.items() if key not in dropped}
    return {**kept, 'continue_': False} if _stops_the_turn(output) else kept


def _reason_of(output: dict) -> str:
    specific = output.get('hookSpecificOutput')
    reason = ((specific.get('permissionDecisionReason') if isinstance(specific, dict) else None)
              or output.get('reason') or output.get('stopReason'))
    return reason if isinstance(reason, str) and reason else "A PreToolUse hook stopped the call."


async def _ask_host_hooks(matchers: list, hook_input: dict, tool_use_id: Any, context: Any) -> tuple[Optional[dict], list]:
    """Ask the host's PreToolUse hooks about a send_file call, in order, as the CLI would.

    Returns the output of the first one that stops the call (None if none
    does) and the outputs of the others. Each runs under its matcher's
    timeout; one that fails or runs out of time counts as no decision, unless
    its matcher's ``on_failure`` is ``"block"`` (then it stops the call, as a
    callback returning nothing does).
    """
    answers: list = []
    for matcher in matchers:
        timeout = _matcher_field(matcher, "timeout") or _DEFAULT_HOOK_TIMEOUT_SECONDS
        blocks_on_failure = _matcher_field(matcher, "on_failure") == "block"
        for hook in _matcher_field(matcher, "hooks") or []:
            try:
                output = await asyncio.wait_for(hook(hook_input, tool_use_id, context), timeout)
            except Exception as error:  # noqa: BLE001 - any failure of a host's hook counts, as in the CLI
                logger.warning("A host PreToolUse hook failed on send_file %s: %s", tool_use_id,
                               f"{type(error).__name__}: {error}" if str(error) else type(error).__name__)
                if blocks_on_failure:
                    return _denial("A PreToolUse hook failed, so the call was stopped. Nothing was sent."), answers
                continue
            if output is None and blocks_on_failure:
                return _denial("A PreToolUse hook gave no answer, so the call was stopped. Nothing was sent."), answers
            if isinstance(output, dict) and _blocks(output):
                return _stopping(output), answers
            if isinstance(output, dict):
                answers.append(output)
    return None, answers


def _denial(reason: str) -> dict:
    return {'hookSpecificOutput': {'hookEventName': 'PreToolUse', 'permissionDecision': 'deny',
                                   'permissionDecisionReason': reason}}


def _with_host_answers(output: Any, answers: list) -> Any:
    """The adapter hook's ``output`` with what the host's hooks added beside their decision.

    Their ``systemMessage`` and ``additionalContext`` are kept, as the CLI
    keeps those of every hook, and so is the last ``updatedInput`` (the input
    the file was uploaded from) unless the adapter's output sets one; their
    decisions give way to the adapter's.
    """
    messages = [answer['systemMessage'] for answer in answers if isinstance(answer.get('systemMessage'), str)]
    specifics = [answer['hookSpecificOutput'] for answer in answers if isinstance(answer.get('hookSpecificOutput'), dict)]
    contexts = [specific['additionalContext'] for specific in specifics
                if isinstance(specific.get('additionalContext'), str)]
    updated = next((specific['updatedInput'] for specific in reversed(specifics)
                    if isinstance(specific.get('updatedInput'), dict)), None)
    if not messages and not contexts and updated is None:
        return output
    merged = dict(output or {})
    if updated is not None:
        specific = dict(merged.get('hookSpecificOutput') or {'hookEventName': 'PreToolUse'})
        specific.setdefault('updatedInput', updated)
        merged['hookSpecificOutput'] = specific
    if messages:
        merged['systemMessage'] = "\n".join([*messages, *([merged['systemMessage']] if merged.get('systemMessage') else [])])
    if contexts:
        specific = dict(merged.get('hookSpecificOutput') or {'hookEventName': 'PreToolUse'})
        specific['additionalContext'] = "\n".join([*contexts, *([specific['additionalContext']] if specific.get('additionalContext') else [])])
        merged['hookSpecificOutput'] = specific
    return merged


class ClaudeAgentAdapter:
    """
    AG-UI adapter for the Anthropic Claude Agent SDK.
    
    Manages the SDK client lifecycle internally via per-thread session workers.
    Call ``run(input_data)`` to get an async iterator of AG-UI events.
    """

    def __init__(
        self,
        name: str,
        options: Union["ClaudeAgentOptions", dict, None] = None,
        description: str = "",
        max_workers: int = 1000,
        worker_ttl_seconds: float = 1800,   # 30 min
        query_timeout_seconds: Optional[float] = 300,   # None or 0: no cap
        *,
        session_binding_store=None,
        resolve_profile=None,
        execution_profile: str = "default",
        defer_tools: tuple[str, ...] = (),
        native_child_recovery=None,
        run_guidance: bool = False,
        heartbeat_interval: Optional[float] = None,
        openbot_url: Optional[str] = None,
        openbot_agent_token: Optional[str] = None,
    ):
        self.name = name
        # OpenBot's file route (README "Files with OpenBot"); None when not
        # configured. Read from OPENBOT_URL (or OPENBOT_TOOL_URL) and
        # OPENBOT_AGENT_TOKEN when not given (an empty argument is no value).
        # A malformed value raises here; OPENBOT_TOOL_URL is checked only
        # once a token is set.
        self._openbot = OpenBotConnection.from_settings(openbot_url, openbot_agent_token)
        # Seconds of quiet in an open run before a keepalive CUSTOM event is
        # sent (heartbeat.py). None: AG_UI_HEARTBEAT_SECONDS, else 30. 0: off.
        self._heartbeat_interval = resolve_heartbeat_interval(heartbeat_interval)
        self.description = description
        self._options = options
        if (session_binding_store is None) != (resolve_profile is None):
            raise ValueError("session_binding_store and resolve_profile must be provided together")
        self._session_binding_store = session_binding_store
        self._memory_bindings: Dict[str, SessionBinding] = {}
        self._binding_last_used: Dict[str, datetime] = {}
        self._resolve_profile = resolve_profile
        self._execution_profile = execution_profile
        self._defer_tools = defer_tools
        self._native_child_recovery = native_child_recovery
        self._run_guidance = run_guidance
        self._max_workers = max_workers
        self._worker_ttl_seconds = worker_ttl_seconds
        # Cap on the whole query's duration, 300 s by default. Heartbeats do
        # not extend it: a worker can stay alive without answering, so long
        # runs opt in with a larger cap or None / 0 (no cap). Validated here so
        # a bad value fails at construction.
        self._query_timeout_seconds = resolve_query_timeout(query_timeout_seconds)
        # thread_id -> {"worker": SessionWorker, "last_used": datetime, "active": bool, "active_runs": int}
        self._workers: Dict[str, Dict] = {}
        self._state_locks: Dict[str, asyncio.Lock] = {}
        # Per-thread RUN-ADMISSION lock. This is a SEPARATE lock from
        # ``_state_locks`` on purpose: ``_state_locks[thread_id]`` is acquired
        # mid-stream by the state-management-tool path (``async with lock:`` in
        # ``_stream_claude_sdk``), and ``asyncio.Lock`` is non-reentrant, so
        # reusing it for run admission would self-deadlock the instant the model
        # emits a state-update tool call. Lock ordering is fixed: the run-lock is
        # OUTERMOST (acquired at admission, before streaming / before
        # RUN_STARTED) and the state-lock is INNERMOST (acquired only mid-stream).
        # No path may hold ``_state_locks`` then wait on ``_run_locks``.
        self._run_locks: Dict[str, asyncio.Lock] = {}
        self._per_thread_state: Dict[str, Any] = {}  # thread_id -> current state
        # thread_id -> the running run's send_file handler; interrupt() closes it,
        # since the run's own cleanup cannot run while its stream awaits a decision.
        self._file_senders: dict[str, FileSender] = {}
        # Per-RUN result keyed by (thread_id, run_id). ``RUN_FINISHED.result`` is
        # per-run by definition, so it must not share a per-thread slot that a
        # concurrent/serialized peer run could clobber.
        self._per_run_result: Dict[tuple, Any] = {}  # (thread_id, run_id) -> result data
        # Strong references to fire-and-forget cleanup tasks (e.g. worker.stop()
        # during eviction). Without this the only reference is local and the
        # event loop keeps only a weak reference, so a pending stop task can be
        # garbage-collected mid-flight before the worker actually shuts down.
        # We discard each task from the set when it completes. (Item 7)
        self._pending_tasks: set = set()

    # Seconds a run's cleanup waits for its worker to stop a query whose
    # consumer has left (see ``SessionWorker.abandon_inflight``) before the
    # worker is retired instead.
    _ABANDON_TIMEOUT_SECONDS = 5.0

    # Seconds ``shutdown`` waits for background cleanup (a retired worker's
    # disconnect and loopback endpoint close, an evicted worker's stop) before
    # it returns anyway and logs what is still running.
    _SHUTDOWN_TIMEOUT_SECONDS = 20.0

    def _spawn_cleanup_task(self, coro) -> "asyncio.Task":
        """Schedule a fire-and-forget cleanup coroutine, retaining a strong
        reference until it completes so it cannot be GC'd mid-flight."""
        task = asyncio.create_task(coro)
        self._pending_tasks.add(task)

        def _done(t: "asyncio.Task") -> None:
            self._pending_tasks.discard(t)
            if t.exception() is not None:
                logger.warning(f"Worker eviction error: {t.exception()}")

        task.add_done_callback(_done)
        return task

    async def interrupt(self, thread_id: Optional[str] = None) -> None:
        """Interrupt the active query for a thread, or all workers if no thread specified.

        A file still uploading for an interrupted run is cancelled, and its
        send_file call refused: nothing is sent after the interrupt.
        """
        reason = "The run was interrupted before the file was sent. Nothing was sent."
        if thread_id is not None:
            if (sender := self._file_senders.get(thread_id)) is not None:
                sender.close(reason)
            if (entry := self._workers.get(thread_id)) is not None:
                await entry["worker"].interrupt()
        else:
            for sender in list(self._file_senders.values()):
                sender.close(reason)
            for entry in self._workers.values():
                await entry["worker"].interrupt()

    def _drop_thread_results(self, thread_id: str) -> None:
        """Drop every per-run result entry belonging to ``thread_id``.

        ``_per_run_result`` is keyed by ``(thread_id, run_id)``; thread-scoped
        cleanup (eviction / clear_session / error path) must purge all of a
        thread's run results, not a single run."""
        for key in [k for k in self._per_run_result if k[0] == thread_id]:
            self._per_run_result.pop(key, None)

    async def shutdown(self) -> None:
        """Gracefully stop all session workers. Call on server shutdown."""
        for entry in list(self._workers.values()):
            await entry["worker"].stop()
        await self._await_cleanup_tasks()
        self._workers.clear()
        self._memory_bindings.clear()
        self._binding_last_used.clear()
        self._state_locks.clear()
        # ``_run_locks`` is cleared ONLY here, on full adapter shutdown (no run
        # can be in-flight or waiting past this point); it is intentionally NOT
        # evicted per-thread — see ``_evict_workers`` for the rationale.
        self._run_locks.clear()
        self._per_run_result.clear()

    async def _await_cleanup_tasks(self) -> None:
        """Wait, up to ``_SHUTDOWN_TIMEOUT_SECONDS``, for the cleanup tasks
        this adapter spawned, including any they spawn in turn (a drain that
        retires its worker). Tasks still running at the limit are logged and
        left to finish on their own."""
        loop = asyncio.get_running_loop()
        deadline = loop.time() + self._SHUTDOWN_TIMEOUT_SECONDS
        while self._pending_tasks:
            remaining = deadline - loop.time()
            if remaining <= 0:
                break
            await asyncio.wait(set(self._pending_tasks), timeout=remaining)
        # Let done callbacks discard the tasks that just finished.
        await asyncio.sleep(0)
        unfinished = [t for t in self._pending_tasks if not t.done()]
        if unfinished:
            logger.warning(
                "shutdown: %d cleanup task(s) did not finish within %ss: %s",
                len(unfinished), self._SHUTDOWN_TIMEOUT_SECONDS,
                ", ".join(t.get_coro().__qualname__ for t in unfinished),
            )

    def _evict_workers(self) -> None:
        """Evict idle workers by TTL and LRU cap.

        IMPORTANT: ``_run_locks[tid]`` is deliberately NOT popped here (nor on
        ``clear_session`` / the run error path). The run-admission lock's
        lifecycle is run SERIALIZATION, which must stay decoupled from
        worker-cache eviction. Popping it opens an orphan race: a run B parked on
        ``await run_lock.acquire()`` in the window after run A released the lock
        (worker now idle, active_runs==0) but before B wakes can have its lock
        entry popped by eviction; a later run D then ``setdefault``s a FRESH lock
        and runs CONCURRENTLY with B — serialization defeated. Re-validating
        identity after acquire (in ``run``) is not sufficient alone, because a
        held/waited lock can still be popped and re-created. So we leave run-lock
        entries resident. Only ``_run_locks`` is exempt from eviction here:
        ``_state_locks`` IS still popped (below), because it is acquired only
        mid-stream UNDER the run-lock, so a live run always holds the run-lock
        while touching it and it can never be orphaned by eviction. This is
        bounded by the number of distinct ``thread_id``
        values seen (each maps to one tiny ``asyncio.Lock``); a future
        ``ThreadContext`` unification (one record per thread owning worker + all
        locks + state, reaped together) is the long-term home for bounding it —
        do NOT add a separate reaper here now.
        """
        now = datetime.now()
        # TTL eviction: remove idle workers older than TTL
        to_remove = [
            tid for tid, entry in self._workers.items()
            if not entry["active"] and (now - entry["last_used"]).total_seconds() > self._worker_ttl_seconds
        ]
        for tid in to_remove:
            entry = self._workers.pop(tid)
            self._spawn_cleanup_task(entry["worker"].stop())
            self._state_locks.pop(tid, None)
            self._per_thread_state.pop(tid, None)
            self._drop_thread_results(tid)

        # LRU eviction: if still over cap, remove oldest idle entries
        while len(self._workers) > self._max_workers:
            idle = [(tid, e) for tid, e in self._workers.items() if not e["active"]]
            if not idle:
                break
            oldest_tid = min(idle, key=lambda x: x[1]["last_used"])[0]
            entry = self._workers.pop(oldest_tid)
            self._spawn_cleanup_task(entry["worker"].stop())
            self._state_locks.pop(oldest_tid, None)
            self._per_thread_state.pop(oldest_tid, None)
            self._drop_thread_results(oldest_tid)

    def _evict_memory_bindings(self) -> None:
        now = datetime.now()
        idle = sorted(
            (tid for tid in self._memory_bindings
             if not (self._run_locks.get(tid) and self._run_locks[tid].locked())),
            key=lambda tid: self._binding_last_used[tid],
        )
        for tid in idle:
            expired = (now - self._binding_last_used[tid]).total_seconds() > self._worker_ttl_seconds
            if expired or len(self._memory_bindings) > self._max_workers:
                self._memory_bindings.pop(tid, None)
                self._binding_last_used.pop(tid, None)
                entry = self._workers.pop(tid, None)
                if entry:
                    self._spawn_cleanup_task(entry["worker"].stop())
                self._state_locks.pop(tid, None)
                self._per_thread_state.pop(tid, None)
                self._drop_thread_results(tid)

    async def _save_binding(self, thread_id, binding):
        from copy import deepcopy
        if self._session_binding_store is not None:
            await self._session_binding_store.save(thread_id, deepcopy(binding))
        else:
            self._memory_bindings[thread_id] = deepcopy(binding)
            self._binding_last_used[thread_id] = datetime.now()

    async def clear_session(self, thread_id: str) -> None:
        """Stop and remove the session worker for a thread."""
        self._memory_bindings.pop(thread_id, None)
        self._binding_last_used.pop(thread_id, None)
        entry = self._workers.pop(thread_id, None)
        if entry:
            await entry["worker"].stop()
        self._state_locks.pop(thread_id, None)
        # see _evict_workers: _run_locks intentionally not evicted (only full
        # ``shutdown`` clears the map).
        self._per_thread_state.pop(thread_id, None)
        self._drop_thread_results(thread_id)

    def run(
        self, input_data: RunAgentInput, *, trusted_guidance: bool = False,
    ) -> AsyncIterator[BaseEvent]:
        """Run the agent. Only a host that has authorized this run may set trusted_guidance.

        While the run is open and nothing has been sent for ``heartbeat_interval``
        seconds (a long tool call, say), a keepalive ``CUSTOM`` event named
        ``HEARTBEAT_EVENT_NAME`` is sent so hosts and proxies do not take the
        quiet run for a dead connection.
        """
        return with_heartbeat(
            self._run_events(input_data, trusted_guidance=trusted_guidance),
            self._heartbeat_interval,
        )

    async def _run_events(
        self, input_data: RunAgentInput, *, trusted_guidance: bool = False,
    ) -> AsyncIterator[BaseEvent]:
        from .utils import process_messages

        guidance = ""
        if self._run_guidance:
            input_data, guidance = prepare_run_guidance(input_data, trusted=trusted_guidance)

        thread_id = input_data.thread_id or str(uuid.uuid4())
        run_id = input_data.run_id or str(uuid.uuid4())
        result_key = (thread_id, run_id)

        # Validate and convert the prompt before touching the thread's live
        # SessionWorker. Unsupported content is an input error, not evidence
        # that the existing Claude CLI session is broken.
        try:
            if getattr(input_data, 'resume', None) or (input_data.messages and input_data.messages[-1].role == 'tool'):
                prompt = ""
            else:
                prompt, _ = process_messages(input_data)
        except Exception as e:
            logger.exception("Invalid input for run %s on thread=%s", run_id, thread_id)
            yield RunErrorEvent(
                type=EventType.RUN_ERROR,
                thread_id=thread_id,
                run_id=run_id,
                message=str(e),
            )
            return

        # ── Run-admission serialization (Fix 1) ──
        # Acquire the per-thread RUN lock at admission — BEFORE worker.query() /
        # RUN_STARTED — and hold it across the WHOLE run, releasing in the
        # ``finally`` (and therefore on every ``except`` path too). Effect: a
        # second run on the same thread_id waits here until the first emits
        # RUN_FINISHED and releases; different thread_ids stay concurrent (the
        # lock is per-thread). This is a DISTINCT lock from ``_state_locks``
        # (acquired mid-stream on the state-update-tool path); reusing the
        # non-reentrant state-lock would self-deadlock. Lock ordering is fixed:
        # run-lock OUTERMOST, state-lock INNERMOST.
        # Acquire the CURRENT lock entry, then re-validate identity: if the entry
        # in ``_run_locks`` changed while we were parked (defense-in-depth against
        # any residual repopulation race — note eviction no longer pops the lock,
        # so this loop normally runs once), release the stale lock and retry on
        # the current one. Loop until we hold the lock that is actually the live
        # ``_run_locks[thread_id]``, so no two runs can ever hold "the" run-lock
        # for the same thread at once.
        self._evict_memory_bindings()
        while True:
            run_lock = self._run_locks.setdefault(thread_id, asyncio.Lock())
            await run_lock.acquire()
            if self._run_locks.get(thread_id) is run_lock:
                break
            # A different lock is now the live entry; we acquired a stale one.
            run_lock.release()

        # Re-seed per-thread state for THIS run, now that we hold the thread
        # exclusively. Fresh ``input_data.state`` REPLACES any prior thread state
        # (documented reset semantics); doing it under the run-lock keeps the
        # reset per-run rather than racing a peer's seed. ``_per_run_result`` is
        # keyed per-run so a serialized peer can never clobber it (Fix 4).
        self._per_thread_state[thread_id] = input_data.state
        self._per_run_result[result_key] = None

        # Set True only once this run has been counted into a worker's
        # ``active_runs`` refcount, so the ``finally`` block decrements exactly
        # the runs it incremented. The fail-loud dead-worker-with-live-peer path
        # below returns WITHOUT counting itself in, so it must leave this False
        # to avoid decrementing the peer's refcount. (Item 7a)
        counted_in = False
        recovery = None
        # This run's send_file-by-path handler, when Claude is offered `path`.
        file_sender = None
        if self._openbot is not None:
            problem = run_assertion_problem(input_data)
            if problem:
                logger.warning("OpenBot is configured, but %s: files cannot be uploaded or downloaded "
                               "in run %s, and send_file takes contents only.", problem, run_id)
        recovery_prompts = []
        loopback = None
        # Options this run built, and the ones it handed to a SessionWorker. A
        # worker removes its own prompt file when it ends; options that never
        # reached one (an early return, an error, a cancellation, or the native
        # path, whose process ends with the run) are released in ``finally``.
        built_options = None
        # Frontend tools that could not become tools Claude is offered, told to the client.
        unsupported_tools: list[dict] = []
        worker_options = None
        worker = None
        query_finished = False
        drain_task = None

        def retire_worker(*, drained=False):
            nonlocal loopback
            if worker is None or self._workers.get(thread_id, {}).get("worker") is not worker:
                return
            # A plain worker may hold the thread's only native session ID.
            session_id = getattr(worker, "session_id", None)
            if (recovery is None and self._session_binding_store is None
                    and thread_id not in self._memory_bindings and session_id):
                self._memory_bindings[thread_id] = SessionBinding(session_id, self._execution_profile)
                self._binding_last_used[thread_id] = datetime.now()
            self._workers.pop(thread_id)
            endpoint, loopback = loopback, None

            async def retire():
                try:
                    if drained:
                        await worker.stop()
                    else:
                        await worker.stop(timeout=0)
                finally:
                    if endpoint is not None:
                        await endpoint.close()

            self._spawn_cleanup_task(retire())

        async def drain():
            if self._workers.get(thread_id, {}).get("worker") is not worker:
                return
            drained = await worker.abandon_inflight(self._ABANDON_TIMEOUT_SECONDS)
            if not drained:
                logger.warning("Retiring unresponsive worker for thread=%s", thread_id)
            if not drained or loopback is not None:
                retire_worker(drained=drained)

        def start_drain():
            nonlocal drain_task
            if (drain_task is None and worker is not None
                    and self._workers.get(thread_id, {}).get("worker") is worker):
                drain_task = self._spawn_cleanup_task(drain())

        # Task tool calls with an AG-UI activity still open. ``_stream_claude_sdk``
        # fills this and drains it on every path it survives, but a timeout or an
        # exception tears that generator down mid-stream — so run(), which owns
        # the terminal event, holds the registry and closes whatever is left
        # before RUN_ERROR. Otherwise an aborted run leaves the subagent widget
        # at "running" with no terminal delta behind it.
        open_task_activities: dict = {}
        # Tool calls the client saw start and not end, in order; ended before
        # RUN_ERROR when a timeout or an error cuts the stream off mid-call.
        open_tool_calls: dict[str, None] = {}

        def end_open_tool_calls():
            events = [ToolCallEndEvent(type=EventType.TOOL_CALL_END, tool_call_id=call_id)
                      for call_id in open_tool_calls]
            open_tool_calls.clear()
            return events

        try:
            if self._native_child_recovery is not None:
                from .native_recovery import NativeChildRecovery
                binding = await self._session_binding_store.load(thread_id) if self._session_binding_store else self._memory_bindings.get(thread_id)
                requested = _forwarded_props(input_data).get("resume")
                if binding and requested and requested != binding.session_id:
                    raise ValueError("Requested session conflicts with the durable thread binding")
                profile = binding.profile if binding else self._execution_profile
                profile_options = await self._resolve_profile(profile) if self._resolve_profile else {}
                options = self.build_options(input_data, thread_id=thread_id, profile_options=profile_options,
                                             unsupported_tools=unsupported_tools)
                built_options = options
                if self._run_guidance:
                    self._apply_run_guidance(options, guidance)
                options.resume = binding.session_id if binding else (requested or options.resume)
                options.session_id = None if options.resume else (options.session_id or str(uuid.uuid4()))
                proxy = options.mcp_servers.get(AG_UI_MCP_SERVER_NAME) if isinstance(options.mcp_servers, dict) else None
                if isinstance(proxy, dict) and proxy.get('type') == 'sdk':
                    loopback = LoopbackMcpServer(proxy)
                    options.mcp_servers = {**options.mcp_servers, AG_UI_MCP_SERVER_NAME: await loopback.start()}
                async def execute_state(call):
                    result = await create_state_management_tool().handler(call['input'])
                    return dict(content='\n'.join(b['text'] for b in result['content']), is_error=bool(result.get('isError')))
                native = NativeChildRecovery(self._native_child_recovery, {STATE_MANAGEMENT_TOOL_FULL_NAME: execute_state})
                yield RunStartedEvent(type=EventType.RUN_STARTED, thread_id=thread_id, run_id=run_id)
                for notice in unsupported_tools:
                    yield CustomEvent(type=EventType.CUSTOM, name="claude:unsupported_tool", value=notice)
                native_stream = _with_query_deadline(native.run(input_data, options, prompt), self._query_timeout_seconds)
                if isinstance(native_stream, _QueryDeadline):
                    # Stop native execution at the deadline even while the
                    # reader is paused; the next pull reports the RUN_ERROR.
                    native_stream.call_at_deadline(native.stop)
                try:
                    async for event in self._stream_claude_sdk(native_stream, thread_id, run_id, input_data, {t.name for t in input_data.tools}, open_task_activities):
                        if isinstance(event, ToolCallStartEvent):
                            open_tool_calls[event.tool_call_id] = None
                        elif isinstance(event, ToolCallEndEvent):
                            open_tool_calls.pop(event.tool_call_id, None)
                        yield event
                finally:
                    if isinstance(native_stream, _QueryDeadline):
                        native_stream.disarm()
                    native.stop()
                if native.session_id:
                    await self._save_binding(thread_id, SessionBinding(native.session_id, profile))
                result = self._per_run_result.get(result_key) or {}
                if result.get("is_error"):
                    raise RuntimeError(result.get("result") or "SDK run failed")
                yield RunFinishedEvent(type=EventType.RUN_FINISHED, thread_id=thread_id, run_id=run_id, **({"outcome": native.outcome} if native.outcome else {}))
                return
            # A live ClaudeSDKClient cannot change its startup prompt. Use the
            # existing fresh-worker resume path even for runs without tools.
            # So does a run offered OpenBot's download tool: it is bound to this
            # request's run assertion, which a reused client would keep.
            if (self._run_guidance or self._session_binding_store is not None
                    or input_data.tools or self._defer_tools or self._offers_download(input_data)
                    or thread_id in self._memory_bindings or getattr(input_data, 'resume', None)
                    or (input_data.messages and input_data.messages[-1].role == 'tool')):
                from copy import deepcopy
                from claude_agent_sdk import get_session_info, HookMatcher
                from claude_agent_sdk import get_session_info_from_store
                binding = deepcopy(await self._session_binding_store.load(thread_id)) if self._session_binding_store is not None else deepcopy(self._memory_bindings.get(thread_id))
                if binding is None and self._session_binding_store is None:
                    previous_worker = self._workers.get(thread_id, {}).get("worker")
                    previous_session = getattr(previous_worker, "session_id", None)
                    if previous_session:
                        binding = SessionBinding(previous_session, self._execution_profile)
                requested = _forwarded_props(input_data).get("resume")
                if requested and not isinstance(requested, str):
                    raise ValueError("resume must be the original session UUID")
                if binding and requested and requested != binding.session_id:
                    raise ValueError("Requested session conflicts with the durable thread binding")
                if not binding and requested:
                    binding = SessionBinding(requested, self._execution_profile)
                profile = binding.profile if binding else self._execution_profile
                profile_options = await self._resolve_profile(profile) if self._resolve_profile else {}
                tools = binding.frontend_tools if binding and binding.pending and binding.frontend_tools is not None else [tool.model_dump() for tool in input_data.tools]
                # Settings can change between runs, so each run looks anew, off the event loop.
                settings_hook = await asyncio.to_thread(self._settings_hook_on_send_file, tools, input_data,
                                                        self._host_options(profile_options))
                restored_input = input_data.model_copy(update={'tools': self._resumed_tools(binding, tools, input_data, settings_hook)})
                options = self.build_options(restored_input, thread_id=thread_id, profile_options=profile_options,
                                             unsupported_tools=unsupported_tools,
                                             resolve_frontend_result=lambda name, args: recovery.resolve_frontend_result(name, args),
                                             settings_hook=settings_hook)
                built_options = options
                # The schema is the saved one (the deferred call replays against
                # it); a new upload follows the current request's tools.
                if (getattr(options, _SEND_FILE_PATH_OFFERED, False)
                        and not any(offers_file_id(tool) for tool in input_data.tools)):
                    file_sender = _PathRefuser(
                        getattr(options, "cwd", None),
                        wait_seconds=self._send_file_wait_seconds(),
                        reason=self._unsendable_path_reason(input_data),
                    )
                else:
                    file_sender = self._file_sender(restored_input, options, binding, settings_hook)
                if file_sender is not None:
                    self._file_senders[thread_id] = file_sender
                if self._run_guidance:
                    self._apply_run_guidance(options, guidance)
                native_history = None
                async def load_native_history():
                    from claude_agent_sdk import get_session_messages, get_session_messages_from_store
                    directory = str(options.cwd) if options.cwd else None
                    if options.session_store:
                        messages = await get_session_messages_from_store(options.session_store, binding.session_id, directory)
                    else:
                        messages = get_session_messages(binding.session_id, directory=directory)
                    return messages
                # Clear abandoned children first so a binding left with only its
                # pending call still gets the sibling check below. Persist
                # before the SDK starts so a failed run cannot restore the block.
                # RecoveryRun.restore does not clear abandoned children (it
                # rejects a binding still holding them); RecoveryRun.observe and
                # observe_tool_result update the list only from what this run sees.
                if clear_stale_children(binding, input_data):
                    await self._save_binding(thread_id, binding)
                if binding and binding.pending and not binding.unsupported_pending_tools:
                    native_history = await load_native_history()
                    unresolved = unresolved_tool_uses(native_history)
                    if len(unresolved) > 1 and any(call['id'] == binding.pending['id'] for call in unresolved):
                        binding.unsupported_pending_tools = unresolved
                        await self._save_binding(thread_id, binding)
                async def load_history():
                    return historical_tool_results(native_history if native_history is not None else await load_native_history())
                recovery = await RecoveryRun.restore(binding, input_data, self._defer_tools, load_history)
                proxy = options.mcp_servers.get(AG_UI_MCP_SERVER_NAME) if isinstance(options.mcp_servers, dict) else None
                if isinstance(proxy, dict) and proxy.get('type') == 'sdk':
                    loopback = LoopbackMcpServer(proxy)
                    options.mcp_servers = {**options.mcp_servers, AG_UI_MCP_SERVER_NAME: await loopback.start()}
                if binding:
                    if options.fork_session or options.resume_session_at or options.continue_conversation:
                        raise ValueError("Original-session recovery cannot fork, rewind or continue the newest session")
                    options.resume = binding.session_id
                    options.fork_session = False
                    options.extra_args = {**(options.extra_args or {}), "await-initialize": None}
                    if options.session_store:
                        info = await get_session_info_from_store(options.session_store, binding.session_id, str(options.cwd) if options.cwd else None)
                    else:
                        info = get_session_info(binding.session_id, directory=str(options.cwd) if options.cwd else None)
                    if info is None:
                        raise ValueError("Original SDK session is unavailable. Restore its transcript/store and original working directory.")
                if binding and binding.pending and isinstance(options.mcp_servers, dict) and any(
                    isinstance(server, dict) and server.get('type') == 'sdk' and binding.pending['name'].startswith(f'mcp__{name}__')
                    for name, server in options.mcp_servers.items()
                ):
                    raise ValueError('This SDK cannot restore a deferred in-process MCP tool before startup. The saved call is retained but is not actionable; use a supported SDK fix before resuming.')
                if recovery.awaiting_decision:
                    yield RunStartedEvent(type=EventType.RUN_STARTED, thread_id=thread_id, run_id=run_id)
                    yield RunFinishedEvent(type=EventType.RUN_FINISHED, thread_id=thread_id, run_id=run_id, outcome=recovery.outcome)
                    return
                # Save before acknowledging deferral; cancellation may never
                # deliver a terminal result. Serialize concurrent hook saves.
                host_send_file_hooks: list = []
                if recovery.frontend_result is not None:
                    options.hooks = _hooks_keeping_input(options.hooks, binding.pending['id'])
                # The host's PreToolUse hooks that may match send_file are
                # asked by this hook, before it uploads anything (the CLI asks
                # all hooks at once, so this one could not wait for theirs).
                if file_sender is not None:
                    options.hooks, host_send_file_hooks = _send_file_hooks_first(options.hooks)
                    file_sender.host_hooks_first = bool(host_send_file_hooks)

                async def durable_hook(hook_input, tool_use_id, context):
                    host_answers: list = []
                    upload_input = hook_input
                    if (host_send_file_hooks and isinstance(hook_input, dict)
                            and hook_input.get('hook_event_name') == 'PreToolUse'
                            and hook_input.get('tool_name') == SEND_FILE_FULL_NAME):
                        stopped, host_answers = await _ask_host_hooks(host_send_file_hooks, hook_input, tool_use_id, context)
                        if stopped is not None:
                            # Nothing is uploaded for it, and the client never sees it.
                            call_id = hook_input.get('tool_use_id') or tool_use_id
                            if call_id and file_sender is not None:
                                file_sender.refuse(call_id, _reason_of(stopped))
                            return stopped
                        updated = next((answer['hookSpecificOutput']['updatedInput'] for answer in reversed(host_answers)
                                        if isinstance(answer.get('hookSpecificOutput'), dict)
                                        and isinstance(answer['hookSpecificOutput'].get('updatedInput'), dict)), None)
                        if updated is not None:
                            upload_input = {**hook_input, 'tool_input': updated}
                        # The CLI asks nobody about a call the adapter defers, so an
                        # upload a host hook wants approved is refused. A replayed
                        # call uploads nothing.
                        if (file_sender is not None and file_sender.uploads(upload_input.get('tool_input'))
                                and any(isinstance(answer.get('hookSpecificOutput'), dict)
                                        and answer['hookSpecificOutput'].get('permissionDecision') == 'ask'
                                        for answer in host_answers)):
                            call_id = hook_input.get('tool_use_id') or tool_use_id
                            pending = recovery.binding.pending if recovery.binding else None
                            if not pending or pending.get('id') != call_id:
                                reason = "This upload requires approval. Nothing was sent."
                                if call_id:
                                    file_sender.refuse(call_id, reason)
                                return _denial(reason)
                    # A send_file whose file could not be sent is denied
                    # before it can be deferred (and saved) as pending.
                    refused = await self._send_file_refusal(file_sender, recovery, upload_input, tool_use_id=tool_use_id)
                    if refused is not None:
                        return _with_host_answers(refused, host_answers)
                    async with recovery.save_lock:
                        output = await recovery.hook(hook_input, tool_use_id, context)
                        if recovery.checkpoint_deferred(hook_input.get('session_id'), profile):
                            await self._save_binding(thread_id, recovery.binding)
                        return _with_host_answers(output, host_answers)
                matcher_timeout = self._file_hook_timeout(file_sender) if file_sender else None
                if matcher_timeout is not None:
                    # Time for the host's hooks this hook asks first, each under its matcher's timeout.
                    matcher_timeout += sum(math.ceil(_matcher_field(matcher, "timeout") or _DEFAULT_HOOK_TIMEOUT_SECONDS)
                                           * len(_matcher_field(matcher, "hooks") or [])
                                           for matcher in host_send_file_hooks)
                options.hooks = {**(options.hooks or {}), "PreToolUse": [*(options.hooks or {}).get("PreToolUse", []), HookMatcher(hooks=[durable_hook], timeout=matcher_timeout)]}
                if (recovery.frontend_result is not None and options.can_use_tool is None
                        and options.permission_prompt_tool_name is None
                        and "permission-prompt-tool" not in (options.extra_args or {})):
                    # An `ask` rule holds for the replayed call too, though its hook allows it. With
                    # nobody to ask, the CLI would deny it and the client's result would be lost.
                    options.hooks["PermissionRequest"] = [*options.hooks.get("PermissionRequest", []),
                                                          HookMatcher(hooks=[recovery.permission_hook])]
                if recovery.decision:
                    # Resume replays the deferred call automatically. Sending an
                    # empty user message would enqueue an extra model turn.
                    recovery_prompts = [process_messages(input_data.model_copy(update={"messages": [message]}))[0]
                                        for message in recovery_user_messages(input_data, binding.pending["id"])]
                    prompt = None
                # Recovery owns a new SDK process for each run so hooks and restored
                # execution configuration cannot be retained from a previous run.
                previous = self._workers.pop(thread_id, None)
                if previous:
                    await previous["worker"].stop()

            # Get or create worker for this thread.
            # Guard against a poisoned cache entry: if a previously-cached
            # worker's background task has died (e.g. client.connect() failed),
            # reusing it would hang forever on a queue nothing drains. Evict the
            # dead worker and fall through to creating a fresh one.
            entry = self._workers.get(thread_id)
            if entry is not None and not entry["worker"].is_alive():
                if entry.get("active_runs", 0) > 0:
                    # DEFENSE-IN-DEPTH / UNREACHABLE under run-admission
                    # serialization (Fix 1): the per-thread run-lock admits one
                    # run at a time, so while THIS run holds the lock no peer run
                    # on the same thread can be mid-stream (``active_runs`` is
                    # per-thread and capped at 1). This branch is retained as a
                    # belt-and-suspenders guard in case that invariant is ever
                    # violated by a future change. If somehow a peer IS streaming
                    # on this (now-dead) worker, we are wedged between two
                    # unacceptable options:
                    #   * REUSE the dead worker — querying it would hang this
                    #     arriving run forever (the peer's exited run-loop will
                    #     never service our output queue).
                    #   * EVICT (pop+stop) the shared entry — that tears the
                    #     worker out from under the live peer (item-7 violation).
                    # So FAIL LOUD instead: surface a descriptive RunErrorEvent
                    # and stop, leaving the peer's entry (and its refcount)
                    # completely untouched. ``counted_in`` stays False so the
                    # ``finally`` block does NOT decrement the peer's refcount.
                    logger.error(
                        f"Worker for thread={thread_id} is dead but a peer run is "
                        f"still active (active_runs={entry.get('active_runs')}); "
                        f"failing this run loudly rather than reusing (hang risk) "
                        f"or evicting (would corrupt the live peer)"
                    )
                    yield RunErrorEvent(
                        type=EventType.RUN_ERROR,
                        thread_id=thread_id,
                        run_id=run_id,
                        message=(
                            f"cannot start run on thread {thread_id}: its worker "
                            f"has terminated while another run is still active"
                        ),
                    )
                    return
                else:
                    logger.warning(
                        f"Evicting dead worker for thread={thread_id} (task terminated); creating fresh worker"
                    )
                    dead_entry = self._workers.pop(thread_id, None)
                    if dead_entry is not None:
                        await dead_entry["worker"].stop()
                    self._state_locks.pop(thread_id, None)
                    entry = None

            if entry is None:
                if recovery is None:
                    options = self.build_options(input_data, thread_id=thread_id, unsupported_tools=unsupported_tools)
                    built_options = options
                worker = SessionWorker(thread_id, options)
                worker_options = options
                await worker.start()
                # ``active_runs`` is a refcount of in-flight run() invocations
                # sharing this worker. A plain ``active`` bool wedged on
                # concurrent reuse: the first run to finish flipped it False
                # while a second run was still streaming, making the worker
                # evictable mid-stream. The bool is kept (derived from the
                # count) for callers/tests that read it. (Item 7a)
                entry = {"worker": worker, "last_used": datetime.now(), "active": True, "active_runs": 1}
                self._workers[thread_id] = entry
                counted_in = True
                self._evict_workers()
                logger.debug(f"Created worker for thread={thread_id}")
            else:
                entry["active_runs"] = entry.get("active_runs", 0) + 1
                counted_in = True
                entry["active"] = True
                entry["last_used"] = datetime.now()
                worker = entry["worker"]
                logger.debug(f"Reusing worker for thread={thread_id}")

            message_stream = worker.query(prompt, session_id=thread_id)
            if recovery is not None:
                message_stream = self._resume_with_user_input(worker, message_stream, recovery, thread_id, profile, recovery_prompts)

            # Log parent_run_id if provided (for branching/time travel tracking)
            if input_data.parent_run_id:
                logger.debug(
                    f"Run {run_id[:8]}... is branched from parent run {input_data.parent_run_id[:8]}..."
                )
            
            # Emit RUN_STARTED
            yield RunStartedEvent(
                type=EventType.RUN_STARTED,
                thread_id=thread_id,
                run_id=run_id,
                protocol_version=PROTOCOL_VERSION,
                parent_run_id=input_data.parent_run_id,
                input={
                    "thread_id": thread_id,
                    "run_id": run_id,
                    "parent_run_id": input_data.parent_run_id,
                    "messages": input_data.messages,
                    "tools": input_data.tools,
                    "state": input_data.state,
                    "context": input_data.context,
                    "forwarded_props": input_data.forwarded_props,
                }
            )
            
            for notice in unsupported_input_parts(input_data):
                yield CustomEvent(type=EventType.CUSTOM, name="claude:unsupported_input", value=notice)
            for notice in unsupported_tools:
                yield CustomEvent(type=EventType.CUSTOM, name="claude:unsupported_tool", value=notice)

            # Extract frontend tool names for halt detection
            frontend_tool_names = set(extract_tool_names(input_data.tools)) if input_data.tools else set()
            if frontend_tool_names:
                logger.debug(f"Frontend tools detected: {frontend_tool_names}")
            
            # Emit initial state snapshot if provided
            if input_data.state is not None:
                yield StateSnapshotEvent(
                    type=EventType.STATE_SNAPSHOT,
                    snapshot=input_data.state
                )
            
            message_stream = _with_query_deadline(message_stream, self._query_timeout_seconds)
            deadline = message_stream if isinstance(message_stream, _QueryDeadline) else None
            if deadline is not None:
                def at_deadline(sender=file_sender):
                    start_drain()
                    if sender is not None:
                        # An upload still running stops at the deadline too.
                        sender.close(f"The run reached its {self._query_timeout_seconds:g}-second limit "
                                     "before the file was sent. Nothing was sent.")
                deadline.call_at_deadline(at_deadline)
            try:
                async for event in self._stream_claude_sdk(
                    message_stream, thread_id, run_id, input_data,
                    frontend_tool_names, open_task_activities,
                    abandoned_children=recovery.abandoned_children if recovery else None,
                    file_sender=file_sender,
                ):
                    if isinstance(event, ToolCallStartEvent):
                        open_tool_calls[event.tool_call_id] = None
                    elif isinstance(event, ToolCallEndEvent):
                        open_tool_calls.pop(event.tool_call_id, None)
                    yield event
                    # Once the SDK stream has ended the query is complete; a
                    # pause at the final snapshot is not a timeout.
                    if drain_task is not None and not (deadline is not None and deadline.exhausted):
                        raise TimeoutError()
            except TimeoutError:
                start_drain()
                raise
            else:
                query_finished = True
            finally:
                if deadline is not None:
                    deadline.disarm()
            
            # Terminal event — owned by run(), one per run. On a turn whose
            # ResultMessage carried is_error (API failure, #2145) RUN_ERROR
            # REPLACES RUN_FINISHED: AG-UI's verifyEvents rejects any event
            # after RUN_ERROR, so the two terminals are mutually exclusive,
            # matching the except paths below. The worker is NOT evicted here —
            # the stream completed cleanly, so the CLI session stays reusable
            # (unlike the exception paths).
            run_result = self._per_run_result.get(result_key) or {}
            if run_result.get("is_error"):
                api_error_status = run_result.get("api_error_status")
                logger.error(
                    f"Run {run_id} on thread={thread_id} ended with an API error"
                    + (f" (status {api_error_status})" if api_error_status is not None else "")
                )
                yield RunErrorEvent(
                    type=EventType.RUN_ERROR,
                    thread_id=thread_id,
                    run_id=run_id,
                    message=run_result.get("result") or "The run ended with an API error.",
                    code=str(api_error_status) if api_error_status is not None else None,
                )
            else:
                # Emit RUN_FINISHED — read THIS run's own result (keyed per-run,
                # so a serialized peer on the same thread cannot have clobbered
                # it). (Fix 4)
                yield RunFinishedEvent(
                    type=EventType.RUN_FINISHED,
                    thread_id=thread_id,
                    run_id=run_id,
                    result=self._per_run_result.get(result_key, None),
                    **({"outcome": recovery.outcome} if recovery and recovery.outcome else {}),
                )
            
        except asyncio.TimeoutError as e:
            logger.error(f"Query timeout in run for thread={thread_id}: {e}")
            for end_event in end_open_tool_calls():
                yield end_event
            for activity_event in close_open_task_activities(open_task_activities):
                yield activity_event
            yield RunErrorEvent(
                type=EventType.RUN_ERROR,
                thread_id=thread_id,
                run_id=run_id,
                message=f"Query timed out after {self._query_timeout_seconds}s",
            )
        except Exception as e:
            logger.exception("Error in run %s on thread=%s", run_id, thread_id)
            # Evict the broken worker — but ONLY if this is the last in-flight run
            # sharing it. The ``active_runs > 1`` guard below is DEFENSE-IN-DEPTH /
            # UNREACHABLE under run-admission serialization (Fix 1): the per-thread
            # run-lock caps a thread's concurrent runs at 1, so when this run
            # errors there is no peer run still streaming on the same thread, and
            # the ``else`` branch (pop + stop the solo worker) is the live path.
            # The guard is retained so that, were serialization ever broken,
            # tearing the worker down here would not yank it out from under a peer;
            # instead we would leave the shared entry intact and let the
            # ``finally`` block decrement this run's refcount exactly once. (Item 7a)
            entry = self._workers.get(thread_id)
            if entry is not None and entry.get("active_runs", 1) > 1:
                logger.warning(
                    f"Run errored but a peer run is still active on thread={thread_id}; "
                    f"keeping shared worker (active_runs={entry.get('active_runs')})"
                )
            else:
                broken_entry = self._workers.pop(thread_id, None)
                if broken_entry:
                    await broken_entry["worker"].stop()
                self._state_locks.pop(thread_id, None)
                self._per_thread_state.pop(thread_id, None)
                self._drop_thread_results(thread_id)
            for end_event in end_open_tool_calls():
                yield end_event
            for activity_event in close_open_task_activities(open_task_activities):
                yield activity_event
            yield RunErrorEvent(
                type=EventType.RUN_ERROR,
                thread_id=thread_id,
                run_id=run_id,
                message=str(e),
            )
        finally:
            if file_sender is not None:
                # Nothing is uploaded or forwarded after the run; a hook still
                # waiting on a call is answered now.
                file_sender.close("The run ended before the file was sent. Nothing was sent.")
                if self._file_senders.get(thread_id) is file_sender:
                    del self._file_senders[thread_id]
            # Only decrement if THIS run was counted into the refcount. The
            # fail-loud dead-worker-with-live-peer path returns early without
            # counting itself in (``counted_in`` stays False), so it must not
            # decrement — doing so would corrupt the live peer's refcount. (Item 7a)
            entry = self._workers.get(thread_id)
            if entry and counted_in:
                # Decrement the in-flight refcount. Under run-admission
                # serialization (Fix 1) ``active_runs`` for a given thread is
                # capped at 1, so this normally takes it 1 -> 0; the
                # multi-run-sharing semantics below are DEFENSE-IN-DEPTH for the
                # (now-unreachable) case of concurrent same-thread runs. As coded,
                # the worker only becomes idle (and thus evictable) once ALL runs
                # counted into it have finished, so a peer run could never be
                # evicted mid-stream even if serialization were bypassed. (Item 7a)
                remaining = entry.get("active_runs", 1) - 1
                entry["active_runs"] = max(remaining, 0)
                entry["active"] = entry["active_runs"] > 0
                entry["last_used"] = datetime.now()

            try:
                if worker is not None and not query_finished:
                    start_drain()
                    if drain_task is not None:
                        try:
                            await asyncio.shield(drain_task)
                        except BaseException:
                            retire_worker()
                            raise
                if loopback is not None:
                    # Disconnect the SDK before stopping its tool transport.
                    owned_entry = self._workers.pop(thread_id, None)
                    try:
                        if owned_entry:
                            await owned_entry['worker'].stop()
                    finally:
                        await loopback.close()
            finally:
                try:
                    if built_options is not None and built_options is not worker_options:
                        prompt_files.release(built_options)
                finally:
                    # Whatever cleanup above does, the thread's next run must
                    # not wait forever on this lock.
                    self._per_run_result.pop(result_key, None)
                    run_lock.release()
                    self._evict_memory_bindings()

    async def _resume_with_user_input(self, worker, stream, recovery, thread_id, profile, prompts):
        # Drain the original tool's response first. Each subsequent query is a
        # genuine user turn on the same SDK client/session, never a Continue stub.
        from claude_agent_sdk import ResultMessage
        failed = False
        async for message in self._observe_recovery(stream, recovery, thread_id, profile):
            if isinstance(message, ResultMessage):
                failed = message.is_error
            yield message
        if failed:
            return
        for prompt in prompts:
            async for message in self._observe_recovery(worker.query(prompt, session_id=thread_id), recovery, thread_id, profile):
                if isinstance(message, ResultMessage):
                    failed = message.is_error
                yield message
            if failed:
                return

    async def _observe_recovery(self, stream, recovery, thread_id, profile):
        from claude_agent_sdk import SystemMessage, ResultMessage, UserMessage, ToolResultBlock, AssistantMessage, ToolUseBlock
        async for message in stream:
            if isinstance(message, AssistantMessage) and message.parent_tool_use_id:
                for block in message.content:
                    if isinstance(block, ToolUseBlock):
                        recovery.observe_child_tool({'id': block.id, 'name': block.name, 'input': block.input}, message.parent_tool_use_id)
            if isinstance(message, UserMessage) and isinstance(message.content, list):
                for block in message.content:
                    if isinstance(block, ToolResultBlock) and recovery.observe_tool_result(block.tool_use_id, message.parent_tool_use_id):
                        async with recovery.save_lock:
                            await self._save_binding(thread_id, recovery.binding)
            session_id = None
            if isinstance(message, SystemMessage) and message.subtype == "init":
                session_id = message.data.get("session_id")
            elif isinstance(message, ResultMessage):
                session_id = message.session_id
            if session_id:
                recovery.observe(session_id, profile, message if isinstance(message, ResultMessage) else None)
                async with recovery.save_lock:
                    await self._save_binding(thread_id, recovery.binding)
                recovery.assert_supported()
            yield message

    def _openbot_run(self, input_data: Optional[RunAgentInput]) -> Optional[tuple[OpenBotConnection, str]]:
        """OpenBot's connection and this request's run assertion, when there are both."""
        if self._openbot is None or input_data is None:
            return None
        run_assertion = run_assertion_of(input_data)
        return (self._openbot, run_assertion) if run_assertion is not None else None

    def _offers_download(self, input_data: Optional[RunAgentInput]) -> bool:
        """Whether Claude is offered ``openbot_download_attachment`` in this run."""
        return self._openbot_run(input_data) is not None

    def _offers_send_file_path(self, tool_def: Any, input_data: Optional[RunAgentInput]) -> bool:
        """Whether Claude is offered this tool as OpenBot's send_file with a ``path``.

        Only when the adapter can upload the file: OpenBot is configured, the
        run carries its run assertion, and OpenBot offers ``fileId`` in this
        send_file (it does only to a Bot holding its own callback token).
        Otherwise Claude is offered send_file exactly as OpenBot declares it.
        Never under native child recovery: its child run installs PreToolUse
        and PostToolUse hooks of its own but not the send_file refusal hook,
        so a refused file could not be reported back to Claude.
        """
        return (self._native_child_recovery is None and self._offers_download(input_data)
                and offers_file_id(tool_def))

    def _settings_hook_on_send_file(self, tools: list | None, input_data: RunAgentInput | None, options: dict[str, Any]) -> str | None:
        """What in the run's Claude configuration may run a PreToolUse hook for send_file, or ask before it, logged.

        None when nothing does. The CLI runs such a hook at the same time as
        the adapter's own, so a file sent by path would be uploaded before it
        answers, and it asks nobody under an ``ask`` permission rule once the
        adapter's hook defers the call. send_file is then offered as OpenBot
        declares it. Looked for (reading files) only when send_file would be
        offered with a path.
        """
        from ag_ui.core import Tool
        if not any(self._send_file_with_path(Tool.model_validate(tool) if isinstance(tool, dict) else tool, input_data, log=False)
                   for tool in tools or []):
            return None
        source = settings_hook_covering(options, SEND_FILE_FULL_NAME)
        if source is not None:
            logger.warning("send_file is offered without `path` in this run, so Claude sends a file's contents: a "
                           "PreToolUse hook from Claude settings, a skill, a command or a subagent, or a permission "
                           "rule or policy, may apply to it, and an upload could not wait for the hook's answer or "
                           "for approval. Found in: %s", source)
        return source

    def _send_file_with_path(self, tool_def: Any, input_data: Optional[RunAgentInput], *, log: bool = True) -> Optional[Any]:
        """The send_file definition with ``path`` Claude is offered for ``tool_def``; None when it is offered as it is.

        build_options offers what this returns when it converts, and records
        on the options whether it did; _file_sender exists only then, so the
        two never disagree.
        """
        if not self._offers_send_file_path(tool_def, input_data):
            return None
        try:
            return send_file_tool_def(tool_def)
        except Exception:
            if log:
                logger.exception("Could not add `path` to send_file; offering it unchanged")
            return None

    def _file_sender(self, input_data: RunAgentInput, options: Any, binding: Any = None,
                     settings_hook: str | None = None) -> Optional[FileSender]:
        """This run's handler for ``send_file`` with a ``path``, when that is what Claude is offered.

        A resumed run that offers ``path`` only so its deferred call replays
        gets a handler that uploads nothing and refuses every new call naming
        a path (``_PathRefuser``).
        """
        openbot_run = self._openbot_run(input_data)
        if openbot_run is None or not getattr(options, _SEND_FILE_PATH_OFFERED, False):
            if self._replays_send_file_path(binding):
                return _PathRefuser(getattr(options, "cwd", None), wait_seconds=self._send_file_wait_seconds(),
                                    reason=self._unsendable_path_reason(input_data, settings_hook))
            return None
        connection, run_assertion = openbot_run
        return FileSender(getattr(options, "cwd", None), connection, run_assertion,
                          wait_seconds=self._send_file_wait_seconds())

    def _unsendable_path_reason(self, input_data: RunAgentInput, settings_hook: str | None = None) -> str:
        """Why send_file can't send a file by path in this run, as Claude is told it."""
        if self._openbot is None:
            return _unsendable_path_reason("OpenBot is not configured in this agent")
        problem = run_assertion_problem(input_data)
        if problem:
            return _unsendable_path_reason(problem)
        if settings_hook:
            return _unsendable_path_reason("a hook or a permission rule in this agent's Claude configuration may apply to send_file")
        return _unsendable_path_reason("send_file here takes no path")

    def _send_file_wait_seconds(self) -> float:
        """How long a send_file call may take to read and upload its file.

        The upload runs inside the run, so a set ``query_timeout_seconds``
        bounds it as well.
        """
        cap = self._query_timeout_seconds
        return min(SEND_FILE_WAIT_SECONDS, cap) if cap else SEND_FILE_WAIT_SECONDS

    @staticmethod
    def _file_hook_timeout(file_sender: FileSender) -> int:
        # The hook waits while a file is read and uploaded (FileSender.answer_hook),
        # far longer than the CLI's default hook timeout. The CLI's own timeout
        # is longer still, so the CLI never drops the hook's answer.
        return math.ceil(file_sender.wait_seconds) + SEND_FILE_HOOK_MARGIN_SECONDS

    @staticmethod
    def _replays_send_file_path(binding: Any) -> bool:
        """Whether the deferred call a resumed run replays is a send_file naming a path the adapter added.

        A host's own send_file declaring ``path`` is not OpenBot's
        (``offers_file_id`` excludes it), so its calls are left alone.
        """
        pending = binding.pending if binding else None
        return bool(pending and pending.get('name') == SEND_FILE_FULL_NAME
                    and isinstance(pending.get('input'), dict) and 'path' in pending['input']
                    and any(offers_file_id(tool) for tool in (binding.frontend_tools or ())))

    def _resumed_tools(self, binding: Any, tools: list, input_data: RunAgentInput, settings_hook: str | None = None) -> list:
        """The frontend tools a resumed run offers, from their saved or requested definitions.

        The deferred send_file call the run replays still names its path, so
        send_file keeps ``path`` even where this run cannot upload.
        """
        from ag_ui.core import Tool
        restored = [Tool.model_validate(tool) for tool in tools]
        if not self._replays_send_file_path(binding):
            return restored
        return [self._keep_send_file_path(tool, input_data, settings_hook) for tool in restored]

    def _keep_send_file_path(self, tool: Any, input_data: RunAgentInput, settings_hook: str | None = None) -> Any:
        """``tool`` with ``path`` kept, where it is OpenBot's send_file and this run would offer it without one.

        The CLI checks a replayed call against the schema the run offers, so a
        send_file deferred with a path must still accept one, even in a run that
        carries no run assertion, has OpenBot off or has a hook of the CLI's
        or an ``ask`` rule that may apply to send_file.
        """
        if (getattr(tool, 'name', None) != SEND_FILE_TOOL_NAME or not offers_file_id(tool)
                or (settings_hook is None and self._send_file_with_path(tool, input_data, log=False) is not None)):
            return tool
        try:
            return send_file_tool_def(tool)
        except Exception:
            logger.exception("Could not keep `path` in send_file for the replayed call")
            return tool

    @staticmethod
    async def _send_file_refusal(file_sender: Optional[FileSender], recovery: Any, hook_input: dict,
                                 *, tool_use_id: Optional[str] = None) -> Optional[dict]:
        """Decide a send_file call as the CLI is about to run it: a PreToolUse denial when its file could not be sent.

        A call naming a path has its file uploaded here, and only here: the CLI
        asks the hook only for a call it will run (one the host's permission
        rules let through), and the run's hook asks the host's own hooks
        first. A resumed run replays the call that was deferred, which was
        prepared in the run that made it, so the hook neither uploads for nor
        refuses it again. ``tool_use_id`` is the id the CLI passed beside the input, used
        when the input carries none. A call only this hook decides (one naming a
        path, or any when the host has hooks for it) that comes without any id
        cannot be matched to the call in the stream, so it is denied.
        """
        if file_sender is None or hook_input.get('hook_event_name') != 'PreToolUse' or hook_input.get('tool_name') != SEND_FILE_FULL_NAME:
            return None
        tool_use_id = hook_input.get('tool_use_id') or tool_use_id
        pending = recovery.binding.pending if recovery is not None and recovery.binding else None
        if tool_use_id and pending and pending.get('id') == tool_use_id:
            return None
        if not tool_use_id:
            if not (_names_a_path(hook_input.get('tool_input')) or file_sender.host_hooks_first):
                return None
            logger.warning("A send_file call came to the PreToolUse hook without a tool_use_id; "
                           "it cannot be matched to the call in the stream, so it is denied")
            reason: Optional[str] = ("This send_file call came without a tool call id, so it could not be "
                                     "matched to the call Claude made. Nothing was sent.")
        else:
            # Only now, with the call about to run, is its file uploaded.
            reason = await file_sender.answer_hook(tool_use_id, hook_input.get('tool_input'))
        if reason is None:
            return None
        return {'hookSpecificOutput': {'hookEventName': 'PreToolUse', 'permissionDecision': 'deny', 'permissionDecisionReason': reason}}

    @staticmethod
    def _apply_run_guidance(options: Any, guidance: str) -> None:
        """Add this run's guidance to the system prompt, rebuilt on every request.

        A preset, custom or string prompt takes the guidance through
        ``append_prompt`` with ``snapshot`` off. A prompt file stays a file, so a
        large one never becomes a single command-line argument: the guidance is
        written into a file of the adapter's own, and since the SDK carries
        ``snapshot`` only for preset and custom prompts, the CLI is told directly
        to rebuild it on every request.
        """
        prompt = options.system_prompt
        if not (isinstance(prompt, dict) and prompt.get("type") == "file"):
            options.system_prompt = append_prompt(prompt, guidance, cwd=options.cwd, refresh=True)
            return
        if guidance:
            text = append_prompt(prompt, guidance, cwd=options.cwd)["prompt"]
            written = prompt_files.materialize(text, user=getattr(options, "user", None))
            # The file build_options wrote, if any, is superseded before any process reads it.
            prompt_files.release(options)
            options.system_prompt = written
        options.extra_args = {**(options.extra_args or {}), "system-prompt-snapshot": "off"}

    def _host_options(self, profile_options: Any = None) -> dict[str, Any]:
        """The ClaudeAgentOptions fields the host set, over the adapter's defaults, before what a run adds."""
        # Start with sensible defaults
        merged_kwargs: dict[str, Any] = {
            "include_partial_messages": True,
            "stderr": lambda data: logger.debug(f"[Claude CLI stderr] {data.rstrip()}"),
            # Load no filesystem settings unless the caller asks for them.
            # claude-agent-sdk 0.2 treats an unset setting_sources as "load
            # everything", which pulls the host's ~/.claude settings and the
            # working directory's CLAUDE.md into every run; 0.1 loaded none.
            "setting_sources": [],
        }
        
        # Merge in provided options
        if self._options is not None:
            if isinstance(self._options, dict):
                # Dict format - merge directly
                for key, value in self._options.items():
                    if value is not None:
                        merged_kwargs[key] = value
                           
            else:
                # ClaudeAgentOptions object - extract attributes
                # Try Pydantic v2 style first
                if hasattr(self._options, "model_dump"):
                    base_dict = self._options.model_dump(exclude_none=True)
                    merged_kwargs.update(base_dict)
                # Fall back to Pydantic v1 style
                elif hasattr(self._options, "dict"):
                    base_dict = self._options.dict(exclude_none=True)
                    merged_kwargs.update(base_dict)
                # Fall back to __dict__ for plain dataclasses/objects
                elif hasattr(self._options, "__dict__"):
                    for key, value in self._options.__dict__.items():
                        if not key.startswith("_") and value is not None:
                            merged_kwargs[key] = value
        logger.debug(f"Merged kwargs: {merged_kwargs}")
        
        if profile_options is not None:
            merged_kwargs.update(profile_options if isinstance(profile_options, dict) else vars(profile_options))
        return merged_kwargs

    def build_options(self, input_data: Optional[RunAgentInput] = None, thread_id: Optional[str] = None, profile_options=None, resolve_frontend_result=None,
                      unsupported_tools: list | None = None, settings_hook: str | None = _NOT_LOOKED_UP) -> "ClaudeAgentOptions":
        """Build ClaudeAgentOptions from base config + RunAgentInput.

        ``unsupported_tools``, when given, gets ``{"toolName", "reason"}`` for
        each frontend tool that could not be offered to Claude.
        ``settings_hook`` is what ``_settings_hook_on_send_file`` found for this
        run, looked up here when left out: with one, send_file gets no ``path``.
        """
        from claude_agent_sdk import ClaudeAgentOptions, create_sdk_mcp_server

        merged_kwargs = self._host_options(profile_options)
        if settings_hook is _NOT_LOOKED_UP:
            settings_hook = self._settings_hook_on_send_file(input_data.tools if input_data else [], input_data, merged_kwargs)

        # Text for a prompt file of the adapter's own, written at the end.
        prompt_file_text: Optional[str] = None
        # Whether Claude is offered send_file with a path (set on the options).
        send_file_path_offered = False
        # Append state and context to the system prompt (not the user message).
        if input_data:
            addendum = build_state_context_addendum(input_data)
            if addendum:
                base = merged_kwargs.get("system_prompt")
                cwd = merged_kwargs.get("cwd")
                if isinstance(base, dict) and base.get("type") == "file":
                    # Keep a prompt file a file: as one --system-prompt argument
                    # the combined text could pass Linux's 128 KiB limit on a
                    # single argument and stop the CLI from starting. It is
                    # written once the rest of the options are built, below.
                    prompt_file_text = append_prompt(base, addendum, cwd=cwd)["prompt"]
                elif self._run_guidance or isinstance(base, dict):
                    # A preset or custom prompt is extended in its own field;
                    # formatting it into a string would send its settings to
                    # Claude as text and drop the preset.
                    merged_kwargs["system_prompt"] = append_prompt(base, addendum, cwd=cwd)
                else:
                    merged_kwargs["system_prompt"] = f"{base}\n\n{addendum}" if base else addendum
                logger.debug(f"Appended state/context ({len(addendum)} chars) to system_prompt")

        # OpenBot's attachment download, offered only when OpenBot is configured
        # and this run carries its signed statement of the run.
        openbot_run = self._openbot_run(input_data)
        if self._openbot is not None:
            merged_kwargs["env"] = {**(merged_kwargs.get("env") or {}), "OPENBOT_AGENT_TOKEN": ""}
        if openbot_run is not None and DOWNLOAD_FULL_NAME not in merged_kwargs.get("allowed_tools", []):
            merged_kwargs["allowed_tools"] = [*merged_kwargs.get("allowed_tools", []), DOWNLOAD_FULL_NAME]

        # Ensure ag_ui tools are always allowed (frontend tools + state management)
        if input_data and (input_data.state is not None or input_data.tools):
            allowed_tools = merged_kwargs.get("allowed_tools", [])
            tools_to_add = []
            
            # Add state management tool if state is provided
            if input_data.state is not None and STATE_MANAGEMENT_TOOL_FULL_NAME not in allowed_tools:
                tools_to_add.append(STATE_MANAGEMENT_TOOL_FULL_NAME)
            
            # Add frontend tools (prefixed with mcp__ag_ui__)
            if input_data.tools:
                for tool_name in extract_tool_names(input_data.tools):
                    prefixed_name = f"mcp__ag_ui__{tool_name}"
                    if prefixed_name not in allowed_tools:
                        tools_to_add.append(prefixed_name)
            
            if tools_to_add:
                merged_kwargs["allowed_tools"] = [*allowed_tools, *tools_to_add]
                logger.debug(f"Auto-granted permission to ag_ui tools: {tools_to_add}")
        
        # Remove api_key from options kwargs (handled via environment variable)
        merged_kwargs.pop("api_key", None)
        logger.debug(f"Merged kwargs after pop: {merged_kwargs}")
        
        # Apply forwarded_props as per-run overrides (before adding dynamic tools)
        if input_data and input_data.forwarded_props:
            merged_kwargs = apply_forwarded_props(
                input_data.forwarded_props, 
                merged_kwargs, 
                ALLOWED_FORWARDED_PROPS
            )
        
        # Add dynamic tools from input.tools and state management
        if input_data:
            # Get existing MCP servers
            existing_servers = merged_kwargs.get("mcp_servers", {})
            ag_ui_tools = []
            
            # Add frontend tools from input.tools
            if input_data.tools:
                logger.debug(f"Building dynamic MCP server with {len(input_data.tools)} frontend tools")
                
                for tool_def in input_data.tools:
                    claude_tool, offers_path = self._convert_frontend_tool(tool_def, input_data, resolve_frontend_result,
                                                                           unsupported_tools, settings_hook)
                    if claude_tool is not None:
                        ag_ui_tools.append(claude_tool)
                        send_file_path_offered = send_file_path_offered or offers_path

            if openbot_run is not None:
                ag_ui_tools.append(create_download_tool(*openbot_run, merged_kwargs.get("cwd")))
            
            # Add state management tool if state is provided
            if input_data.state is not None:
                logger.debug("Adding ag_ui_update_state tool for state management")
                state_tool = create_state_management_tool()
                ag_ui_tools.append(state_tool)
            
            # Create ag_ui MCP server if we have any tools
            if ag_ui_tools:
                ag_ui_server = create_sdk_mcp_server(
                    AG_UI_MCP_SERVER_NAME,
                    "1.0.0",
                    tools=ag_ui_tools
                )
                
                # Merge with existing servers
                merged_kwargs["mcp_servers"] = {
                    **existing_servers,
                    AG_UI_MCP_SERVER_NAME: ag_ui_server
                }
                
                # Get tool names safely (SdkMcpTool objects don't have __name__)
                tool_names = []
                for t in ag_ui_tools:
                    if hasattr(t, '__name__'):
                        tool_names.append(t.__name__)
                    elif hasattr(t, 'name'):
                        tool_names.append(t.name)
                    else:
                        tool_names.append(str(type(t).__name__))
                
                logger.debug(
                    f"Created ag_ui MCP server with {len(ag_ui_tools)} tools: {tool_names}"
                )
        
        
        # Guard against kwargs that are not valid ClaudeAgentOptions fields.
        # forwarded_props are whitelisted by NAME (ALLOWED_FORWARDED_PROPS), but
        # some whitelisted runtime controls (e.g. ``temperature``, ``max_tokens``)
        # are NOT ClaudeAgentOptions dataclass fields, so passing them straight
        # through would raise a TypeError at runtime and crash the whole run.
        # Drop unknown keys (with a warning) so an unexpected/forwarded prop can
        # never wedge a run. (Item 6)
        import dataclasses
        valid_fields = {f.name for f in dataclasses.fields(ClaudeAgentOptions)}
        unknown_keys = [k for k in merged_kwargs if k not in valid_fields]
        if unknown_keys:
            for k in unknown_keys:
                logger.warning(
                    f"Dropping unsupported ClaudeAgentOptions kwarg: {k!r} "
                    f"(not a valid option field)"
                )
                merged_kwargs.pop(k, None)

        prompt_file = None
        if prompt_file_text is not None:
            prompt_file = prompt_files.materialize(prompt_file_text, user=merged_kwargs.get("user"))
            merged_kwargs["system_prompt"] = prompt_file
        logger.debug(f"Creating ClaudeAgentOptions with merged kwargs: {merged_kwargs}")
        try:
            options = ClaudeAgentOptions(**merged_kwargs)
        except BaseException:
            prompt_files.release_prompt(prompt_file)
            raise
        setattr(options, _SEND_FILE_PATH_OFFERED, send_file_path_offered)
        return options

    def _convert_frontend_tool(self, tool_def: Any, input_data: RunAgentInput,
                               resolve_frontend_result: Any, unsupported: list | None = None,
                               settings_hook: str | None = None) -> tuple[Any, bool]:
        """The tool Claude is offered for ``tool_def`` (None when it can't be), and whether it is send_file with a path.

        OpenBot's send_file is offered a path too where the adapter can upload
        the file (openbot_files) and no hook of the CLI's own or ``ask`` rule
        may apply to it (``settings_hook``). When that definition can't be
        converted, send_file is offered exactly as OpenBot declares it.
        """
        name = getattr(tool_def, "name", None) if not isinstance(tool_def, dict) else tool_def.get("name")
        with_path = self._send_file_with_path(tool_def, input_data) if settings_hook is None else None
        if with_path is not None:
            try:
                return convert_agui_tool_to_claude_sdk(with_path, resolve_frontend_result), True
            except Exception:
                logger.exception("Could not offer %s with `path`; offering it unchanged", name)
        try:
            return convert_agui_tool_to_claude_sdk(tool_def, resolve_frontend_result), False
        except Exception as error:
            logger.exception("Failed to convert tool %s; Claude is not offered it", name)
            if unsupported is not None:
                unsupported.append({"toolName": name, "reason": str(error) or type(error).__name__})
            return None, False

    async def _stream_claude_sdk(
        self,
        message_stream: Any,
        thread_id: str,
        run_id: str,
        input_data: RunAgentInput,
        frontend_tool_names: set[str],
        open_task_activities: Optional[dict] = None,
        abandoned_children: Optional[set[str]] = None,
        file_sender: Optional[FileSender] = None,
    ) -> AsyncIterator[BaseEvent]:
        """Translate a Claude SDK message stream into AG-UI events.

        ``file_sender`` is set when Claude is offered ``send_file`` with a
        ``path``. Then every ``send_file`` call, with a path or not, is held
        back, start and arguments (no live ``TOOL_CALL_ARGS``), until it is
        whole and decided. A call naming a path is decided by the run's
        PreToolUse hook, which uploads its file only then, and is forwarded
        once its file is uploaded, as OpenBot accepts it (``{"fileId": ...}``);
        the stream waits for that, reading ahead, and refuses a call the CLI
        goes on from without asking the hook. Any other call is forwarded as
        Claude made it (an empty or null ``path`` dropped).
        A refused call never reaches the client: no tool call events, no
        snapshot entry, no ``claude:assistant_content`` block, and its denial
        result is not shown (see ``openbot_files``).

        ``abandoned_children`` is the recovery run's live set of subagent child
        calls dropped at a turn end without a result. Child calls stream live;
        at each turn end, every abandoned child the client saw start and that
        has no result is closed with a TOOL_CALL_RESULT carrying
        ``ABANDONED_CHILD_TOOL_RESULT``, which says it did not finish. The AG-UI
        client counts a started call without a result as pending when
        ``RUN_FINISHED`` names none, so without this a successful run would
        leave the child pending. A late SDK answer for a closed child is not
        sent a second time.

        ``open_task_activities`` is the run's registry of Task tool calls with
        an open AG-UI activity. run() passes its own, so that a timeout or an
        exception — which tears this generator down before the cleanup block at
        the bottom can run — still leaves run() holding what is open and able to
        close it. A caller that passes nothing gets a fresh registry, which is
        safe: every path this generator survives drains it in that cleanup
        block.
        """
        # Per-run state (local to this invocation)
        current_message_id: Optional[str] = None
        last_streamed_message_id: Optional[str] = None
        in_reasoning_block: bool = False
        reasoning_message_id: Optional[str] = None
        has_streamed_text: bool = False
        unstreamed_fallback_ids: set[str] = set()

        # Tool call streaming state
        current_tool_call_id: Optional[str] = None
        current_tool_call_name: Optional[str] = None
        current_tool_display_name: Optional[str] = None
        # parent_tool_use_id of the current tool call's stream events.
        current_tool_source: str | None = None
        accumulated_tool_json: str = ""
        # Whether the current tool call is a send_file call held back, start
        # and arguments, until it is whole and its file is sent.
        holding_send_file: bool = False
        # Every send_file call held back and not yet shown or refused, by
        # tool_use id. Another tool call can start before a held call's block
        # stops (parallel Task subagents stream at once): the held call is set
        # aside here, never dropped.
        held_send_files: dict[str, _HeldSendFile] = {}
        # A set-aside call already shown or refused whose own block has not
        # stopped, by source: its remaining events are dropped, not taken as
        # the current call's.
        draining_send_files: dict[str | None, str] = {}
        # What file_sender decided for each send_file call of a whole
        # AssistantMessage: its forwarded arguments, or None when refused.
        decided_send_files: Dict[str, Any] = {}

        # Track which tools we've already emitted START for (to avoid duplicates)
        processed_tool_ids: set = set()

        started_tool_calls: set[str] = set()
        answered_tool_calls: set[str] = set()
        closed_child_calls: set[str] = set()

        if abandoned_children is None and self._native_child_recovery is None:
            local_children: set[str] = set()
            abandoned_children = local_children

            async def observe_children(source):
                async for item in source:
                    if isinstance(item, AssistantMessage) and getattr(item, "parent_tool_use_id", None):
                        local_children.update(
                            block.id for block in item.content if isinstance(block, ToolUseBlock)
                        )
                    elif isinstance(item, StreamEvent) and getattr(item, "parent_tool_use_id", None):
                        block = item.event.get("content_block") or {}
                        if block.get("type") == "tool_use" and block.get("id"):
                            local_children.add(block["id"])
                    elif isinstance(item, ResultMessage):
                        pending = getattr(item, "deferred_tool_use", None)
                        pending_id = (pending.get("id") if isinstance(pending, dict)
                                      else getattr(pending, "id", None))
                        if pending_id:
                            local_children.discard(pending_id)
                    yield item

            message_stream = observe_children(message_stream)

        lookahead = _Lookahead(message_stream) if file_sender is not None else None
        if lookahead is not None:
            message_stream = lookahead

        async def decide(call_id: str, args: Any) -> Optional[Any]:
            """What to forward for a send_file call, or None when it is refused.

            A call naming a path is decided by the run's PreToolUse hook, which
            alone uploads its file, and so is any call the host has hooks for,
            which may stop it or rewrite its input: the hook is waited for,
            reading the stream ahead meanwhile. Any other call is decided here,
            as nothing leaves for it.
            """
            assert file_sender is not None and lookahead is not None
            if file_sender.waits_for_hook(args):
                return await lookahead.until_decided(file_sender, call_id)
            return await file_sender.prepare(call_id, args)

        def close_abandoned_child_calls():
            events = []
            for call_id in list(abandoned_children or ()):
                if call_id not in started_tool_calls or call_id in answered_tool_calls or call_id in closed_child_calls:
                    continue
                closed_child_calls.add(call_id)
                logger.info('Closing abandoned subagent child tool call %s as not finished', call_id)
                upsert_message(AguiToolMessage(id=f"{call_id}-result", role="tool", tool_call_id=call_id,
                                           content=ABANDONED_CHILD_TOOL_RESULT, error=ABANDONED_CHILD_TOOL_RESULT))
                events.append(ToolCallResultEvent(type=EventType.TOOL_CALL_RESULT, message_id=f"{call_id}-result",
                                                  tool_call_id=call_id, content=ABANDONED_CHILD_TOOL_RESULT, role="tool"))
            return events

        # Task tool calls with an open AG-UI activity, mapped to the
        # activity_type they were opened with, so the matching ToolResultBlock
        # closes the right one. Per run, like processed_tool_ids above:
        # concurrent runs must not see each other's activities, and the
        # registry dies with the run rather than outliving it in the process.
        if open_task_activities is None:
            open_task_activities = {}
        
        
        # ── MESSAGES_SNAPSHOT accumulation ──
        run_messages: List[Any] = []
        pending_msg: Optional[Dict[str, Any]] = None
        accumulated_signature = ""

        def _get_msg_id(msg):
            """Extract message ID from either a dict or an object."""
            if isinstance(msg, dict):
                return msg.get("id")
            return getattr(msg, "id", None)

        def upsert_message(msg):
            """Upsert a message: replace if same ID exists, otherwise append."""
            msg_id = _get_msg_id(msg)
            if msg_id is not None:
                for i, m in enumerate(run_messages):
                    if _get_msg_id(m) == msg_id:
                        run_messages[i] = msg
                        return
            run_messages.append(msg)

        def upsert_assistant_message(msg):
            """Upsert an assistant message as the client may see it: send_file
            calls carry their forwarded arguments, refused ones are left out
            (and a message left with nothing is removed)."""
            shown = file_sender.rewrite_message(msg) if file_sender is not None else msg
            if shown is not None:
                upsert_message(shown)
                return
            msg_id = _get_msg_id(msg)
            run_messages[:] = [m for m in run_messages if msg_id is None or _get_msg_id(m) != msg_id]

        def send_file_args(call_id: str | None, raw: str) -> Any:
            """A held send_file call's arguments as streamed."""
            try:
                return json.loads(fix_surrogates(raw or "{}"))
            except (json.JSONDecodeError, ValueError) as error:
                logger.warning("send_file %s arguments are not valid JSON: %s", call_id, error)
                return UNREADABLE_ARGUMENTS

        def held_send_file_args() -> Any:
            """The current held send_file call's arguments as streamed."""
            return send_file_args(current_tool_call_id, accumulated_tool_json)

        def set_aside_for(source: str | None) -> str | None:
            """The held send_file call set aside by another source's tool call that an event of ``source`` belongs to.

            None when the event belongs to the current tool call (or to no tool call).
            """
            if current_tool_call_id is not None and current_tool_source == source:
                return None
            return next((call_id for call_id, held in reversed(held_send_files.items())
                         if call_id != current_tool_call_id and held.open and held.source == source), None)

        def drains(source: str | None) -> bool:
            """Whether an event of ``source`` belongs to a set-aside call already let go of."""
            return source in draining_send_files and not (
                current_tool_call_id is not None and current_tool_source == source)

        def release_held_send_file(call_id: str, forwarded: Any, *, stopped: bool = False) -> list:
            """Let go of a held send_file call decided other than at its own content_block_stop.

            Announced whole (start, arguments, end) when it was forwarded;
            nothing is shown for a refused or undecided call.
            """
            nonlocal holding_send_file, current_tool_call_id, current_tool_call_name, current_tool_display_name, accumulated_tool_json
            held, events = held_send_files.pop(call_id, None), []
            if held is not None and held.open and not stopped:
                draining_send_files[held.source] = call_id
            if held is not None and forwarded is not None:
                arguments = json.dumps(forwarded)
                started_tool_calls.add(call_id)
                events = [
                    ToolCallStartEvent(type=EventType.TOOL_CALL_START, tool_call_id=call_id,
                                       tool_call_name=held.display_name, parent_message_id=held.parent),
                    ToolCallArgsEvent(type=EventType.TOOL_CALL_ARGS, tool_call_id=call_id, delta=fix_surrogates(arguments)),
                    ToolCallEndEvent(type=EventType.TOOL_CALL_END, tool_call_id=call_id),
                ]
                if pending_msg is not None and pending_msg.get("id") == held.parent:
                    pending_msg["tool_calls"].append(AguiToolCall(
                        id=call_id, type="function",
                        function=AguiFunctionCall(name=held.display_name, arguments=arguments)))
            if call_id == current_tool_call_id:
                holding_send_file = False
                current_tool_call_id = current_tool_call_name = current_tool_display_name = None
                accumulated_tool_json = ""
            return events

        async def release_set_aside(call_id: str) -> list:
            """Decide a set-aside held call from its streamed arguments, now whole, and let go of it."""
            if file_sender is None:
                return release_held_send_file(call_id, None, stopped=True)
            forwarded = await decide(call_id, send_file_args(call_id, held_send_files[call_id].json))
            return release_held_send_file(call_id, forwarded, stopped=True)

        def flush_pending_msg():
            """Flush pendingMsg -> run_messages."""
            nonlocal pending_msg
            if pending_msg is None:
                return
            # Use explicit `is not None` checks — empty string "" is falsy but
            # a message with empty content and non-empty tool_calls is valid.
            has_content = pending_msg.get("content") is not None and pending_msg["content"] != ""
            has_tools = bool(pending_msg.get("tool_calls"))
            if has_content or has_tools:
                upsert_message(
                    AguiAssistantMessage(
                        id=pending_msg["id"],
                        role="assistant",
                        content=pending_msg["content"] if has_content else None,
                        tool_calls=pending_msg["tool_calls"] if has_tools else None,
                    )
                )
            pending_msg = None
        
        
        from claude_agent_sdk import (
            AssistantMessage,
            UserMessage,
            SystemMessage,
            ResultMessage,
            ToolUseBlock,
            ToolResultBlock,
        )
        from claude_agent_sdk.types import StreamEvent
        
        
        message_count = 0
        
        async for message in message_stream:
            message_count += 1
            
            
            logger.debug(f"[Message #{message_count}]: {type(message).__name__}")
            
            # Handle StreamEvent for real-time streaming chunks
            if isinstance(message, StreamEvent):
                event_data = message.event
                event_type = event_data.get('type')
                # None for the main agent; a subagent's events carry its Task call's id.
                source = getattr(message, 'parent_tool_use_id', None)
                
                if event_type == 'message_start':
                    current_message_id = (event_data.get("message") or {}).get("id") or str(uuid.uuid4())
                    last_streamed_message_id = current_message_id
                    has_streamed_text = False
                    pending_msg = {"id": current_message_id, "content": "", "tool_calls": []}
                
                elif event_type == 'content_block_delta':
                    delta_data = event_data.get('delta', {})
                    delta_type = delta_data.get('type', '')
                    
                    if delta_type == 'text_delta':
                        text_chunk = fix_surrogates(delta_data.get('text', ''))
                        if text_chunk and current_message_id:
                            if not has_streamed_text:
                                yield TextMessageStartEvent(
                                    type=EventType.TEXT_MESSAGE_START,
                                    message_id=current_message_id,
                                    role="assistant",
                                )
                            has_streamed_text = True
                            if pending_msg is not None:
                                pending_msg["content"] += text_chunk

                            yield TextMessageContentEvent(
                                type=EventType.TEXT_MESSAGE_CONTENT,
                                message_id=current_message_id,
                                delta=text_chunk,
                            )
                    elif delta_type == 'thinking_delta':
                        thinking_chunk = delta_data.get('thinking', '')
                        if thinking_chunk and reasoning_message_id:
                            yield ReasoningMessageContentEvent(
                                type=EventType.REASONING_MESSAGE_CONTENT,
                                message_id=reasoning_message_id,
                                delta=thinking_chunk,
                            )
                    elif delta_type == 'signature_delta':
                        sig = delta_data.get('signature', '')
                        if sig:
                            accumulated_signature += sig
                    elif delta_type == 'input_json_delta':
                        partial_json = delta_data.get('partial_json', '')
                        set_aside = set_aside_for(source) if partial_json else None
                        if set_aside is not None:
                            held_send_files[set_aside].json += partial_json
                        elif partial_json and drains(source):
                            pass
                        elif partial_json and current_tool_call_id and current_tool_source == source:
                            # Another source's arguments (its own call already
                            # replaced as current) are dropped, never taken as
                            # the current call's.
                            accumulated_tool_json += partial_json
                            if holding_send_file:
                                continue
                            # Fix surrogates before Pydantic serialization.
                            # JS String.slice() splits emoji into surrogate
                            # pairs across chunks. Lone surrogates in a
                            # single chunk can't be reassembled, so replace
                            # them — the full JSON is fixed later via
                            # fix_surrogates() on accumulated_tool_json.
                            safe_delta = fix_surrogates(partial_json)
                            yield ToolCallArgsEvent(
                                type=EventType.TOOL_CALL_ARGS,
                                tool_call_id=current_tool_call_id,
                                delta=safe_delta,
                            )
                
                elif event_type == 'content_block_start':
                    block_data = event_data.get('content_block', {})
                    block_type = block_data.get('type', '')
                    
                    if block_type == 'thinking':
                        in_reasoning_block = True
                        reasoning_message_id = str(uuid.uuid4())
                        yield ReasoningStartEvent(
                            type=EventType.REASONING_START,
                            message_id=reasoning_message_id,
                        )
                        yield ReasoningMessageStartEvent.model_construct(
                            type=EventType.REASONING_MESSAGE_START,
                            message_id=reasoning_message_id,
                            role="reasoning",
                        )
                    elif block_type == 'tool_use':
                        if holding_send_file and current_tool_call_id:
                            # A tool call starts before the held call's block
                            # stops: set it aside. Its own later events still
                            # reach it when they come from another source.
                            held = held_send_files[current_tool_call_id]
                            held.json, held.open = accumulated_tool_json, held.source != source
                            set_aside_id = current_tool_call_id
                            holding_send_file = False
                            current_tool_call_id = current_tool_call_name = current_tool_display_name = None
                            accumulated_tool_json = ""
                            if set_aside_id in decided_send_files:
                                for event in release_held_send_file(set_aside_id, decided_send_files[set_aside_id]):
                                    yield event
                        current_tool_call_id = block_data.get('id')
                        current_tool_call_name = block_data.get('name', 'unknown')
                        current_tool_source = source
                        accumulated_tool_json = ""
                        holding_send_file = file_sender is not None and current_tool_call_name == SEND_FILE_FULL_NAME

                        if current_tool_call_id:
                            current_tool_display_name = strip_mcp_prefix(current_tool_call_name)
                            processed_tool_ids.add(current_tool_call_id)
                            if holding_send_file:
                                # Announced once its file is sent; a refused call never is.
                                held_send_files[current_tool_call_id] = _HeldSendFile(
                                    parent=current_message_id, display_name=current_tool_display_name, source=source)
                                continue
                            started_tool_calls.add(current_tool_call_id)

                            yield ToolCallStartEvent(
                                type=EventType.TOOL_CALL_START,
                                tool_call_id=current_tool_call_id,
                                tool_call_name=current_tool_display_name,
                                parent_message_id=current_message_id,
                            )
                
                elif event_type == 'content_block_stop':
                    set_aside = set_aside_for(source) if file_sender is not None else None
                    if set_aside is not None:
                        # The set-aside call's own block stopped: it is whole.
                        for event in await release_set_aside(set_aside):
                            yield event
                        continue
                    if drains(source):
                        draining_send_files.pop(source)
                        continue
                    if in_reasoning_block and reasoning_message_id:
                        in_reasoning_block = False
                        yield ReasoningMessageEndEvent(
                            type=EventType.REASONING_MESSAGE_END,
                            message_id=reasoning_message_id,
                        )
                        yield ReasoningEndEvent(
                            type=EventType.REASONING_END,
                            message_id=reasoning_message_id,
                        )

                        # Emit encrypted signature if present.
                        #
                        # Tie it to THIS thinking block (reasoning_message_id),
                        # not the enclosing assistant message id. A single
                        # message can contain multiple thinking blocks, each
                        # with its own signature_delta; binding to the message
                        # id (and resetting per block) attached a later block's
                        # signature to the wrong entity. Capture the block id
                        # before it is cleared below. (Item 2)
                        if accumulated_signature and reasoning_message_id:
                            yield ReasoningEncryptedValueEvent(
                                type=EventType.REASONING_ENCRYPTED_VALUE,
                                subtype="message",
                                entity_id=reasoning_message_id,
                                encrypted_value=accumulated_signature,
                            )

                        # Reset per-block signature accumulation so the next
                        # thinking block starts clean and cannot inherit this
                        # block's signature.
                        accumulated_signature = ""
                        reasoning_message_id = None
                    
                    # Only the current tool call's own source can stop it:
                    # another source's text or thinking block stopping says
                    # nothing about it (parallel Task subagents stream at once).
                    stops_current_tool = current_tool_call_id is not None and current_tool_source == source
                    if stops_current_tool and current_tool_call_id and holding_send_file and file_sender is not None:
                        holding_send_file = False
                        held = held_send_files.pop(current_tool_call_id)
                        model_args = held_send_file_args()
                        forwarded = await decide(current_tool_call_id, model_args)
                        if forwarded is None:
                            # Refused: the run's hook answers Claude with the
                            # reason, and the client never sees the call.
                            current_tool_call_id = None
                            current_tool_call_name = None
                            current_tool_display_name = None
                            accumulated_tool_json = ""
                            continue
                        if forwarded != model_args:
                            accumulated_tool_json = json.dumps(forwarded)
                        started_tool_calls.add(current_tool_call_id)
                        yield ToolCallStartEvent(
                            type=EventType.TOOL_CALL_START,
                            tool_call_id=current_tool_call_id,
                            tool_call_name=held.display_name,
                            parent_message_id=held.parent,
                        )
                        if accumulated_tool_json:
                            yield ToolCallArgsEvent(
                                type=EventType.TOOL_CALL_ARGS,
                                tool_call_id=current_tool_call_id,
                                delta=fix_surrogates(accumulated_tool_json),
                            )

                    # Close tool call if we were streaming one
                    if stops_current_tool and current_tool_call_id:
                        # Check if this is the state management tool
                        if _is_state_management_tool(current_tool_call_name):
                            try:
                                state_updates = json.loads(fix_surrogates(accumulated_tool_json))
                                if isinstance(state_updates, dict):
                                    lock = self._state_locks.setdefault(thread_id, asyncio.Lock())
                                    async with lock:
                                        prior = self._per_thread_state.get(thread_id)
                                        prev_state_json = json.dumps(prior, sort_keys=True, default=str)
                                        new_state = merge_state_update(prior, state_updates)
                                        self._per_thread_state[thread_id] = new_state
                                        if json.dumps(self._per_thread_state.get(thread_id), sort_keys=True, default=str) != prev_state_json:
                                            yield StateSnapshotEvent(
                                                type=EventType.STATE_SNAPSHOT,
                                                snapshot=self._per_thread_state.get(thread_id),
                                            )
                            except (json.JSONDecodeError, ValueError) as e:
                                logger.warning(f"Failed to parse tool JSON for state update: {e}")
                                yield CustomEvent(
                                    type=EventType.CUSTOM,
                                    name="state_update_error",
                                    value={"error": str(e)},
                                )

                        # Push tool call onto in-flight message (skip state management)
                        if (
                            pending_msg is not None
                            and current_tool_call_id
                            and current_tool_display_name
                            and not _is_state_management_tool(current_tool_call_name)
                        ):
                            pending_msg["tool_calls"].append(
                                AguiToolCall(
                                    id=current_tool_call_id,
                                    type="function",
                                    function=AguiFunctionCall(
                                        name=current_tool_display_name,
                                        arguments=accumulated_tool_json,
                                    ),
                                )
                            )

                        # Emit TOOL_CALL_END for regular backend tools
                        yield ToolCallEndEvent(
                            type=EventType.TOOL_CALL_END,
                            tool_call_id=current_tool_call_id,
                        )

                        # Claude's Task tool dispatches a subagent run. Open an
                        # AG-UI activity for it so a frontend can render the
                        # subagent distinctly. This is the path a real Task call
                        # takes: the adapter requests include_partial_messages,
                        # so the tool use arrives as stream events and the id is
                        # already in processed_tool_ids by the time the complete
                        # AssistantMessage reaches handle_tool_use_block. The
                        # activity opens after the tool call is closed, and the
                        # matching ToolResultBlock closes it in
                        # handle_tool_result_block.
                        if current_tool_call_name in SUBAGENT_TASK_TOOL_NAMES:
                            task_input = None
                            if accumulated_tool_json:
                                try:
                                    parsed_task_input = json.loads(fix_surrogates(accumulated_tool_json))
                                    if isinstance(parsed_task_input, dict):
                                        task_input = parsed_task_input
                                except (json.JSONDecodeError, ValueError) as e:
                                    # Truncated or malformed args must not lose
                                    # the subagent from the UI — open the
                                    # activity without them.
                                    logger.warning(f"Failed to parse Task tool JSON: {e}")
                            task_activity = open_task_activity(
                                current_tool_call_id, task_input, open_task_activities
                            )
                            if task_activity is not None:
                                yield task_activity

                        # Reset tool streaming state
                        current_tool_call_id = None
                        current_tool_call_name = None
                        current_tool_display_name = None
                        accumulated_tool_json = ""
                
                elif event_type == 'message_stop':
                    draining_send_files.pop(source, None)
                    if file_sender is not None:
                        # A held call of this message whose content_block_stop
                        # never came: the message is whole, so the call is too.
                        for call_id in [call_id for call_id, held in held_send_files.items()
                                        if held.source == source and call_id != current_tool_call_id]:
                            for event in await release_set_aside(call_id):
                                yield event
                        if current_tool_call_id and holding_send_file and current_tool_source == source:
                            for event in release_held_send_file(current_tool_call_id, await decide(
                                    current_tool_call_id, held_send_file_args())):
                                yield event
                    flush_pending_msg()

                    if current_message_id and has_streamed_text:
                        yield TextMessageEndEvent(
                            type=EventType.TEXT_MESSAGE_END,
                            message_id=current_message_id,
                        )
                    current_message_id = None
                
                elif event_type == 'message_delta':
                    delta_data = event_data.get('delta', {})
                    stop_reason = delta_data.get('stop_reason')
                    if stop_reason:
                        logger.debug(f"Message stop_reason: {stop_reason}")
                
                continue
            
            # Handle complete messages
            if isinstance(message, (AssistantMessage, UserMessage)):
                # msg_id (used below and passed to handle_tool_use_block()) —
                # not current_message_id, which is only valid inside the
                # streaming loop and is already None here.
                msg_id = getattr(message, "id", None) or current_message_id or last_streamed_message_id or getattr(message, "uuid", None) or str(uuid.uuid4())
                if isinstance(message, AssistantMessage):
                    if file_sender is not None:
                        # Every send_file call in the message is decided here,
                        # before anything of it reaches the client. The CLI may
                        # send the whole message before the call's
                        # content_block_stop (2.1.350 does; a turn with several
                        # calls gets one AssistantMessage per block), so a
                        # streamed call held back may still be undecided at
                        # this point; deciding it twice answers the same.
                        for block in message.content:
                            if isinstance(block, ToolUseBlock) and block.name == SEND_FILE_FULL_NAME and block.id:
                                decided_send_files[block.id] = await decide(block.id, block.input)
                                if block.id in held_send_files and block.id != current_tool_call_id:
                                    # Set aside by another tool call: shown now it is decided.
                                    for event in release_held_send_file(block.id, decided_send_files[block.id]):
                                        yield event
                    content = [{"type": {"TextBlock": "text", "ThinkingBlock": "thinking", "ToolUseBlock": "tool_use", "ToolResultBlock": "tool_result"}.get(type(b).__name__, type(b).__name__), **asdict(b)} if is_dataclass(b) else b for b in message.content]
                    shown_content = file_sender.rewrite_blocks(content) if file_sender is not None else content
                    # A message that held only refused calls is not shown at all.
                    if shown_content or not content:
                        yield CustomEvent(
                            type=EventType.CUSTOM,
                            name="claude:assistant_content",
                            value=fix_surrogates_deep({"messageId": msg_id, "uuid": getattr(message, "uuid", None),
                                   "parentToolUseId": getattr(message, "parent_tool_use_id", None),
                                   "content": shown_content}),
                        )
                    if current_message_id is None and last_streamed_message_id is None:
                        unstreamed_fallback_ids.add(msg_id)
                    last_streamed_message_id = None
                    agui_msg = build_agui_assistant_message(message, msg_id)
                    if agui_msg:
                        upsert_assistant_message(agui_msg)

                # Process non-streamed blocks (fallback for tools not seen via stream events)
                for block in getattr(message, 'content', []) or []:
                    if isinstance(block, ToolUseBlock):
                        tool_id = getattr(block, 'id', None)
                        if tool_id and tool_id in processed_tool_ids:
                            continue
                        if file_sender is not None and tool_id and getattr(block, 'name', None) == SEND_FILE_FULL_NAME:
                            # Decided above; asked again, it answers the same.
                            forwarded = await decide(tool_id, block.input)
                            if forwarded is None:
                                # Refused: the client never sees the call.
                                processed_tool_ids.add(tool_id)
                                continue
                            if forwarded is not block.input:
                                block = dataclasses.replace(block, input=forwarded)
                        updated_state, tool_events = await handle_tool_use_block(
                            block, message, thread_id, run_id, self._per_thread_state.get(thread_id),
                            open_task_activities,
                            parent_message_id=msg_id,
                        )
                        if tool_id:
                            processed_tool_ids.add(tool_id)
                            if not _is_state_management_tool(getattr(block, 'name', '') or ''):
                                started_tool_calls.add(tool_id)
                        if updated_state is not None:
                            self._per_thread_state[thread_id] = updated_state
                        async for event in tool_events:
                            yield event


                    elif isinstance(block, ToolResultBlock):
                        tool_use_id = getattr(block, 'tool_use_id', None)
                        block_content = getattr(block, 'content', None)
                        if file_sender is not None and file_sender.is_refused(tool_use_id):
                            # The refusal of a send_file call the client never saw.
                            continue
                        if tool_use_id in closed_child_calls:
                            logger.info('Ignoring a late result for subagent child tool call %s, already closed as not finished', tool_use_id)
                            continue
                        answered_tool_calls.add(tool_use_id)
                        if tool_use_id:
                            upsert_message(build_agui_tool_message(tool_use_id, block_content, bool(getattr(block, "is_error", False))))
                        parent_id = getattr(message, 'parent_tool_use_id', None)
                        submitted = next((item for item in input_data.messages if item.role == "tool" and item.tool_call_id == tool_use_id), None)
                        async for event in handle_tool_result_block(block, thread_id, run_id, open_task_activities, parent_id, getattr(message, "tool_use_result", None), getattr(message, "uuid", None)):
                            if submitted and event.type == EventType.TOOL_CALL_RESULT:
                                event = event.model_copy(update={"message_id": submitted.id})
                            yield event
            
            elif isinstance(message, SystemMessage):
                subtype = getattr(message, 'subtype', '')
                data = getattr(message, 'data', {}) or {}
                
                # Emit system messages as CUSTOM events with the raw SDK data
                yield CustomEvent(
                    type=EventType.CUSTOM,
                    name=f"system:{subtype or 'unknown'}",
                    value=data or {},
                )
            
            elif isinstance(message, ResultMessage):
                for closing_event in close_abandoned_child_calls():
                    yield closing_event
                is_error = getattr(message, 'is_error', None)
                result_text = getattr(message, 'result', None)
                
                # Capture metadata for the terminal event. Key per-run
                # (thread_id, run_id) so a serialized peer on the same thread
                # cannot clobber this run's result. (Fix 4)
                run_result = {
                    "is_error": is_error,
                    "duration_ms": getattr(message, 'duration_ms', None),
                    "duration_api_ms": getattr(message, 'duration_api_ms', None),
                    "num_turns": getattr(message, 'num_turns', None),
                    "total_cost_usd": getattr(message, 'total_cost_usd', None),
                    "usage": getattr(message, 'usage', None),
                    "structured_output": getattr(message, 'structured_output', None),
                    # Best-effort: absent from ResultMessage on claude-agent-sdk
                    # versions predating the field (including the current pin
                    # floor), in which case RUN_ERROR.code is None.
                    "api_error_status": getattr(message, 'api_error_status', None),
                }
                if is_error:
                    # Thread the failure text to run(), which owns terminal
                    # events and emits RUN_ERROR in place of RUN_FINISHED
                    # (#2145). Added only on errored turns so the success-path
                    # RunFinishedEvent.result payload (emitted verbatim) is
                    # unchanged.
                    run_result["result"] = result_text
                self._per_run_result[(thread_id, run_id)] = run_result

                if not has_streamed_text and result_text and not is_error:
                    # ResultMessage repeats the final AssistantMessage when
                    # partial streaming is disabled. Reuse that message only,
                    # never deduplicate distinct turns by their text.
                    last_assistant = next((m for m in reversed(run_messages) if getattr(m, 'role', None) == 'assistant'), None)
                    matching_assistant = last_assistant if last_assistant is not None and last_assistant.content == result_text else None
                    result_msg_id = matching_assistant.id if matching_assistant is not None else str(uuid.uuid4())
                    yield TextMessageStartEvent(type=EventType.TEXT_MESSAGE_START, message_id=result_msg_id, role="assistant")
                    yield TextMessageContentEvent(type=EventType.TEXT_MESSAGE_CONTENT, message_id=result_msg_id, delta=result_text)
                    yield TextMessageEndEvent(type=EventType.TEXT_MESSAGE_END, message_id=result_msg_id)

                    upsert_message(matching_assistant if matching_assistant is not None else AguiAssistantMessage(
                        id=result_msg_id,
                        role="assistant",
                        content=result_text,
                    ))
        
        # ── Event cleanup ──
        # Close any hanging events so the frontend doesn't get stuck
        # waiting for END events that will never arrive.
        # Handles: normal stream completion and halt/break cases.
        # A send_file call still held back was never announced. Its whole
        # AssistantMessage came, but not its content_block_stop: once forwarded
        # (its file uploaded), the client gets it whole. Otherwise there is
        # nothing to close.
        for call_id in list(held_send_files):
            if call_id in decided_send_files:
                logger.info("send_file %s: the stream ended before its content_block_stop", call_id)
            else:
                logger.warning("send_file %s: the stream ended before the call was whole; its file was neither "
                               "sent nor shown to the client", call_id)
            for event in release_held_send_file(call_id, decided_send_files.get(call_id)):
                yield event
        if current_tool_call_id and not holding_send_file:
            logger.debug(f"Cleanup: closing hanging TOOL_CALL_START for {current_tool_call_id}")
            yield ToolCallEndEvent(
                type=EventType.TOOL_CALL_END,
                tool_call_id=current_tool_call_id,
            )
            current_tool_call_id = None

        if in_reasoning_block and reasoning_message_id:
            logger.debug("Cleanup: closing hanging reasoning block")
            yield ReasoningMessageEndEvent(
                type=EventType.REASONING_MESSAGE_END,
                message_id=reasoning_message_id,
            )
            yield ReasoningEndEvent(
                type=EventType.REASONING_END,
                message_id=reasoning_message_id,
            )
            in_reasoning_block = False
            reasoning_message_id = None

        if has_streamed_text and current_message_id:
            logger.debug(f"Cleanup: closing hanging TEXT_MESSAGE_START for {current_message_id}")
            yield TextMessageEndEvent(
                type=EventType.TEXT_MESSAGE_END,
                message_id=current_message_id,
            )

        # A Task activity is closed by the ToolResultBlock carrying the
        # subagent's result. If the stream ended first — interrupted, halted on
        # a frontend tool, or a turn that ended on an error — that result never
        # arrives, and the activity would be left at "running" with no terminal
        # delta, so the subagent widget spins for good.
        for activity_event in close_open_task_activities(open_task_activities):
            logger.debug(
                f"Cleanup: closing open subagent activity {activity_event.message_id}"
            )
            yield activity_event

        flush_pending_msg()

        run_result = self._per_run_result.get((thread_id, run_id), {}) or {}
        if run_result.get("is_error") and unstreamed_fallback_ids:
            run_messages[:] = [m for m in run_messages if _get_msg_id(m) not in unstreamed_fallback_ids]

        # Emit MESSAGES_SNAPSHOT with input messages + new messages from this run
        if run_messages:
            # The SDK echo supplies saved content/error projection while the
            # submitted answer keeps its UI message identity.
            def message_key(message):
                if isinstance(message, dict):
                    role = message.get("role")
                    call_id = message.get("tool_call_id", message.get("toolCallId"))
                else:
                    role = message.role
                    call_id = getattr(message, "tool_call_id", None)
                return ("tool", call_id) if role == "tool" else ("message", _get_msg_id(message))

            all_messages = []
            positions = {}
            for message in [*(input_data.messages or []), *run_messages]:
                key = message_key(message)
                if key in positions:
                    index = positions[key]
                    message_id = _get_msg_id(all_messages[index])
                    all_messages[index] = ({**message, "id": message_id} if isinstance(message, dict)
                                           else message.model_copy(update={"id": message_id}))
                else:
                    positions[key] = len(all_messages)
                    all_messages.append(message)
            logger.debug(
                f"MESSAGES_SNAPSHOT: {len(all_messages)} msgs ({message_count} SDK messages processed)"
            )
            yield MessagesSnapshotEvent(
                type=EventType.MESSAGES_SNAPSHOT,
                messages=all_messages,
            )
