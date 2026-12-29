"""AG-UI agent backed by a native GitHub Copilot SDK session."""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import re
import uuid
from collections.abc import AsyncIterator, Callable
from copy import deepcopy
from dataclasses import dataclass, field
from typing import Any

from ag_ui.core import (
    BaseEvent,
    CustomEvent,
    Interrupt,
    RunAgentInput,
    RunErrorEvent,
    RunFinishedEvent,
    RunFinishedInterruptOutcome,
    RunStartedEvent,
    StateSnapshotEvent,
    ToolMessage,
)
from copilot.rpc import ExternalToolTextResultForLlm, HandlePendingToolCallRequest
from copilot.tools import Tool, ToolInvocation, ToolResult

from .mapper import EventMapper

logger = logging.getLogger(__name__)

#: Native sessions are process-local; a restart drops suspended tool calls.
MAX_THREADS = 32
#: Quiet period after a pending tool request before handing off to the browser.
HANDOFF_DELAY = 0.05


@dataclass
class ToolContext:
    """What a server-side tool handler gets besides its arguments."""

    invocation: ToolInvocation
    #: Shared state the client sent with the current run.
    state: Any
    #: Emit an AG-UI event into the current run, ordered with the native stream;
    #: a no-op once that run ended.
    emit: Callable[[BaseEvent], None]
    #: Replace the shared state (a STATE_SNAPSHOT).
    set_state: Callable[[Any], None]


@dataclass
class AGUITool:
    """A server-side tool. Omit ``handler`` to make the call pause for the browser."""

    name: str
    description: str = ""
    parameters: dict[str, Any] | None = None
    handler: Callable[[Any, ToolContext], Any] | None = None
    skip_permission: bool = False


@dataclass
class _Pending:
    request_id: str
    tool_name: str
    args: Any
    subagent_run_id: str | None = None


@dataclass
class _Thread:
    mapper: EventMapper = field(default_factory=EventMapper)
    session: Any = None
    #: AG-UI toolCallId -> the suspended external tool call this process still holds.
    pending: dict[str, _Pending] = field(default_factory=dict)
    #: ``u:`` user ids and ``t:`` tool call ids the native session consumed; outlives dispose.
    delivered: set[str] = field(default_factory=set)
    #: Native events and, tagged as ``{"type": "agui", "event": ..., "run": ...}``,
    #: handler-emitted ones; another run drops them.
    queue: asyncio.Queue = field(default_factory=asyncio.Queue)
    state: Any = None
    #: Identity of the active run: handler callbacks act only while it is still the active one.
    run: object | None = None
    busy: bool = False
    #: The frontend tool list the live session was opened with.
    tools: list[Any] | None = None
    #: Names the live session registered without a handler: their calls suspend.
    paused: set[str] = field(default_factory=set)
    #: The one teardown every concurrent dispose of this thread awaits.
    closing: asyncio.Task | None = None
    #: Server-side handlers still executing; the browser handoff waits for them.
    running: int = 0


def _byok_provider() -> dict[str, Any]:
    """Route inference at an OpenAI-compatible endpoint when one is configured."""
    base_url = os.getenv("OPENAI_BASE_URL")
    if not base_url:
        return {}
    model = os.getenv("OPENAI_CHAT_MODEL_ID")
    return {
        "provider": {
            "type": "openai",
            "base_url": base_url,
            "api_key": os.getenv("OPENAI_API_KEY", ""),
        },
        **({"model": model} if model else {}),
    }


def _user_input(content: Any) -> tuple[str, list[dict[str, Any]]]:
    """Unsupported media retains a text placeholder rather than disappearing silently."""
    if isinstance(content, str):
        return content, []
    out: list[dict[str, Any]] = []
    text: list[str] = []
    warned = False
    for part in content if isinstance(content, list) else []:
        if part.type == "text":
            text.append(part.text)
            continue
        source = getattr(part, "source", None)
        data = getattr(source, "value", None)
        mime = getattr(source, "mime_type", None)
        if data and mime and getattr(source, "type", "data") == "data":
            out.append(
                {"type": "blob", "data": re.sub(r"^data:[^,]*,", "", data), "mimeType": mime}
            )
        else:
            text.append(f"[Unsupported {part.type} content]")
            if not warned:
                logger.warning(
                    "Unsupported media: using text placeholders; only inline data is forwarded"
                )
                warned = True
    return "\n".join(text), out


def _parse_json(text: str) -> Any:
    try:
        return json.loads(text)
    except ValueError:
        return text


def _build_prompt(input_data: RunAgentInput, user_content: str) -> str:
    """State and context belong in the prompt preamble, like the sibling SDK integrations."""
    parts: list[str] = []
    if input_data.context:
        parts.append("## Context from the application")
        parts.extend(f"- {entry.description}: {entry.value}" for entry in input_data.context)
        parts.append("")
    if input_data.state:
        parts.append("## Current shared state")
        parts.append(f"```json\n{json.dumps(input_data.state, indent=2)}\n```")
        parts.append("")
    parts.append(user_content)
    return "\n".join(parts)


class CopilotAgent:
    """Serves one Copilot SDK session per AG-UI thread.

    Frontend tools are registered without a handler, so the runtime suspends the
    call and reports it as ``external_tool.requested``. The run then finishes, the
    browser executes the tool, and the next ``RunAgentInput`` carries a
    ``role: "tool"`` message that resolves the *original* RPC through
    ``handle_pending_tool_call`` — the result is never re-prompted as user text.
    """

    def __init__(
        self,
        client: Any,
        *,
        name: str = "copilot",
        model: str = "gpt-5.4-mini",
        instructions: str | None = None,
        tools: list[AGUITool] | None = None,
        session_options: dict[str, Any] | None = None,
        predict_state: list[dict[str, str]] | None = None,
        interrupts: dict[str, Callable[[Any, Any], Any]] | None = None,
        run_timeout: float = 120.0,
        max_pending_tools: int = 32,
    ):
        """
        ``predict_state`` entries (``{"state_key", "tool", "tool_argument"}``) are
        emitted as a ``PredictState`` CUSTOM event at the start of every run.

        ``interrupts`` names handler-less tools that pause the run with an interrupt
        outcome instead of a plain finish; the function maps the client's resume
        payload to the result the model sees when the paused call continues.
        """
        self.client = client
        self.name = name
        self.model = model
        self.instructions = instructions
        self.tools = tools or []
        self.session_options = session_options or {}
        self.predict_state = predict_state
        self.interrupts = interrupts or {}
        self.run_timeout = run_timeout
        self.max_pending_tools = max_pending_tools
        self._threads: dict[str, _Thread] = {}
        # ponytail: never pruned (a few ids per turn), like the native sessions it mirrors.
        self._delivered: dict[str, set[str]] = {}
        # A disposed thread resumes its own native session, never another agent's.
        self._session_prefix = str(uuid.uuid4())

    async def close(self) -> None:
        """Close the live sessions and delete their native history.

        Call at host shutdown, once the host stops admitting runs and drains them.
        """
        for thread_id in list(self._threads):
            await self._dispose(thread_id)
        # Best effort: the ledger names every thread this agent opened; ids never stored just fail.
        # ponytail: a run still opening its session during the sweep leaves it on disk, and every
        # delete starts at once; gate admissions or batch the deletes if either starts to matter.
        await asyncio.gather(
            *(
                asyncio.wait_for(self.client.delete_session(self._session_id(thread_id)), 5)
                for thread_id in list(self._delivered)
            ),
            return_exceptions=True,
        )

    def _session_id(self, thread_id: str) -> str:
        # The CLI accepts only [A-Za-z0-9_-] ids, so the thread id is hashed.
        return f"{self._session_prefix}-{hashlib.sha256(thread_id.encode()).hexdigest()}"

    async def _dispose(self, thread_id: str, thread: _Thread | None = None) -> None:
        if thread is None:
            thread = self._threads.get(thread_id)
        if thread is None:
            return
        if thread.closing is None:
            # Stay reserved until closed, so a retry cannot resume the same native session
            # mid-teardown. Set before scheduling: the teardown task starts a loop step later.
            thread.busy = True
            thread.closing = asyncio.ensure_future(self._teardown(thread_id, thread))
        # Shielded so a cancelled caller cannot leave the thread reserved forever.
        await asyncio.shield(thread.closing)

    async def _teardown(self, thread_id: str, thread: _Thread) -> None:
        try:
            if thread.session is not None:
                for closer in (thread.session.abort, thread.session.disconnect):
                    try:
                        await asyncio.wait_for(closer(), 5)
                    except Exception:  # noqa: BLE001, S110 -- cleanup is best effort.
                        pass
        finally:
            # Even a cancelled teardown frees the slot; admissions join `closing` entries.
            if self._threads.get(thread_id) is thread:
                self._threads.pop(thread_id, None)

    def _bind(self, thread: _Thread, tool: AGUITool) -> Tool:
        """Server-side handlers get the AG-UI run context; handler-less tools pause."""
        if tool.handler is None:
            return Tool(
                tool.name, tool.description, parameters=tool.parameters, skip_permission=True
            )

        async def handler(invocation: ToolInvocation) -> ToolResult:
            # A retained context must not write into a later run's state or stream.
            run = thread.run

            def live() -> bool:
                return run is not None and thread.run is run

            def emit(event: BaseEvent) -> None:
                if live():
                    thread.queue.put_nowait({"type": "agui", "event": event, "run": run})

            def set_state(snapshot: Any) -> None:
                if live():
                    thread.state = deepcopy(snapshot)
                    emit(StateSnapshotEvent(snapshot=deepcopy(thread.state)))

            context = ToolContext(
                invocation=invocation,
                state=thread.state,
                emit=emit,
                set_state=set_state,
            )
            thread.running += 1
            try:
                result = tool.handler(invocation.arguments or {}, context)
                if asyncio.iscoroutine(result):
                    result = await result
            finally:
                thread.running -= 1
            if isinstance(result, ToolResult):
                return result
            return ToolResult(
                text_result_for_llm=result if isinstance(result, str) else json.dumps(result)
            )

        return Tool(
            tool.name,
            tool.description,
            handler=handler,
            parameters=tool.parameters,
            skip_permission=tool.skip_permission,
        )

    async def _create_session(
        self, thread: _Thread, input_data: RunAgentInput, *, new_turn: bool
    ) -> Any:
        # Frontend tools are declared without a handler: that is what makes the
        # runtime suspend the call instead of executing it.
        tools = [self._bind(thread, tool) for tool in self.tools] + [
            Tool(
                name=tool.name,
                description=tool.description,
                parameters=tool.parameters,
                skip_permission=True,
            )
            for tool in input_data.tools
        ]
        # The runtime rejects duplicate names; failing first keeps resume recovery
        # from deleting the history.
        names = [tool.name for tool in tools]
        if (duplicate := next((n for n in names if names.count(n) > 1), None)) is not None:
            raise ValueError(f"Duplicate tool name: {duplicate}")
        thread.tools = deepcopy(input_data.tools)
        thread.paused = {tool.name for tool in tools if tool.handler is None}
        # Only the tools registered here, plus the `task` built-in when custom
        # agents exist (it is what dispatches them). Required by mode="empty".
        available = ["custom:*"] + (
            ["builtin:task"] if self.session_options.get("custom_agents") else []
        )
        options: dict[str, Any] = {
            "model": self.model,
            "streaming": True,
            "available_tools": available,
        }
        if self.instructions:
            options["system_message"] = {"mode": "append", "content": self.instructions}
        options.update(_byok_provider())
        options.update(self.session_options)
        # Set after session_options: replacing these would silently disconnect the run.
        options["tools"] = tools
        options["on_event"] = lambda event: thread.queue.put_nowait(event.to_dict())
        # A stable id lets the next run resume the on-disk history after a cancel
        # or failure disposed the live session, instead of starting empty.
        session_id = self._session_id(input_data.thread_id)
        options.pop("session_id", None)
        if await self.client.get_session_metadata(session_id):
            # create-only in SDK 1.0.34; resume rejects them
            create_only = (
                "cloud",
                "name",
                "refresh_custom_instructions",
                "trust_working_directory",
            )
            resume_options = {k: v for k, v in options.items() if k not in create_only}
            try:
                return await self.client.resume_session(session_id, **resume_options)
            except Exception:
                # The SDK already tried transcript recovery; without a reset every later
                # run of this thread fails. Only a run ending in a new user turn may reset
                # it, never a replay.
                # ponytail: any resume error resets; classify once the SDK exposes error codes.
                if not new_turn:
                    raise
                logger.warning(
                    "Resume failed; deleting session %s and starting this thread fresh",
                    session_id,
                    exc_info=True,
                )
                await self.client.delete_session(session_id)
                thread.queue = asyncio.Queue()
        return await self.client.create_session(session_id=session_id, **options)

    async def _resolve_pending(self, thread: _Thread, message: Any) -> None:
        call = thread.pending.pop(message.tool_call_id, None)
        if call is None:  # A duplicate result for a call that was already resolved.
            return
        text = (
            message.content
            if isinstance(message.content, str)
            else "".join(getattr(p, "text", "") for p in message.content)
        )
        resume = self.interrupts.get(call.tool_name)
        # An interrupt's answer arrives as the tool result; the mapper decides what the model reads.
        content: Any = (
            resume(_parse_json(text), call.args) if resume and not message.error else text
        )
        # An errored browser tool must reach the model as a failure, not a success.
        result: Any = (
            ExternalToolTextResultForLlm(
                text_result_for_llm=text or message.error,
                result_type="failure",
                error=message.error,
            )
            if getattr(message, "error", None)
            else content
            if isinstance(content, str)
            else json.dumps(content)
        )
        response = await thread.session.rpc.tools.handle_pending_tool_call(
            HandlePendingToolCallRequest(request_id=call.request_id, result=result)
        )
        if not response.success:
            raise RuntimeError("Native pending tool call could not be resolved")
        thread.delivered.add(f"t:{message.tool_call_id}")

    def _interrupt_outcome(self, thread: _Thread) -> RunFinishedInterruptOutcome | None:
        """Suspended interrupt tools turn the finish into an outcome the client must resume."""
        interrupts = [
            Interrupt(
                id=call_id,
                reason="tool_call",
                tool_call_id=call_id,
                message=f"Paused in {call.tool_name}",
                metadata={"reason": call.args},
                subagent_run_id=call.subagent_run_id,
            )
            for call_id, call in thread.pending.items()
            if call.tool_name in self.interrupts
        ]
        return RunFinishedInterruptOutcome(interrupts=interrupts) if interrupts else None

    async def _next_event(self, thread: _Thread, deadline: float) -> dict[str, Any] | None:
        """Next native event, or ``None`` once the stream goes quiet or the run expires."""
        loop = asyncio.get_running_loop()
        while (remaining := deadline - loop.time()) > 0:
            wait = min(HANDOFF_DELAY, remaining) if thread.pending else remaining
            try:
                return await asyncio.wait_for(thread.queue.get(), wait)
            except TimeoutError:
                # A tool can enqueue its final event just as wait_for cancels the queue read.
                if not thread.running and thread.queue.empty():
                    return None
        return None

    async def run(self, input_data: RunAgentInput) -> AsyncIterator[BaseEvent]:
        loop = asyncio.get_running_loop()
        deadline = loop.time() + self.run_timeout

        # A stale answer must not take a cache slot or tear down the live session's other pending calls.
        known = self._threads.get(input_data.thread_id)
        delivered = self._delivered.get(input_data.thread_id, set())
        if any(
            (known is None or entry.interrupt_id not in known.pending)
            and f"t:{entry.interrupt_id}" not in delivered
            for entry in input_data.resume or []
        ):
            yield RunStartedEvent(thread_id=input_data.thread_id, run_id=input_data.run_id)
            yield RunErrorEvent(message="Unknown or expired interrupt", code="COPILOT_SDK_ERROR")
            return

        # Re-inserting keeps the dict in least-recently-used order.
        thread = self._threads.pop(input_data.thread_id, None)
        while thread is None and len(self._threads) >= MAX_THREADS:
            # Join a teardown already freeing a slot before evicting another thread,
            # and never evict a thread mid-run: that would abort a live stream. A thread
            # awaiting an approval goes last, so abandoned approvals cannot block admission.
            entries = self._threads.items()
            victim = next((key for key, entry in entries if entry.closing), None)
            if victim is None:
                victim = next(
                    (key for key, entry in entries if not (entry.busy or entry.pending)), None
                )
            if victim is None:
                victim = next((key for key, entry in entries if not entry.busy), None)
            if victim is None:
                yield RunStartedEvent(thread_id=input_data.thread_id, run_id=input_data.run_id)
                yield RunErrorEvent(
                    message="Thread capacity reached; every thread has an active run",
                    code="COPILOT_SDK_ERROR",
                )
                return
            await self._dispose(victim)
            # A concurrent run for this thread may have opened it while we waited.
            thread = self._threads.pop(input_data.thread_id, None)
        if thread is None:
            thread = _Thread(delivered=self._delivered.setdefault(input_data.thread_id, set()))
        self._threads[input_data.thread_id] = thread
        if thread.busy:
            # Refuse outside the try below: its finally would release the active run's flag.
            yield RunStartedEvent(thread_id=input_data.thread_id, run_id=input_data.run_id)
            yield RunErrorEvent(
                message="Thread already has an active run", code="COPILOT_SDK_ERROR"
            )
            return

        failed = finished = False
        try:
            # Inside the try so a client disconnect at any yield still releases busy.
            thread.busy = True
            thread.state = input_data.state
            thread.run = object()

            yield RunStartedEvent(thread_id=input_data.thread_id, run_id=input_data.run_id)
            for event in thread.mapper.resume():
                yield event
            if self.predict_state:
                yield CustomEvent(name="PredictState", value=self.predict_state)

            # Only results resolving a call this process still holds are actionable;
            # AG-UI clients replay the whole transcript on every run.
            results = [
                message
                for message in input_data.messages
                if message.role == "tool" and message.tool_call_id in thread.pending
            ]
            users = [message for message in input_data.messages if message.role == "user"]
            last_user = users[-1] if users else None
            new_user = (
                _user_input(last_user.content)
                if last_user is not None and f"u:{last_user.id}" not in thread.delivered
                else None
            )

            for entry in input_data.resume or []:
                if entry.interrupt_id not in thread.pending:
                    continue  # A replay of an answer already delivered.
                if not any(r.tool_call_id == entry.interrupt_id for r in results):
                    results.append(
                        ToolMessage(
                            id=f"resume:{entry.interrupt_id}",
                            tool_call_id=entry.interrupt_id,
                            content=json.dumps(
                                {"cancelled": True}
                                if entry.status == "cancelled"
                                else entry.payload
                            ),
                        )
                    )
            # Only a run that continues a tool call needs the old session; resolved
            # tool messages stay in the replayed transcript forever.
            if (
                thread.session is None
                and input_data.messages
                and input_data.messages[-1].role == "tool"
                and f"t:{input_data.messages[-1].tool_call_id}" not in thread.delivered
            ):
                raise RuntimeError("Pending tool session was lost; start a new thread")
            # Tools are fixed when a session opens: a new turn with a different tool
            # list re-opens it, resuming the same native history by ID.
            if (
                thread.session is not None
                and new_user
                and not thread.pending
                and thread.tools != input_data.tools
            ):
                # Resuming while the old connection may still deliver events could end
                # the new run early, so a failed detach fails the run.
                try:
                    await asyncio.wait_for(
                        thread.session.disconnect(), max(deadline - loop.time(), 0)
                    )
                except TimeoutError as exc:
                    raise TimeoutError("Session re-open timed out") from exc
                thread.session = None
                thread.queue = asyncio.Queue()
            if thread.session is None:
                thread.session = await asyncio.wait_for(
                    self._create_session(
                        thread,
                        input_data,
                        new_turn=bool(new_user) and input_data.messages[-1] is last_user,
                    ),
                    max(deadline - loop.time(), 0),
                )

            if not (results or new_user):
                # Nothing new to do: a replayed transcript with no unresolved work.
                for event in thread.mapper.finish():
                    yield event
                for event in thread.mapper.suspend():
                    yield event
                finished = True
                yield RunFinishedEvent(
                    thread_id=input_data.thread_id,
                    run_id=input_data.run_id,
                    outcome=self._interrupt_outcome(thread),
                )
                return
            if new_user:
                # Sent first: the runtime queues it behind the paused turn, so it runs once
                # that turn's tool calls settle below.
                text, attachments = new_user
                await asyncio.wait_for(
                    thread.session.send(
                        _build_prompt(
                            input_data,
                            text or ("Describe the attached media." if attachments else ""),
                        ),
                        **({"attachments": attachments} if attachments else {}),
                    ),
                    max(deadline - loop.time(), 0),
                )
                # After the ack, so a failed send stays retryable.
                # ponytail: a timed-out send that did arrive is sent again on retry.
                thread.delivered.add(f"u:{last_user.id}")
                # The user moved on: a call left unanswered would block the turn forever.
                answered = {r.tool_call_id for r in results}
                results += [
                    ToolMessage(
                        id=f"cancel:{call_id}",
                        tool_call_id=call_id,
                        content="",
                        error="The user sent a new message instead of answering",
                    )
                    for call_id in thread.pending
                    if call_id not in answered
                ]
            if results:
                # Settle every resolver before raising, so none outlives the teardown.
                outcomes = await asyncio.wait_for(
                    asyncio.gather(
                        *(self._resolve_pending(thread, r) for r in results),
                        return_exceptions=True,
                    ),
                    max(deadline - loop.time(), 0),
                )
                if error := next((o for o in outcomes if isinstance(o, BaseException)), None):
                    raise error

            while True:
                raw = await self._next_event(thread, deadline)
                if raw is None:
                    # Quiet with suspended tool calls: hand off to the browser. A server
                    # tool still running here means the deadline hit, not a handoff.
                    if thread.pending and not thread.running:
                        break
                    raise TimeoutError("Run timed out")
                kind, data = raw["type"], raw.get("data") or {}
                if kind == "agui":
                    if raw["run"] is thread.run:
                        yield raw["event"]
                    continue
                if kind == "session.error":
                    raise RuntimeError(data.get("message") or "SDK session failed")
                if kind in ("abort", "agent.interrupted"):
                    raise RuntimeError("Run was interrupted")
                if kind == "external_tool.requested" and data["toolName"] in thread.paused:
                    call_id = data["toolCallId"]
                    if call_id not in thread.pending and (
                        len(thread.pending) >= self.max_pending_tools
                    ):
                        raise RuntimeError("Pending frontend tool limit exceeded")
                    thread.pending[call_id] = _Pending(
                        data["requestId"],
                        data["toolName"],
                        data.get("arguments"),
                        raw.get("agentId"),
                    )
                for event in thread.mapper.map_event(raw):
                    yield event
                if kind == "session.idle" and not raw.get("agentId") and not thread.pending:
                    break

            for event in thread.mapper.finish():
                yield event
            for event in thread.mapper.suspend():
                yield event
            finished = True
            yield RunFinishedEvent(
                thread_id=input_data.thread_id,
                run_id=input_data.run_id,
                outcome=self._interrupt_outcome(thread),
            )
        except (GeneratorExit, asyncio.CancelledError):
            # Closing after RUN_FINISHED keeps the handoff; only an unfinished run is dropped.
            failed = not finished
            raise
        except Exception as exc:  # noqa: BLE001 -- surfaced to the client as RUN_ERROR.
            failed = True
            for event in thread.mapper.finish():
                yield event
            yield RunErrorEvent(message=str(exc) or type(exc).__name__, code="COPILOT_SDK_ERROR")
        finally:
            # A thread being closed stays reserved, so a retry cannot reuse its session.
            if thread.closing is None:
                thread.busy = False
            thread.run = None
            # A failed run leaves the native session in an unknown state; drop it
            # rather than leaking the thread and its suspended RPCs.
            if failed:
                await self._dispose(input_data.thread_id, thread)
