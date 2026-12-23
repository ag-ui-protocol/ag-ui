"""A standalone CrewAI Agent, served on the conversational endpoint.

The request's tools belong to the application: the model may call them, the
application runs them. A standalone Agent runs every tool it holds, so each run
gives a copy of the Agent one :class:`HandedBackTool` per request tool. Calling
one ends the Agent's run without running anything, and the run hands the call
back under the model's own tool call id, with no result. The application's
result arrives in the next run's messages, as any frontend tool's does.
"""

from __future__ import annotations

import logging
import uuid
from dataclasses import dataclass, field
from typing import Any, Sequence

from crewai.tools import BaseTool
from pydantic import Field

from .sdk import AGUI_MESSAGE_ID_KEY

_LOGGER = logging.getLogger(__name__)

# What the Agent is told a handed-back call returned. The run ends on it and its
# reply is replaced with the call, so it is never shown.
_HANDED_BACK = "Handed to the application to run; its result comes with the next message."

# Where CrewAI keeps, on a reply, the tool calls and results that led to it.
_TOOL_MESSAGES = "tool_messages"

# Stamped on the reply's ``conversation_message_added`` event for the translator:
# ``(assistant message id, tool calls)``.
HANDED_BACK_ATTR = "_ag_ui_handed_back_calls"


@dataclass
class AgentRun:
    """One request's run of a standalone Agent."""

    flow: Any = None
    # The name the model calls each request tool by, to the name the request gave it.
    names: dict[str, str] = field(default_factory=dict)
    called: bool = False


class HandedBackTool(BaseTool):
    """One of the request's tools: records that it was called and runs nothing.

    ``result_as_answer`` ends the Agent's run on the call.
    """

    agent_run: Any = Field(exclude=True)

    def _run(self, **arguments: Any) -> str:
        self.agent_run.called = True
        return _HANDED_BACK


def is_handed_back_tool_event(run: AgentRun, event: Any) -> bool:
    """A request tool's own ToolUsage event: it ran nothing, so it shows nothing.

    The call is handed back with the reply instead, under the model's own id.
    """
    name = getattr(event, "tool_name", None)
    return name in run.names or name in run.names.values()


def _never_cache(_arguments: Any = None, _result: Any = None) -> bool:
    # A cached call is answered without running the tool, so the run would never
    # learn it was called.
    return False


def is_standalone_agent(target: Any) -> bool:
    from crewai import Agent

    return isinstance(target, Agent)


def agent_run(agent: Any, tools: Sequence[Any]) -> AgentRun:
    """A run of a copy of ``agent`` that also holds the request's ``tools``."""
    from crewai.utilities.pydantic_schema_utils import create_model_from_schema
    from crewai.utilities.string_utils import sanitize_tool_name

    run = AgentRun()
    own = {sanitize_tool_name(tool.name) for tool in agent.tools or []}
    handed_back = []
    for tool in tools:
        name = sanitize_tool_name(tool.name)
        if name in own or name in run.names:
            _LOGGER.warning(
                "ag-ui-crewai: the request's tool %r is not given to the Agent, "
                "which already holds a tool by that name",
                tool.name,
            )
            continue
        run.names[name] = tool.name
        handed_back.append(
            HandedBackTool(
                name=tool.name,
                description=tool.description or tool.name,
                args_schema=create_model_from_schema(
                    tool.parameters or {"type": "object", "properties": {}},
                    model_name=f"{name}_arguments",
                    enrich_descriptions=True,
                ),
                result_as_answer=True,
                cache_function=_never_cache,
                agent_run=run,
            )
        )
    per_run = agent.model_copy(update={"tools": [*(agent.tools or []), *handed_back]})
    # The copy shares the original's private state, and a conversation Flow the
    # original already built runs the original, without these tools.
    per_run._conversation_flow = None
    run.flow = per_run.as_flow()
    return run


def _handed_back_calls(
    run: AgentRun, reply: Any
) -> tuple[Any, list[dict[str, Any]]] | None:
    """What the model said with the calls the run ended on, and those calls.

    Under the names the request gave the tools. None when the run did not end on
    a request tool, or the reply does not say which call it ended on.
    """
    metadata = getattr(reply, "metadata", None)
    if not run.called or not isinstance(metadata, dict):
        return None
    for message in reversed(metadata.get(_TOOL_MESSAGES) or []):
        calls = message.get("tool_calls") if message.get("role") == "assistant" else None
        if not calls:
            continue
        handed_back = [
            {**call, "function": {**call["function"], "name": run.names[name]}}
            for call in calls
            if (name := (call.get("function") or {}).get("name")) in run.names
        ]
        if handed_back:
            return message.get("content"), handed_back
    return None


def hand_back(
    run: AgentRun,
    event: Any,
    messages: list[Any],
    *,
    message_id: str | None = None,
    words: str | None = None,
) -> bool:
    """Replace the reply a run ended on with the request tool calls it made.

    Runs in the event sink, as the reply is added: before any snapshot reads it.
    ``message_id`` and ``words``: what the model said with those calls, as it
    streamed. CrewAI keeps no words with a tool call, so the streamed ones stand.
    True when the calls were handed back.
    """
    index = getattr(event, "message_index", None)
    if not isinstance(index, int) or not 0 <= index < len(messages):
        return False
    reply = messages[index]
    found = _handed_back_calls(run, reply)
    if found is None:
        if run.called:
            _LOGGER.warning(
                "ag-ui-crewai: a standalone Agent's run ended on a request tool, "
                "but its reply does not say which call; the call is not handed back"
            )
        return False
    content, calls = found
    message_id = message_id or uuid.uuid4().hex
    metadata = {key: value for key, value in reply.metadata.items() if key != _TOOL_MESSAGES}
    messages[index] = reply.model_copy(
        update={
            "content": content or words,
            "tool_calls": calls,
            "metadata": {**metadata, AGUI_MESSAGE_ID_KEY: message_id},
        }
    )
    object.__setattr__(event, HANDED_BACK_ATTR, (message_id, calls))
    return True
