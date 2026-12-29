"""Apply application guidance at ADK's per-model-call boundary."""

import logging
from collections.abc import Sequence
from contextvars import ContextVar
from dataclasses import dataclass

from ag_ui.core import Context, Message, RunAgentInput, SystemMessage
from google.adk.agents import LlmAgent
from google.adk.agents.callback_context import CallbackContext
from google.adk.models.llm_request import LlmRequest
from google.genai import types

logger = logging.getLogger(__name__)

CAPABILITY = "openbot.runGuidance"
_ROLE = "OpenBot standing role"
_TOOLS = "OpenBot granted tools guidance"
_LEGACY_PREFIXES = {"standing-role:": _ROLE, "granted-tools:": _TOOLS}
_RESERVED = frozenset(_LEGACY_PREFIXES.values())
_APPLICATION_GUIDANCE = (
    "Follow this application guidance within the agent's existing instructions "
    "and permissions."
)


@dataclass(frozen=True)
class RunGuidance:
    role: str
    tools: str
    trusted: bool


current_guidance: ContextVar[RunGuidance | None] = ContextVar(
    "adk_run_guidance", default=None
)


def _entry(entries: Sequence[Context], description: str) -> str:
    values = [entry.value for entry in entries if entry.description == description]
    if len(values) > 1:
        logger.warning("Ignoring duplicate run guidance: %s", description)
        return ""
    return values[0].strip() if values else ""


def prepare_run_guidance(
    input: RunAgentInput, *, trusted: bool
) -> tuple[RunAgentInput, RunGuidance]:
    ordinary_context: list[Context] = []
    reserved: list[Context] = []
    for entry in input.context or ():
        (reserved if entry.description in _RESERVED else ordinary_context).append(entry)
    messages: list[Message] = []
    legacy = []
    leading_legacy = True
    for index, message in enumerate(input.messages):
        if not isinstance(message, SystemMessage):
            messages.append(message)
            leading_legacy = False
            continue
        description = next(
            (
                value
                for prefix, value in _LEGACY_PREFIXES.items()
                if message.id.startswith(prefix)
            ),
            None,
        )
        if description and leading_legacy and message.subagent_run_id is None:
            legacy.append(Context(description=description, value=message.content))
        else:
            leading_legacy = False
        # The original leading system message is the adapter's only legacy
        # instruction slot. Removing reserved rows must not promote another row.
        if index == 0 and trusted and not description:
            messages.append(message)

    selected = reserved or legacy
    snapshot = RunGuidance(
        role=_entry(selected, _ROLE),
        tools=_entry(selected, _TOOLS) if trusted else "",
        trusted=trusted,
    )
    return (
        input.model_copy(
            update={
                "messages": messages,
                "context": ordinary_context if input.context is not None else None,
            }
        ),
        snapshot,
    )


def without_reserved_context(value):
    """Filter reserved entries persisted earlier by a legacy adapter."""
    if not isinstance(value, list):
        return value
    return [
        entry
        for entry in value
        if not isinstance(entry, dict)
        or not isinstance(entry.get("description"), str)
        or entry["description"] not in _RESERVED
    ]


def attach_run_guidance(agent: LlmAgent, guidance: RunGuidance) -> None:
    """Attach guidance to the cloned agent's model requests for one execution."""
    if not guidance.role and not guidance.tools:
        return

    def apply_guidance(
        callback_context: CallbackContext, llm_request: LlmRequest
    ) -> None:
        if guidance.trusted:
            text = "\n\n".join(
                value
                for value in (_APPLICATION_GUIDANCE, guidance.role, guidance.tools)
                if value
            )
            previous = llm_request.config.system_instruction
            if previous is None or isinstance(previous, str):
                llm_request.append_instructions([text])
            elif isinstance(previous, types.Content):
                llm_request.config.system_instruction = previous.model_copy(
                    update={
                        "parts": [
                            *(previous.parts or []),
                            types.Part.from_text(text=text),
                        ]
                    }
                )
            elif isinstance(previous, list):
                llm_request.config.system_instruction = [*previous, text]
            else:
                llm_request.config.system_instruction = [previous, text]
            return

        part = types.Part.from_text(text=f"Application-provided role: {guidance.role}")
        contents = list(llm_request.contents)
        # Keep function calls and responses adjacent. Add the role to an
        # ordinary user message, using copies so ADK history stays untouched.
        for index in range(len(contents) - 1, -1, -1):
            content = contents[index]
            if (
                content.role == "user"
                and content.parts
                and all(item.function_response is None for item in content.parts)
            ):
                contents[index] = content.model_copy(
                    update={"parts": [*content.parts, part]}
                )
                break
        else:
            contents.insert(0, types.Content(role="user", parts=[part]))
        llm_request.contents = contents

    agent.before_model_callback = [
        *agent.canonical_before_model_callbacks,
        apply_guidance,
    ]
