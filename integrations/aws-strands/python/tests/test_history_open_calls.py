"""Calls in the replayed history that no result answers.

Strands runs the tool calls of the last message in a conversation without
calling the model first. The history is rebuilt from the client's messages, so
a call that is still open there is left out: a tool runs when the model asks for
it in this run.
"""

from __future__ import annotations

import json

import pytest
import strands
from ag_ui.core import (
    AssistantMessage,
    EventType,
    FunctionCall,
    ToolCall,
    ToolMessage,
    UserMessage,
)

from ag_ui_strands import StrandsAgent
from tests.scripted_model import ScriptedModel, collect, has_tool_result, run_input


def _call(call_id: str, item: str) -> ToolCall:
    return ToolCall(
        id=call_id,
        function=FunctionCall(name="add_item", arguments=json.dumps({"item": item})),
    )


def _agent(script):
    added: list[str] = []

    @strands.tool
    def add_item(item: str) -> str:
        """Add an item to the list."""
        added.append(item)
        return f"added {item}"

    model = ScriptedModel(script)
    core = strands.Agent(model=model, tools=[add_item], callback_handler=None)
    return StrandsAgent(core, name="list"), model, added


def _call_ids(messages: list, kind: str) -> list[str]:
    return [
        block[kind]["toolUseId"]
        for message in messages
        for block in message["content"]
        if kind in block
    ]


QUESTION = UserMessage(id="u1", content="what is on the list?")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "tail",
    [
        pytest.param([AssistantMessage(id="a1", tool_calls=[_call("c1", "tea")])], id="last"),
        pytest.param(
            [
                AssistantMessage(id="a1", tool_calls=[_call("c1", "tea")]),
                UserMessage(id="u2", content="never mind"),
            ],
            id="before-a-user-message",
        ),
        pytest.param(
            [
                AssistantMessage(id="a1", content="one moment", tool_calls=[_call("c1", "tea")]),
                UserMessage(id="u2", content="never mind"),
            ],
            id="with-text-before-a-user-message",
        ),
        pytest.param([AssistantMessage(id="a1", tool_calls=[_call("", "tea")])], id="without-id"),
        pytest.param(
            [
                AssistantMessage(id="a1", tool_calls=[_call("c1", "tea")]),
                ToolMessage(id="t1", tool_call_id="c1", content="added tea"),
                AssistantMessage(id="a2", tool_calls=[_call("c1", "milk")]),
            ],
            id="reusing-an-answered-id",
        ),
    ],
)
async def test_an_open_call_in_the_history_does_not_run(tail):
    adapter, model, added = _agent(lambda *_: "nothing yet")

    events = await collect(adapter, run_input(messages=[QUESTION, *tail]))

    assert added == []
    assert events[-1].type == EventType.RUN_FINISHED
    assert model.calls == 1
    sent = model.seen_messages[0]
    assert _call_ids(sent, "toolUse") == _call_ids(sent, "toolResult")
    users = [m.content for m in [QUESTION, *tail] if m.role == "user"]
    assert [
        block["text"]
        for message in sent
        if message["role"] == "user"
        for block in message["content"]
        if "text" in block
    ] == users


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "history",
    [
        pytest.param(
            [
                QUESTION,
                AssistantMessage(id="a1", content="one moment", tool_calls=[_call("c1", "tea")]),
            ],
            id="with-text",
        ),
        pytest.param(
            [
                QUESTION,
                AssistantMessage(id="a1", content="the list is empty"),
                AssistantMessage(id="a2", tool_calls=[_call("c1", "tea")]),
            ],
            id="after-assistant-text",
        ),
        pytest.param([AssistantMessage(id="a1", tool_calls=[_call("c1", "tea")])], id="alone"),
    ],
)
async def test_the_run_ends_when_no_user_turn_is_left_to_answer(history):
    """Some models refuse a request whose last message is the assistant's."""
    adapter, model, added = _agent(lambda *_: "nothing yet")

    events = await collect(adapter, run_input(messages=history))

    assert model.calls == 0
    assert added == []
    assert events[-1].type == EventType.RUN_FINISHED
    assert EventType.RUN_ERROR not in [event.type for event in events]


@pytest.mark.asyncio
async def test_a_partly_answered_batch_keeps_the_answered_call():
    adapter, model, added = _agent(lambda *_: "tea is there")
    history = [
        QUESTION,
        AssistantMessage(id="a1", tool_calls=[_call("c1", "tea"), _call("c2", "milk")]),
        ToolMessage(id="t1", tool_call_id="c1", content="added tea"),
    ]

    await collect(adapter, run_input(messages=history))

    assert added == []
    sent = model.seen_messages[0]
    assert _call_ids(sent, "toolUse") == _call_ids(sent, "toolResult") == ["c1"]


@pytest.mark.asyncio
async def test_a_call_the_model_makes_in_this_run_still_runs():
    adapter, _model, added = _agent(
        lambda _model, messages: "done" if has_tool_result(messages) else ("add_item", {"item": "milk"})
    )
    history = [QUESTION, AssistantMessage(id="a1", tool_calls=[_call("c1", "tea")])]

    events = await collect(adapter, run_input(messages=history))

    assert added == ["milk"]
    assert events[-1].type == EventType.RUN_FINISHED
