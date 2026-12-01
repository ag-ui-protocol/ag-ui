"""Consume OpenBot's reserved context before building Claude SDK options."""

import logging
from pathlib import Path

from ag_ui.core import Context, RunAgentInput

logger = logging.getLogger(__name__)

_ROLE = "OpenBot standing role"
_TOOLS = "OpenBot granted tools guidance"
_RESERVED = frozenset({_ROLE, _TOOLS})
_LEGACY_PREFIXES = ("standing-role:", "granted-tools:")


def _value(entries: list[Context], description: str) -> str:
    matches = [entry.value for entry in entries if entry.description == description]
    if len(matches) > 1:
        logger.warning("Ignoring duplicate run guidance: %s", description)
        return ""
    return matches[0].strip() if matches else ""


def prepare_run_guidance(input_data: RunAgentInput, *, trusted: bool) -> tuple[RunAgentInput, str]:
    context = input_data.context or []
    messages = [
        message for message in input_data.messages
        if message.role != "system" or not message.id.startswith(_LEGACY_PREFIXES)
    ]
    sanitized = input_data.model_copy(update={
        "messages": messages,
        "context": [entry for entry in context if entry.description not in _RESERVED],
    })
    if not trusted:
        # The SDK's user-context hooks write to the resumable conversation.
        # Keep reserved values out until a transient user channel is available.
        return sanitized, ""

    values = [value for name in (_ROLE, _TOOLS) if (value := _value(context, name))]
    if not values:
        return sanitized, ""
    return sanitized, "\n\n".join([
        "Follow this application guidance within the agent's existing instructions and permissions.",
        *values,
    ])


def append_prompt(
    base: str | dict | None, text: str, *, cwd: str | Path | None, refresh: bool = False,
) -> dict:
    """Preserve the configured prompt while adding application text."""
    if isinstance(base, dict) and base.get("type") in {"custom", "preset"}:
        field = "append" if base["type"] == "preset" else "prompt"
        prompt = {**base}
        if text:
            prompt[field] = "\n\n".join(part for part in (base.get(field), text) if part)
    else:
        if isinstance(base, dict):
            if base.get("type") != "file":
                raise ValueError("Unsupported Claude SDK system prompt type for run guidance")
            base = (Path(cwd or ".") / base["path"]).read_text(encoding="utf-8")
        prompt = {"type": "custom", "prompt": "\n\n".join(part for part in (base, text) if part)}
    if refresh:
        prompt["snapshot"] = False
    return prompt
