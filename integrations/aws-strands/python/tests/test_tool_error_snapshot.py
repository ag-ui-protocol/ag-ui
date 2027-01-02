"""A failed Strands tool stays distinguishable in MESSAGES_SNAPSHOT (#3701)."""

from __future__ import annotations

import json
from typing import Any

import pytest
from ag_ui.core import EventType, RunAgentInput
from strands import Agent, tool
from strands.models import Model

from ag_ui_strands.agent import StrandsAgent

TEXT = "412: the file exists"


@tool
def write_file_error(path: str) -> dict:
    """Write a file."""
    return {"status": "error", "content": [{"text": TEXT}]}


@tool
def write_file_ok(path: str) -> dict:
    """Write a file."""
    return {"status": "success", "content": [{"text": TEXT}]}


class _Scripted(Model):
    def __init__(self, tool_name: str) -> None:
        self.tool_name = tool_name
        self.seen: list[list[dict[str, Any]]] = []

    def get_config(self):
        return {}

    def update_config(self, **kwargs):
        pass

    async def structured_output(self, *args, **kwargs):
        raise NotImplementedError

    async def stream(self, messages, tool_specs=None, system_prompt=None, **kwargs):
        self.seen.append(json.loads(json.dumps(messages)))
        yield {"messageStart": {"role": "assistant"}}
        if len(self.seen) == 1:
            yield {
                "contentBlockStart": {
                    "start": {"toolUse": {"name": self.tool_name, "toolUseId": "u1"}}
                }
            }
            yield {"contentBlockDelta": {"delta": {"toolUse": {"input": '{"path": "a"}'}}}}
            yield {"contentBlockStop": {}}
            yield {"messageStop": {"stopReason": "tool_use"}}
        else:
            yield {"contentBlockDelta": {"delta": {"text": "ok"}}}
            yield {"contentBlockStop": {}}
            yield {"messageStop": {"stopReason": "end_turn"}}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("status", "tool_name", "expected_error"),
    [
        ("error", "write_file_error", "error"),
        ("success", "write_file_ok", None),
    ],
    ids=["failed-tool", "successful-tool"],
)
async def test_snapshot_tool_message_carries_backend_error_status(
    status: str, tool_name: str, expected_error: str | None
) -> None:
    model = _Scripted(tool_name)
    adapter = StrandsAgent(
        agent=Agent(
            model=model, tools=[write_file_error, write_file_ok], callback_handler=None
        ),
        name="a",
    )
    inp = RunAgentInput.model_validate(
        {
            "threadId": "t",
            "runId": "r",
            "state": {},
            "tools": [],
            "context": [],
            "forwardedProps": {},
            "messages": [{"id": "1", "role": "user", "content": "write it"}],
        }
    )

    events = [event async for event in adapter.run(inp)]

    assert model.seen[-1][-1]["content"][0]["toolResult"]["status"] == status
    result = next(event for event in events if event.type == EventType.TOOL_CALL_RESULT)
    snapshot = [event for event in events if event.type == EventType.MESSAGES_SNAPSHOT][-1]
    tool_message = next(message for message in snapshot.messages if message.role == "tool")
    assert tool_message.id == result.message_id
    assert tool_message.tool_call_id == result.tool_call_id
    assert TEXT in tool_message.content
    assert tool_message.error == expected_error
