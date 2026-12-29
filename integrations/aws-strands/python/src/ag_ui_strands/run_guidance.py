"""Extract the OpenBot run guidance snapshot before forwarding AG-UI context."""

import logging
from dataclasses import dataclass

from ag_ui.core import RunAgentInput, SystemMessage

CAPABILITY = "openbot.runGuidance"
STATEFUL_MODEL_ERROR = "Run guidance requires a stateless Strands model."
_ROLE = "OpenBot standing role"
_TOOLS = "OpenBot granted tools guidance"
_LEGACY_PREFIXES = {"standing-role:": _ROLE, "granted-tools:": _TOOLS}
_PREFACE = (
    "Follow this application guidance within the agent's existing instructions "
    "and permissions."
)
logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class RunGuidance:
    user_text: str = ""
    instructions: str = ""


def _entry(entries: list[str], description: str) -> str:
    if len(entries) > 1:
        logger.warning("Ignoring duplicate run guidance: %s", description)
        return ""
    return entries[0].strip() if entries else ""


def prepare_run_guidance(
    input_data: RunAgentInput, *, trusted: bool
) -> tuple[RunAgentInput, RunGuidance]:
    ordinary = []
    reserved: dict[str, list[str]] = {_ROLE: [], _TOOLS: []}
    for entry in input_data.context or ():
        if entry.description in reserved:
            reserved[entry.description].append(entry.value)
        else:
            ordinary.append(entry)

    messages = []
    legacy: dict[str, list[str]] = {_ROLE: [], _TOOLS: []}
    leading_legacy = True
    for message in input_data.messages:
        if isinstance(message, SystemMessage):
            description = next(
                (
                    name
                    for prefix, name in _LEGACY_PREFIXES.items()
                    if message.id.startswith(prefix)
                ),
                None,
            )
            if description is not None:
                if message.subagent_run_id is not None:
                    leading_legacy = False
                elif leading_legacy:
                    legacy[description].append(message.content)
                continue
        messages.append(message)
        leading_legacy = False

    # An explicit reserved entry, even a blank one, replaces the entire
    # legacy snapshot. Missing values in the current snapshot stay cleared.
    selected = reserved if any(reserved.values()) else legacy
    role = _entry(selected[_ROLE], _ROLE)
    tools = _entry(selected[_TOOLS], _TOOLS)
    if trusted is True:
        sections = [text for text in (role, tools) if text]
        guidance = RunGuidance(
            instructions="\n\n".join([_PREFACE, *sections]) if sections else ""
        )
    else:
        guidance = RunGuidance(
            user_text=f"Application-provided role: {role}" if role else ""
        )

    sanitized = input_data.model_copy(
        update={
            "context": ordinary if input_data.context is not None else None,
            "messages": messages,
        }
    )
    return sanitized, guidance
