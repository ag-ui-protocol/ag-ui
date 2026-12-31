"""The seam between the Antigravity harness and the AG-UI client.

Every human-in-the-loop case in this integration shares one primitive:

    emit AG-UI events into the *current* run's stream, park an asyncio.Future
    in the session, await it, and resolve it from the *next* run's input.

That works because Antigravity's custom tools and hooks are async, awaited, and
carry no timeout on either the Python or the Go side -- the harness stays alive
on the awaited coroutine while the SSE response for run N is already closed
(verified by ``tests/test_parking_gate.py``; see the README).

Three cases are wired here:

``frontend tools``
    Each ``RunAgentInput.tools`` entry becomes a custom async Antigravity tool
    built from its JSON Schema. Calling it emits TOOL_CALL_START/ARGS/END and
    parks; the client returns a ``ToolMessage`` next run and its content becomes
    the tool's return value, which the harness feeds to the model natively.

``model questions``
    ``OnInteractionHook`` receives an ``AskQuestionInteractionSpec`` and parks.
    The run ends with a ``RunFinishedInterruptOutcome``; the client answers via
    ``RunAgentInput.resume``.

``tool approval``
    ``PreToolCallDecideHook`` parks on an approval interrupt and returns
    ``HookResult(allow=...)``. Registering it also satisfies the SDK's mandatory
    safety guard, so write/MCP tools no longer require a separate policy.

Two details the SDK forces on us:

* ``ToolCall.id`` is ``None`` inside the decide hook, so approvals mint their
  own correlation id.
* Tool dispatch is concurrent (``asyncio.gather`` in the SDK's ToolRunner), so
  the registry must hold multiple simultaneous pending requests per session --
  though at most one per frontend-tool *name*, see ``_turn_results``.
"""

from __future__ import annotations

import asyncio
import copy
import functools
import inspect
import json
import logging
import uuid
from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Dict, List, Optional, Sequence

from ag_ui.core import (
    BaseEvent,
    Interrupt,
    StateSnapshotEvent,
    Tool as AGUITool,
    ToolCallArgsEvent,
    ToolCallEndEvent,
    ToolCallResultEvent,
    ToolCallStartEvent,
)
from google.antigravity import types as ag_types
from google.antigravity.hooks import hooks as ag_hooks
from google.antigravity.tools.tool_runner import ToolWithSchema

from .tool_names import is_custom_call, validate_frontend_tools

logger = logging.getLogger(__name__)

KIND_FRONTEND_TOOL = "frontend_tool"
KIND_QUESTION = "question"
KIND_APPROVAL = "approval"
KIND_TOOL_INTERRUPT = "tool_interrupt"
# The kinds surfaced to the client as an AG-UI interrupt, and so the only ones
# an interrupt answer may resolve. A frontend tool shares the registry but is
# answered by a ToolMessage carrying its tool_call_id.
_INTERRUPT_KINDS = frozenset({KIND_QUESTION, KIND_APPROVAL, KIND_TOOL_INTERRUPT})

# Handed to a parked tool/hook when the user moves on instead of answering.
# Distinct from _CANCELLED: the user did not decline, they changed direction,
# and telling the model "you were cancelled" would have it report a fiction.
_ABANDONED = (
    "The user sent a new message instead of answering this request, so it was "
    "not completed. Do not report it as declined."
)


# The bridge of the session whose server tool is running, so experimental_get_state() and
# experimental_set_state() can reach it without the tool taking a parameter the SDK would
# put into the tool's schema.
_CURRENT_BRIDGE: ContextVar[Optional["UIBridge"]] = ContextVar(
    "ag_ui_antigravity_bridge", default=None
)


# The AG-UI tool_call_id of the server tool that is running, so an interrupt it
# raises can name the call it belongs to. None inside silent tools.
_CURRENT_TOOL_CALL_ID: ContextVar[Optional[str]] = ContextVar(
    "ag_ui_antigravity_tool_call_id", default=None
)


def _current_bridge(caller: str) -> "UIBridge":
    bridge = _CURRENT_BRIDGE.get()
    if bridge is None:
        raise RuntimeError(
            f"{caller}() can only be called from inside a server tool passed "
            "to AntigravityAgent(tools=[...]) while it runs."
        )
    return bridge


def experimental_get_state() -> Dict[str, Any]:
    """Returns a copy of the current session's shared state.

    Call it from a server tool. The state is what the client sent with the
    run, or what the last experimental_set_state() call stored, whichever is newer.
    """
    return _current_bridge("experimental_get_state").state


def experimental_get_context() -> List[Dict[str, str]]:
    """Returns a copy of the context the client sent with the current run.

    Call it from a server tool. Each entry is ``{"description": ..., "value":
    ...}``, as ``RunAgentInput.context`` carries it -- what CopilotKit's
    ``useAgentContext`` shares with the agent.
    """
    return _current_bridge("experimental_get_context").context


def experimental_set_state(state: Dict[str, Any]) -> None:
    """Replaces the current session's shared state and streams it to the client.

    Call it from a server tool. The client receives a STATE_SNAPSHOT right
    away, before the tool's own result, so a UI bound to agent state updates
    while the turn is still running.
    """
    _current_bridge("experimental_set_state").replace_state(state)


@dataclass(frozen=True)
class InterruptAnswer:
    """What the client did with an interrupt a server tool raised.

    ``status`` is ``"resolved"`` (``payload`` holds the resume payload, as the
    client sent it), ``"cancelled"`` (the user declined), or ``"abandoned"``
    (the user sent a new message instead of answering).
    """

    status: str
    payload: Any = None

    @property
    def resolved(self) -> bool:
        return self.status == "resolved"


async def experimental_interrupt(
    reason: str,
    *,
    message: Optional[str] = None,
    metadata: Optional[Dict[str, Any]] = None,
    **extra: Any,
) -> InterruptAnswer:
    """Pauses the calling server tool on an AG-UI interrupt until the user answers.

    The run ends with ``RUN_FINISHED`` carrying an interrupt outcome whose
    interrupt has this ``reason``, ``message`` and ``metadata`` (plus any extra
    fields, which AG-UI's ``Interrupt`` allows at the top level). Put anything
    the UI needs in ``metadata``: a relaying runtime such as CopilotKit's keeps
    only the protocol's own interrupt fields and drops the extras. A later run
    answers it with a ``RunAgentInput.resume`` entry; its payload comes back
    unchanged. The tool keeps running from here, inside the same harness turn.

    Call it from a server tool, as with ``experimental_get_state()``.
    """
    bridge = _current_bridge("experimental_interrupt")
    interrupt_id = str(uuid.uuid4())
    request = PendingRequest(
        id=interrupt_id,
        kind=KIND_TOOL_INTERRUPT,
        future=asyncio.get_running_loop().create_future(),
        interrupt=Interrupt(
            id=interrupt_id,
            reason=reason,
            message=message,
            metadata=metadata,
            tool_call_id=_CURRENT_TOOL_CALL_ID.get(),
            **extra,
        ),
    )
    logger.debug("Parking server-tool interrupt %s (%s)", interrupt_id, reason)
    value = await bridge._park(request)
    if value is _CANCELLED:
        return InterruptAnswer(status="cancelled")
    if isinstance(value, str) and value == _ABANDONED:
        return InterruptAnswer(status="abandoned")
    return InterruptAnswer(status="resolved", payload=value)


@dataclass
class PendingRequest:
    """One parked request awaiting a client answer."""

    id: str
    kind: str
    future: asyncio.Future
    tool_call_id: Optional[str] = None
    tool_name: Optional[str] = None
    interrupt: Optional[Interrupt] = None
    metadata: Dict[str, Any] = field(default_factory=dict)


class UIBridge:
    """Per-session event queue plus futures registry.

    One instance lives for as long as the session does -- it must outlive any
    individual run, because that is precisely what "parking across two HTTP
    runs" means.
    """

    def __init__(self, *, deduplicate_tool_calls: bool = True) -> None:
        self._queue: asyncio.Queue[BaseEvent] = asyncio.Queue()
        self._pending: Dict[str, PendingRequest] = {}
        # tool_call_id -> pending id, for resolving ToolMessages.
        self._by_tool_call: Dict[str, str] = {}
        self._frontend_tool_names: set[str] = set()
        self._server_tool_names: set[str] = set()
        self._mcp_steps: Dict[tuple[str, ag_types.StepStatus], ag_types.Step] = {}
        self._deduplicate = deduplicate_tool_calls
        # tool name -> (args, Future[result]) claimed by its first dispatch
        # this turn. Keyed on name alone, so a concurrent call with *different*
        # arguments also waits on it rather than dispatching a second time.
        self._turn_results: Dict[str, tuple] = {}
        # The session's shared state, as server tools see it. Seeded from each
        # run's RunAgentInput.state and replaced by experimental_set_state().
        self._state: Dict[str, Any] = {}
        # True from experimental_set_state() until its snapshot is drained into a run. While
        # it is set the client has not seen our state yet, so the state it
        # sends back is older than ours and must not overwrite it.
        self._state_undelivered = False
        # The context the current run arrived with. Unlike state it is not
        # shared back: the client sends it afresh with every run.
        self._context: List[Dict[str, str]] = []
        # max_tool_calls_per_turn bookkeeping, counted in the pre-tool-call
        # hook so it holds whether or not any run is reading the turn.
        self._tool_calls_this_turn = 0
        self.tool_budget_exhausted = False
        self._on_tool_budget_exhausted: Optional[
            Callable[[], Awaitable[None]]
        ] = None
        self._background: set = set()

    def reset_turn(self) -> None:
        """Retires the per-turn frontend-tool claims.

        Safe to simply drop: each dispatcher holds its own claim future in a
        local and settles that object, so clearing the dict cannot strand a
        waiter. The tool-call count is NOT reset here: this runs when the
        adapter retires its stream, which can be before the SDK has drained a
        previous turn that is still calling tools (see build_turn_start_hook).
        """
        self._turn_results.clear()
        self._mcp_steps.clear()

    def build_mcp_step_hooks(self) -> list[Any]:
        """Keep MCP steps that the SDK mistakes for local tool duplicates.

        The 0.1.x event processor strips calls by name before receive_steps().
        Its step hooks see the original immediately before the queue is read.
        """
        local_names = self._frontend_tool_names | self._server_tool_names

        async def remember(step: ag_types.Step) -> None:
            if step.id and any(
                call.server_name is not None and call.name in local_names
                for call in step.tool_calls
            ):
                self._mcp_steps[step.id, step.status] = step

        return [ag_hooks._pre_step(remember), ag_hooks._post_step(remember)]

    def restore_mcp_calls(self, step: ag_types.Step) -> ag_types.Step:
        """Re-insert calls the SDK stripped, keeping the ones it returned as-is.

        Calls are matched to the hook snapshot by `id`, falling back to
        `(name, server_name)`, one snapshot call per step call. A matched call
        keeps the step's version (the SDK may have normalized it); only calls
        with no match are restored, at their original positions. Calls the
        step has that the snapshot lacks stay after the snapshot's calls.
        """
        original = self._mcp_steps.pop((step.id, step.status), None)
        if original is None:
            return step

        returned = list(step.tool_calls)
        matched: Dict[int, ag_types.ToolCall] = {}
        taken: set[int] = set()
        for i, call in enumerate(original.tool_calls):
            if not call.id:
                continue
            for j, kept in enumerate(returned):
                if j not in taken and kept.id == call.id:
                    matched[i] = kept
                    taken.add(j)
                    break
        for i, call in enumerate(original.tool_calls):
            if i in matched:
                continue
            for j, kept in enumerate(returned):
                if (
                    j not in taken
                    and kept.name == call.name
                    and kept.server_name == call.server_name
                ):
                    matched[i] = kept
                    taken.add(j)
                    break

        if len(matched) == len(original.tool_calls):
            return step
        merged = [matched.get(i, call) for i, call in enumerate(original.tool_calls)]
        merged.extend(kept for j, kept in enumerate(returned) if j not in taken)
        return step.model_copy(update={"tool_calls": merged})

    def on_tool_budget_exhausted(self, halt: Callable[[], Awaitable[None]]) -> None:
        """Sets what the budget hook calls once a turn runs out of tool calls."""
        self._on_tool_budget_exhausted = halt

    def build_turn_start_hook(self) -> ag_hooks.PreTurnHook:
        """Builds the pre-turn hook that starts a fresh tool-call count.

        The harness calls it when it actually begins a turn -- after
        ``Conversation.send()`` has drained any previous turn -- so a turn's
        calls are charged to that turn and no other.
        """
        bridge = self

        @ag_hooks.pre_turn
        async def _start(prompt: Any) -> ag_types.HookResult:
            bridge._tool_calls_this_turn = 0
            bridge.tool_budget_exhausted = False
            return ag_types.HookResult(allow=True)

        return _start

    def build_tool_budget_hook(self, limit: int) -> ag_hooks.PreToolCallDecideHook:
        """Builds the decide-hook that enforces max_tool_calls_per_turn.

        The SDK calls it before every tool call -- custom, frontend and
        built-in -- from its own connection reader, so the budget holds while
        no client is connected and the turn keeps running for a later resume.
        Register it before any other decide hook: the first denial wins, so an
        over-budget call is refused without asking the user to approve it.
        """
        bridge = self

        @ag_hooks.pre_tool_call_decide
        async def _decide(call: ag_types.ToolCall) -> ag_types.HookResult:
            bridge._tool_calls_this_turn += 1
            if bridge._tool_calls_this_turn <= limit:
                return ag_types.HookResult(allow=True)
            if not bridge.tool_budget_exhausted:
                bridge.tool_budget_exhausted = True
                if bridge._on_tool_budget_exhausted is not None:
                    # Not awaited here: the harness is waiting on this hook's
                    # answer, and the halt is a separate message to it.
                    task = asyncio.ensure_future(bridge._on_tool_budget_exhausted())
                    bridge._background.add(task)
                    task.add_done_callback(bridge._background.discard)
            return ag_types.HookResult(
                allow=False,
                message=(
                    f"Tool call limit reached ({limit} per turn); the turn is "
                    "being stopped."
                ),
            )

        return _decide

    # ------------------------------------------------------------------
    # Queue plumbing
    # ------------------------------------------------------------------

    def emit(self, event: BaseEvent) -> None:
        self._queue.put_nowait(event)

    def drain(self) -> List[BaseEvent]:
        """Removes and returns every currently queued event."""
        events: List[BaseEvent] = []
        while True:
            try:
                events.append(self._queue.get_nowait())
            except asyncio.QueueEmpty:
                break
        if any(isinstance(e, StateSnapshotEvent) for e in events):
            self._state_undelivered = False
        return events

    # ------------------------------------------------------------------
    # Shared state
    # ------------------------------------------------------------------

    @property
    def state(self) -> Dict[str, Any]:
        """A copy of the session's shared state."""
        return copy.deepcopy(self._state)

    def adopt_client_state(self, state: Any) -> None:
        """Takes the state a run arrived with as the session's current state.

        The client applies every STATE_SNAPSHOT we send and returns the result
        on its next run, so its copy is normally the newest one -- it also
        carries edits the user made in the UI. The exception is a snapshot a
        server tool emitted while no run was attached (the turn was parked):
        the client has not received it yet, so what it sends is stale.
        """
        if self._state_undelivered:
            return
        self._state = copy.deepcopy(state) if isinstance(state, dict) else {}

    @property
    def context(self) -> List[Dict[str, str]]:
        """A copy of the context the current run arrived with."""
        return copy.deepcopy(self._context)

    def adopt_client_context(self, context: Any) -> None:
        """Takes ``RunAgentInput.context`` as the context server tools see."""
        entries: List[Dict[str, str]] = []
        for item in context or []:
            description = getattr(item, "description", None)
            value = getattr(item, "value", None)
            if isinstance(item, dict):
                description = item.get("description")
                value = item.get("value")
            if description is None and value is None:
                continue
            entries.append(
                {"description": description or "", "value": value or ""}
            )
        self._context = entries

    def replace_state(self, state: Dict[str, Any]) -> None:
        """Replaces the shared state and streams it as a STATE_SNAPSHOT."""
        if not isinstance(state, dict):
            raise TypeError(
                f"state must be a dict, got {type(state).__name__}"
            )
        # Round-trip through JSON so the stored state is exactly what the
        # client receives, and a non-serializable value fails here, in the
        # tool that set it, not later inside the event encoder.
        snapshot = json.loads(json.dumps(state))
        self._state = snapshot
        self._state_undelivered = True
        self.emit(
            StateSnapshotEvent(
                type="STATE_SNAPSHOT", snapshot=copy.deepcopy(snapshot)
            )
        )

    @property
    def has_pending(self) -> bool:
        return any(not p.future.done() for p in self._pending.values())

    def pending_interrupts(self) -> List[Interrupt]:
        return [
            p.interrupt
            for p in self._pending.values()
            if p.interrupt is not None and not p.future.done()
        ]

    @property
    def frontend_tool_names(self) -> set[str]:
        return set(self._frontend_tool_names)

    @property
    def server_tool_names(self) -> set[str]:
        return set(self._server_tool_names)

    # ------------------------------------------------------------------
    # Registry
    # ------------------------------------------------------------------

    def _park(self, request: PendingRequest) -> asyncio.Future:
        self._pending[request.id] = request
        if request.tool_call_id:
            self._by_tool_call[request.tool_call_id] = request.id
        return request.future

    def resolve_tool_call(self, tool_call_id: str, value: Any) -> bool:
        """Resolves a parked frontend tool with a client-supplied result."""
        pending_id = self._by_tool_call.get(tool_call_id)
        if pending_id is None:
            return False
        return self._resolve(pending_id, value)

    def resolve_interrupt(self, interrupt_id: str, payload: Any, cancelled: bool) -> bool:
        """Resolves a parked question/approval from a ``ResumeEntry``.

        The kind is enforced, not only the id: a frontend tool's pending id is
        its tool_call_id, and resolving it here would make an interrupt answer
        the tool's return value. Its own channel is ``resolve_tool_call``.
        """
        pending = self._pending.get(interrupt_id)
        if pending is None or pending.kind not in _INTERRUPT_KINDS:
            return False
        if cancelled:
            return self._resolve(pending.id, _CANCELLED)
        return self._resolve(pending.id, payload)

    def _resolve(self, pending_id: str, value: Any) -> bool:
        pending = self._pending.get(pending_id)
        if pending is None or pending.future.done():
            return False
        pending.future.set_result(value)
        return True

    def pending_ids(self) -> set:
        """Ids of requests still awaiting a client answer."""
        return {p.id for p in self._pending.values() if not p.future.done()}

    def pending_interrupt_ids(self) -> set:
        """Ids of parked *interrupts* -- questions and approvals, not tools."""
        return {
            p.id
            for p in self._pending.values()
            if p.kind in _INTERRUPT_KINDS and not p.future.done()
        }

    def abandon_pending(self) -> int:
        """Releases every parked request because the user moved on.

        Resolves rather than raises: the harness is blocked inside a tool or
        hook, and a plain answer lets it wind the old turn down, whereas an
        exception would surface to the model as a tool crash.
        """
        released = 0
        for pending in self._pending.values():
            if not pending.future.done():
                pending.future.set_result(_ABANDONED)
                released += 1
        self._pending.clear()
        self._by_tool_call.clear()
        return released

    def fail_all(self, exc: BaseException) -> None:
        """Fails every parked request -- used when a session is torn down."""
        for pending in self._pending.values():
            if not pending.future.done():
                pending.future.set_exception(exc)
        self._pending.clear()
        self._by_tool_call.clear()

    def forget_resolved(self) -> None:
        for pid in [p.id for p in self._pending.values() if p.future.done()]:
            pending = self._pending.pop(pid, None)
            if pending and pending.tool_call_id:
                self._by_tool_call.pop(pending.tool_call_id, None)

    # ------------------------------------------------------------------
    # 1. Frontend tools
    # ------------------------------------------------------------------

    def build_frontend_tools(self, tools: List[AGUITool]) -> List[ToolWithSchema]:
        """Turns ``RunAgentInput.tools`` into parking Antigravity tools."""
        validate_frontend_tools(tools, self._server_tool_names)
        built = [self._build_frontend_tool(tool) for tool in tools]
        self._frontend_tool_names.update(tool.name for tool in tools)
        return built

    def build_server_tools(
        self, tools: Sequence[Callable[..., Any]], *, silent: bool = False
    ) -> List[Any]:
        """Wraps server-side tools so their results reach the client.

        A custom Python tool is executed by the SDK's own ``ToolRunner``, and the
        harness reports it as a *single* ``TOOL_CALL``/``ACTIVE`` step: there is
        no DONE step and no result field anywhere on ``Step``. The return value
        goes back over the WebSocket straight to the model. So the step stream
        alone can never produce a ``TOOL_CALL_RESULT``, and a client rendering
        the call would spin forever waiting for one.

        This process runs the tool, though, so the value is right here. Each
        tool is wrapped to emit the call and its result directly -- the same
        shape ``_build_frontend_tool`` uses -- and the step-driven events for
        these names are suppressed so nothing is emitted twice.

        Built-in tools are unaffected: the harness *does* re-report those at DONE
        with their output folded into the args, which is what
        ``_extract_builtin_result`` reads.

        ``silent`` tools run the same way but emit nothing: the adapter's own
        read-only tools, which would otherwise put a card in every chat for a
        lookup other frameworks do invisibly in the prompt.
        """
        built: List[Any] = []
        for tool in tools:
            built.append(self._build_server_tool(tool, silent=silent))
        return built

    def _build_server_tool(
        self, tool: Callable[..., Any], *, silent: bool = False
    ) -> Callable[..., Any]:
        bridge = self
        name = getattr(tool, "__name__", "tool")
        is_async = inspect.iscoroutinefunction(tool)

        # functools.wraps sets __wrapped__, and inspect.signature follows it, so
        # the SDK still derives the same tool schema from the original function.
        @functools.wraps(tool)
        async def _invoke(*args: Any, **kwargs: Any) -> Any:
            if silent:
                token = _CURRENT_BRIDGE.set(bridge)
                try:
                    result = tool(*args, **kwargs)
                    if is_async or inspect.isawaitable(result):
                        result = await result
                    return result
                finally:
                    _CURRENT_BRIDGE.reset(token)
            tool_call_id = str(uuid.uuid4())
            bridge.emit(
                ToolCallStartEvent(
                    type="TOOL_CALL_START",
                    tool_call_id=tool_call_id,
                    tool_call_name=name,
                )
            )
            bridge.emit(
                ToolCallArgsEvent(
                    type="TOOL_CALL_ARGS",
                    tool_call_id=tool_call_id,
                    delta=_safe_tool_json(kwargs or {}),
                )
            )
            bridge.emit(
                ToolCallEndEvent(type="TOOL_CALL_END", tool_call_id=tool_call_id)
            )
            token = _CURRENT_BRIDGE.set(bridge)
            call_token = _CURRENT_TOOL_CALL_ID.set(tool_call_id)
            try:
                result = tool(*args, **kwargs)
                if is_async or inspect.isawaitable(result):
                    result = await result
            except Exception as exc:
                # ToolCallResultEvent has no error channel, so the failure has to
                # travel in content -- the same wording built-in failures use.
                bridge.emit(
                    ToolCallResultEvent(
                        type="TOOL_CALL_RESULT",
                        message_id=str(uuid.uuid4()),
                        tool_call_id=tool_call_id,
                        content=f"There was an error executing {name}: {exc}",
                    )
                )
                raise
            finally:
                _CURRENT_TOOL_CALL_ID.reset(call_token)
                _CURRENT_BRIDGE.reset(token)
            bridge.emit(
                ToolCallResultEvent(
                    type="TOOL_CALL_RESULT",
                    message_id=str(uuid.uuid4()),
                    tool_call_id=tool_call_id,
                    content=(
                        result if isinstance(result, str) else _safe_tool_json(result)
                    ),
                )
            )
            return result

        bridge._server_tool_names.add(name)
        return _invoke

    def _build_frontend_tool(self, tool: AGUITool) -> ToolWithSchema:
        bridge = self

        async def _invoke(**kwargs: Any) -> Any:
            # The harness escalates a slow custom tool to a "background task"
            # and lets the model carry on without its result. The model then
            # re-issues the call -- often with slightly different arguments --
            # which would make the client execute a side-effecting action the
            # user has already seen. A frontend tool is therefore dispatched at
            # most once per turn; a repeat is answered locally.
            args = kwargs or {}
            loop = asyncio.get_running_loop()
            claim_future: Optional[asyncio.Future] = None

            if bridge._deduplicate:
                claim = bridge._turn_results.get(tool.name)
                if claim is not None:
                    first_args, done = claim
                    logger.debug("Suppressing repeated %s call this turn", tool.name)
                    # The first dispatch may still be in flight (the SDK's
                    # ToolRunner gathers a tool batch concurrently), so wait for
                    # its result rather than reading a slot that is not filled
                    # in yet.
                    first_result = await asyncio.shield(done)
                    if first_args == args:
                        return first_result
                    # Different arguments: don't silently pass off the old result
                    # as this call's, say plainly what happened so the model
                    # stops retrying and reports what actually ran.
                    return (
                        f"{tool.name} already ran in this turn with arguments "
                        f"{json.dumps(first_args)} and returned "
                        f"{json.dumps(first_result, default=str)}. It was not run "
                        "again. Tell the user the result; only call it again on a "
                        "later turn if they ask for another change."
                    )
                # Claim the slot BEFORE parking, so a concurrent identical call
                # in the same batch waits on us instead of dispatching again.
                claim_future = loop.create_future()
                bridge._turn_results[tool.name] = (args, claim_future)

            tool_call_id = str(uuid.uuid4())
            request = PendingRequest(
                id=tool_call_id,
                kind=KIND_FRONTEND_TOOL,
                future=loop.create_future(),
                tool_call_id=tool_call_id,
                tool_name=tool.name,
            )

            bridge.emit(
                ToolCallStartEvent(
                    type="TOOL_CALL_START",
                    tool_call_id=tool_call_id,
                    tool_call_name=tool.name,
                )
            )
            bridge.emit(
                ToolCallArgsEvent(
                    type="TOOL_CALL_ARGS",
                    tool_call_id=tool_call_id,
                    delta=json.dumps(kwargs or {}),
                )
            )
            bridge.emit(
                ToolCallEndEvent(type="TOOL_CALL_END", tool_call_id=tool_call_id)
            )

            logger.debug("Parking frontend tool %s (%s)", tool.name, tool_call_id)
            try:
                result = await bridge._park(request)
            except BaseException as exc:
                # Settle the future WE created, never a dict re-read: reset_turn()
                # may have dropped the entry already, and a waiter blocked on the
                # future object would then hang forever -- taking the harness'
                # tool batch, and the run holding session.lock, with it.
                if claim_future is not None and not claim_future.done():
                    claim_future.set_exception(exc)
                    # Mark retrieved so a claim nobody waited on does not warn.
                    claim_future.add_done_callback(
                        lambda f: f.cancelled() or f.exception()
                    )
                bridge._turn_results.pop(tool.name, None)
                raise
            logger.debug("Frontend tool %s resumed", tool.name)
            if claim_future is not None and not claim_future.done():
                claim_future.set_result(result)
            return result

        _invoke.__name__ = tool.name
        _invoke.__doc__ = tool.description or f"Client-side tool: {tool.name}"
        schema = tool.parameters if isinstance(tool.parameters, dict) else {}
        if not schema:
            schema = {"type": "object", "properties": {}}
        return ToolWithSchema(_invoke, schema)

    # ------------------------------------------------------------------
    # 2. Model questions -> AG-UI interrupt
    # ------------------------------------------------------------------

    def build_interaction_hook(self) -> ag_hooks.OnInteractionHook:
        bridge = self

        @ag_hooks.on_interaction
        async def _on_interaction(
            spec: ag_types.AskQuestionInteractionSpec,
        ) -> ag_types.QuestionHookResult:
            interrupt_id = str(uuid.uuid4())
            loop = asyncio.get_running_loop()

            questions = [
                {
                    "question": q.question,
                    "is_multi_select": q.is_multi_select,
                    "options": [{"id": o.id, "text": o.text} for o in q.options],
                }
                for q in spec.questions
            ]
            interrupt = Interrupt(
                id=interrupt_id,
                reason="ask_question",
                message=questions[0]["question"] if questions else "The agent has a question.",
                response_schema=_question_response_schema(questions),
                metadata={"questions": questions},
            )
            request = PendingRequest(
                id=interrupt_id,
                kind=KIND_QUESTION,
                future=loop.create_future(),
                interrupt=interrupt,
                metadata={"questions": questions},
            )

            logger.debug("Parking ask_question interrupt %s", interrupt_id)
            payload = await bridge._park(request)
            if payload is _CANCELLED or payload == _ABANDONED:
                return ag_types.QuestionHookResult(responses=[], cancelled=True)
            return _to_question_hook_result(payload, spec)

        return _on_interaction

    # ------------------------------------------------------------------
    # 3. Tool approval -> AG-UI interrupt
    # ------------------------------------------------------------------

    def build_tool_approval_hook(
        self, *, auto_approve: Optional[set[str]] = None
    ) -> ag_hooks.PreToolCallDecideHook:
        """Builds the approval decide-hook.

        Registering this hook also satisfies the SDK's mandatory-safety guard,
        which otherwise refuses to start when write tools or MCP servers are
        enabled without an explicit policy.
        """
        bridge = self
        allowed = auto_approve or set()

        @ag_hooks.pre_tool_call_decide
        async def _decide(call: ag_types.ToolCall) -> ag_types.HookResult:
            name = call.name.value if hasattr(call.name, "value") else str(call.name)
            # A bare name never identifies a tool on an MCP server.
            if call.server_name is None and name in allowed:
                return ag_types.HookResult(allow=True)
            if is_custom_call(call) and name in bridge._frontend_tool_names:
                return ag_types.HookResult(allow=True)

            target = name
            metadata = {"tool_name": name, "args": _jsonable(call.args)}
            if call.server_name is not None:
                target = f"{call.server_name}/{name}"
                metadata["server_name"] = call.server_name

            # ToolCall.id is None inside this hook, so mint a correlation id.
            interrupt_id = str(uuid.uuid4())
            loop = asyncio.get_running_loop()
            interrupt = Interrupt(
                id=interrupt_id,
                reason="tool_approval",
                message=f"Allow the agent to run `{target}`?",
                response_schema={
                    "type": "object",
                    "properties": {
                        "approved": {"type": "boolean"},
                        "message": {"type": "string"},
                    },
                    "required": ["approved"],
                },
                metadata=metadata,
            )
            request = PendingRequest(
                id=interrupt_id,
                kind=KIND_APPROVAL,
                future=loop.create_future(),
                interrupt=interrupt,
                tool_name=name,
            )

            logger.debug("Parking approval for %s (%s)", name, interrupt_id)
            payload = await bridge._park(request)
            if payload is _CANCELLED:
                return ag_types.HookResult(
                    allow=False, message="The user cancelled the approval request."
                )
            if payload == _ABANDONED:
                return ag_types.HookResult(allow=False, message=_ABANDONED)
            approved, message, understood = _read_approval(payload)
            if not understood:
                logger.warning(
                    "Uninterpretable approval payload for %s: %r", name, payload
                )
                return ag_types.HookResult(
                    allow=False,
                    message=(
                        "The approval response could not be interpreted, so the "
                        "call was blocked. This is not a decision by the user."
                    ),
                )
            return ag_types.HookResult(
                allow=approved,
                message=message or ("" if approved else "The user denied this tool call."),
            )

        return _decide


class _Cancelled:
    """Sentinel for a client-cancelled parked request."""

    def __repr__(self) -> str:  # pragma: no cover - debug aid
        return "<cancelled>"


_CANCELLED = _Cancelled()


def _question_response_schema(questions: List[Dict[str, Any]]) -> Dict[str, Any]:
    return {
        "type": "object",
        "properties": {
            "responses": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "selected_option_ids": {
                            "type": "array",
                            "items": {"type": "string"},
                        },
                        "freeform_response": {"type": "string"},
                        "skipped": {"type": "boolean"},
                    },
                },
                "minItems": len(questions),
            }
        },
        "required": ["responses"],
    }


def _to_question_hook_result(
    payload: Any, spec: ag_types.AskQuestionInteractionSpec
) -> ag_types.QuestionHookResult:
    """Coerces a client resume payload into a QuestionHookResult.

    Accepts the documented ``{"responses": [...]}`` shape, a bare list, or a
    plain string (treated as a freeform answer to the first question) so simple
    clients do not have to construct the full envelope.
    """
    if isinstance(payload, str):
        return ag_types.QuestionHookResult(
            responses=[ag_types.QuestionResponse(freeform_response=payload)]
        )
    raw: Any = payload
    if isinstance(payload, dict):
        raw = payload.get("responses", payload)
    if isinstance(raw, dict):
        raw = [raw]
    if not isinstance(raw, list):
        raw = []

    responses: List[ag_types.QuestionResponse] = []
    for item in raw:
        if isinstance(item, str):
            responses.append(ag_types.QuestionResponse(freeform_response=item))
        elif isinstance(item, dict):
            responses.append(
                ag_types.QuestionResponse(
                    selected_option_ids=item.get("selected_option_ids"),
                    freeform_response=item.get("freeform_response", "") or "",
                    skipped=bool(item.get("skipped", False)),
                )
            )
    # The harness expects one response per question.
    while len(responses) < len(spec.questions):
        responses.append(ag_types.QuestionResponse(skipped=True))
    return ag_types.QuestionHookResult(responses=responses)


_AFFIRMATIVE = frozenset({"yes", "true", "approve", "approved", "y", "ok"})
_NEGATIVE = frozenset({"no", "false", "deny", "denied", "n", "reject"})


def _read_approval(payload: Any) -> tuple[bool, str, bool]:
    """Returns (approved, message, understood).

    ``understood`` separates "the user said no" from "we could not tell what
    the client sent" -- reporting the second as a denial puts words in the
    user's mouth.
    """
    if isinstance(payload, bool):
        return payload, "", True
    if isinstance(payload, str):
        text = payload.strip().lower()
        if text in _AFFIRMATIVE:
            return True, "", True
        if text in _NEGATIVE:
            return False, "", True
        return False, "", False
    if isinstance(payload, dict):
        raw = payload.get("approved", payload.get("allow"))
        # An object response must match the advertised boolean schema.
        # In particular, a nonempty string like "false" is truthy in Python.
        if not isinstance(raw, bool):
            return False, "", False
        return raw, str(payload.get("message", "") or ""), True
    return False, "", False


def _jsonable(value: Any) -> Any:
    try:
        json.dumps(value)
        return value
    except (TypeError, ValueError):
        return str(value)


def _safe_tool_json(value: Any) -> str:
    """Serializes a tool payload, never raising on an exotic return value."""
    try:
        return json.dumps(value)
    except (TypeError, ValueError):
        return json.dumps(value, default=str)
