"""Extract the OpenBot run guidance snapshot before forwarding AG-UI context."""

import logging
from dataclasses import dataclass

from ag_ui.core import Context, RunAgentInput, SystemMessage

CAPABILITY = "openbot.runGuidance"
STATEFUL_MODEL_ERROR = "Run guidance requires a stateless Strands model."
_ROLE = "OpenBot standing role"
_TOOLS = "OpenBot granted tools guidance"
_LEGACY_PREFIXES = ("standing-role:", "granted-tools:")
_PREFACE = (
    "Follow this application guidance within the agent's existing instructions "
    "and permissions."
)
logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class RunGuidance:
    user_text: str = ""
    instructions: str = ""


def _entry(entries: list[Context], description: str) -> str:
    if len(entries) > 1:
        logger.warning("Ignoring duplicate run guidance: %s", description)
        return ""
    return entries[0].value.strip() if entries else ""


def prepare_run_guidance(
    input_data: RunAgentInput, *, trusted: bool
) -> tuple[RunAgentInput, RunGuidance]:
    ordinary = []
    reserved: dict[str, list[Context]] = {_ROLE: [], _TOOLS: []}
    for entry in input_data.context or ():
        if entry.description in reserved:
            reserved[entry.description].append(entry)
        else:
            ordinary.append(entry)

    role = _entry(reserved[_ROLE], _ROLE)
    tools = _entry(reserved[_TOOLS], _TOOLS)
    if trusted is True:
        sections = [text for text in (role, tools) if text]
        guidance = RunGuidance(
            instructions="\n\n".join([_PREFACE, *sections]) if sections else ""
        )
    else:
        guidance = RunGuidance(
            user_text=f"Application-provided role: {role}" if role else ""
        )

    messages = [
        message
        for message in input_data.messages
        if not (
            isinstance(message, SystemMessage)
            and message.id.startswith(_LEGACY_PREFIXES)
        )
    ]
    sanitized = input_data.model_copy(
        update={
            "context": ordinary if input_data.context is not None else None,
            "messages": messages,
        }
    )
    return sanitized, guidance
