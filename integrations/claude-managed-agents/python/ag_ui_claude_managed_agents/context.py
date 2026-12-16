"""Per-session runtime context, delivered atomically with the turn that consumes it."""

import json
from dataclasses import dataclass
from typing import Any

from ag_ui.core.types import RunAgentInput

from .types import SessionRecord
from ._util import get

HEADER = "AG-UI runtime context snapshot. Replace all earlier AG-UI runtime context snapshots with this complete list; an empty list clears them.\n"

_GUIDANCE_DESCRIPTIONS = {"OpenBot standing role", "OpenBot granted tools guidance"}

# https://platform.claude.com/docs/en/managed-agents/events-and-streaming#supported-models
_SYSTEM_MESSAGE_MODELS = {
    "claude-fable-5-2",
    "claude-mythos-5-2",
    "claude-fable-5-1",
    "claude-mythos-5-1",
    "claude-fable-5",
    "claude-mythos-5",
    "claude-opus-5-5",
    "claude-opus-5",
    "claude-opus-4-8",
    "claude-sonnet-5-5",
    "claude-haiku-5-5",
}


def primary_model_id(agent_config: Any) -> str | None:
    """Read the primary model from an agent definition or a session's agent."""
    model = get(agent_config, "model")
    model_id = model if isinstance(model, str) else get(model, "id")
    return model_id if isinstance(model_id, str) and model_id else None


def supports_system_messages(model_id: str | None) -> bool:
    return model_id in _SYSTEM_MESSAGE_MODELS


def strip_openbot_guidance(run_input: RunAgentInput) -> RunAgentInput:
    """Remove the reserved entries, copying the input only when they are present."""
    context = getattr(run_input, "context", None) or []
    ordinary = [
        entry for entry in context if entry.description not in _GUIDANCE_DESCRIPTIONS
    ]
    if len(context) == len(ordinary):
        return run_input
    return run_input.model_copy(update={"context": ordinary})


class ContextDeliveryError(ValueError):
    """The native API cannot deliver changed context on this kind of turn."""


@dataclass
class ContextDelivery:
    snapshot: str
    with_results: bool

    def acknowledge(self, record: SessionRecord, *, results: bool) -> None:
        if results == self.with_results:
            record.runtime_context = self.snapshot


def attach_context(
    events: list[dict[str, Any]], context: Any, record: SessionRecord
) -> ContextDelivery | None:
    entries = [
        {"description": item.description, "value": item.value}
        for item in (context or [])
    ]
    snapshot = json.dumps(entries, ensure_ascii=False, separators=(",", ":"))
    if (
        not events
        or snapshot == record.runtime_context
        or (snapshot == "[]" and record.runtime_context is None)
    ):
        return None
    if record.session_thread_id:
        raise ContextDeliveryError(
            "Runtime context cannot be injected into a native child thread."
        )
    results = [
        event
        for event in events
        if event["type"] in ("user.custom_tool_result", "user.tool_result")
    ]
    users = [event for event in events if event["type"] == "user.message"]
    has_result_batch = any(
        event["type"] not in ("user.message", "system.message") for event in events
    )
    if not results and (has_result_batch or not users):
        raise ContextDeliveryError(
            "Changed runtime context requires a user message or tool result; an approval alone cannot carry system context."
        )
    companion = (results or users)[-1]
    attach_system(events, companion, HEADER + snapshot)
    return ContextDelivery(snapshot, bool(results))


def attach_system(events, companion, text):
    """One final system message per native batch, immediately after a companion."""
    results, followups = split_outbound(events)
    batch = followups if companion["type"] == "user.message" else results
    existing = [event for event in batch if event["type"] == "system.message"]
    if existing:
        existing[0]["content"].append({"type": "text", "text": text})
        return
    # Confirmation results may follow the sendable result. Put the companion
    # last in its result batch so the final system message is also adjacent.
    if batch[-1] is not companion:
        events.remove(companion)
        events.insert(events.index(batch[-1]) + 1, companion)
    events.insert(
        events.index(companion) + 1,
        {"type": "system.message", "content": [{"type": "text", "text": text}]},
    )


def prefixed_text(content, prefix):
    if not isinstance(content, list):
        return None
    matches = [
        get(block, "text")
        for block in content
        if get(block, "type") == "text"
        and isinstance(get(block, "text"), str)
        and get(block, "text").startswith(prefix)
    ]
    return matches[0] if len(matches) == 1 else None


def split_outbound(
    events: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    results: list[dict[str, Any]] = []
    followups: list[dict[str, Any]] = []
    batch = followups
    for event in events:
        if event["type"] != "system.message":
            batch = followups if event["type"] == "user.message" else results
        batch.append(event)
    return results, followups


def restore_context(content: Any, record: SessionRecord) -> None:
    """Recognize only our full snapshots; native system text may be unrelated."""
    if record.session_thread_id:
        return
    text = prefixed_text(content, HEADER)
    if text is None:
        return
    try:
        entries = json.loads(text[len(HEADER) :])
    except json.JSONDecodeError:
        return  # Malformed native system text was not produced by this adapter.
    if isinstance(entries, list) and all(
        isinstance(entry, dict)
        and isinstance(entry.get("description"), str)
        and isinstance(entry.get("value"), str)
        for entry in entries
    ):
        record.runtime_context = json.dumps(
            [
                {"description": entry["description"], "value": entry["value"]}
                for entry in entries
            ],
            ensure_ascii=False,
            separators=(",", ":"),
        )
