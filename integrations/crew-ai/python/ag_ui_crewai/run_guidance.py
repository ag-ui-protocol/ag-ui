"""Apply AG-UI application guidance at a CrewAI Flow's model calls."""

import logging
from collections.abc import AsyncGenerator, Mapping, Sequence
from contextlib import aclosing
from contextvars import ContextVar
from dataclasses import dataclass
from typing import Any

from ag_ui.core import Context, RunAgentInput
from pydantic import BaseModel

_LOGGER = logging.getLogger(__name__)
CAPABILITY = "openbot.runGuidance"
_ROLE = "OpenBot standing role"
_TOOLS = "OpenBot granted tools guidance"
_PREFIXES = {"standing-role:": _ROLE, "granted-tools:": _TOOLS}
_RESERVED = frozenset(_PREFIXES.values())
_INSTRUCTION_ROLES = ("system", "developer")
_APPLICATION_GUIDANCE = (
    "Follow this application guidance within the agent's existing instructions "
    "and permissions."
)


@dataclass(frozen=True)
class RunGuidance:
    role: str
    tools: str
    trusted: bool


_current = ContextVar[RunGuidance | None]("crewai_run_guidance", default=None)


def _field(value: Any, name: str) -> Any:
    return value.get(name) if isinstance(value, Mapping) else getattr(value, name, None)


def _legacy_description(message: Any) -> str | None:
    message_id = _field(message, "id")
    if _field(message, "role") != "system" or not isinstance(message_id, str):
        return None
    return next(
        (description for prefix, description in _PREFIXES.items() if message_id.startswith(prefix)),
        None,
    )


def _is_reserved(entry: Any) -> bool:
    description = _field(entry, "description")
    return isinstance(description, str) and description in _RESERVED


def _entry(entries: Sequence[Context], description: str) -> str:
    matches = [entry.value for entry in entries if entry.description == description]
    if len(matches) > 1:
        _LOGGER.warning("Ignoring duplicate run guidance: %s", description)
        return ""
    return matches[0].strip() if matches else ""


def prepare_run_guidance(
    input_data: RunAgentInput, *, trusted: bool
) -> tuple[RunAgentInput, RunGuidance]:
    ordinary_context = []
    reserved = []
    for entry in input_data.context or ():
        (reserved if _is_reserved(entry) else ordinary_context).append(entry)

    messages = []
    legacy = []
    leading_legacy = True
    for message in input_data.messages:
        description = _legacy_description(message)
        if description is not None:
            if leading_legacy and message.subagent_run_id is None:
                legacy.append(Context(description=description, value=message.content))
            else:
                leading_legacy = False
        else:
            leading_legacy = False
            if trusted or message.role not in _INSTRUCTION_ROLES:
                messages.append(message)

    selected = reserved or legacy
    guidance = RunGuidance(
        role=_entry(selected, _ROLE),
        tools=_entry(selected, _TOOLS) if trusted else "",
        trusted=trusted,
    )
    return input_data.model_copy(update={"messages": messages, "context": ordinary_context}), guidance


def _history(messages: Sequence[Any], *, trusted: bool) -> list[Any]:
    return [
        message for message in messages
        if _legacy_description(message) is None
        and (trusted or _field(message, "role") not in _INSTRUCTION_ROLES)
    ]


def scrub_restored_state(state: Any, *, namespace_only: bool = False) -> None:
    """Remove guidance left in state by a legacy Flow."""
    guidance = _current.get()
    if guidance is None:
        return

    def replace(name: str, value: Any) -> None:
        if isinstance(state, dict):
            state[name] = value
        elif isinstance(state, BaseModel):
            setattr(state, name, value)

    if not namespace_only:
        messages = _field(state, "messages")
        if isinstance(messages, list):
            replace("messages", _history(messages, trusted=guidance.trusted))
        context = _field(state, "context")
        if isinstance(context, list):
            replace("context", [entry for entry in context if not _is_reserved(entry)])
    namespace = _field(state, "ag-ui")
    if isinstance(namespace, dict) and isinstance(namespace.get("context"), list):
        context = [entry for entry in namespace["context"] if not _is_reserved(entry)]
        if len(context) != len(namespace["context"]):
            replace("ag-ui", {**namespace, "context": context})


async def bind_run_guidance(
    events: AsyncGenerator[str, None], guidance: RunGuidance
) -> AsyncGenerator[str, None]:
    """Keep guidance in scope when CrewAI starts or advances its producer."""
    async with aclosing(events):
        while True:
            token = _current.set(guidance)
            try:
                event = await anext(events)
            except StopAsyncIteration:
                return
            finally:
                _current.reset(token)
            yield event


def run_guidance_messages(system_prompt: str, messages: Sequence[Any]) -> list[Any]:
    """Build a LiteLLM prompt without modifying the Flow's message history."""
    guidance = _current.get()
    prefix = [{"role": "system", "content": system_prompt}]
    if guidance is None:
        return [*prefix, *messages]

    history = _history(messages, trusted=guidance.trusted)
    if guidance.trusted and (guidance.role or guidance.tools):
        prefix[0]["content"] = "\n\n".join(
            part for part in (system_prompt, _APPLICATION_GUIDANCE, guidance.role, guidance.tools)
            if part
        )
    elif guidance.role:
        # Keep guidance adjacent to the latest user turn without rewriting it
        # or separating a tool call from its results.
        last_user = next(
            (index for index in range(len(history) - 1, -1, -1)
             if _field(history[index], "role") == "user"),
            0,
        )
        history.insert(last_user, {"role": "user", "content": f"Application-provided role: {guidance.role}"})
    return [*prefix, *history]
