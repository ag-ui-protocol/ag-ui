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
    SystemMessage,
    ToolCall,
    ToolMessage,
    UserMessage,
)

from ag_ui_strands import StrandsAgent
from ag_ui_strands.agent import _build_strands_history
from tests.media_helpers import rejecting_bedrock_model
from tests.provider_binding import PROVIDER_FORMATTERS, assert_binds_cleanly, bound_roles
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


def _assert_finished(events: list) -> None:
    assert events[-1].type == EventType.RUN_FINISHED
    assert EventType.RUN_ERROR not in [event.type for event in events]


def _answer_through_bedrock(_model, messages: list) -> str:
    """Refuse what current Claude models on Bedrock refuse, on the real request."""
    bedrock = next(p for p in PROVIDER_FORMATTERS if p.name == "bedrock")
    if bound_roles(bedrock, messages)[-1:] != ["user"]:
        raise ValueError("the conversation must end with a user message")
    return "nothing yet"


CALL = AssistantMessage(id="a1", tool_calls=[_call("c1", "tea")])
TEXT = AssistantMessage(id="a2", content="one moment")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "tail",
    [
        pytest.param([CALL, TEXT], id="call-then-text"),
        pytest.param(
            [
                AssistantMessage(id="a1", tool_calls=[_call("c1", "tea"), _call("c2", "milk")]),
                ToolMessage(id="t1", tool_call_id="c1", content="added tea"),
                TEXT,
            ],
            id="partly-answered-then-text",
        ),
    ],
)
async def test_the_model_is_never_sent_a_history_ending_on_the_assistant(tail):
    adapter, model, added = _agent(_answer_through_bedrock)

    events = await collect(adapter, run_input(messages=[QUESTION, *tail]))

    assert events[-1].type == EventType.RUN_FINISHED
    assert model.calls == 0
    assert added == []


CANCEL = UserMessage(id="u2", content="cancel the milk")
TEA = ToolMessage(id="t1", tool_call_id="c1", content="added tea")
MILK = ToolMessage(id="t2", tool_call_id="c2", content="added milk")


@pytest.mark.asyncio
@pytest.mark.parametrize("text", [None, "on it"], ids=["calls-only", "calls-with-text"])
@pytest.mark.parametrize(
    ("tail", "answered"),
    [
        pytest.param([CANCEL, TEA], ["c1"], id="message-then-result"),
        pytest.param([TEA, CANCEL, MILK], ["c1", "c2"], id="between-tea-and-milk"),
        pytest.param([MILK, CANCEL, TEA], ["c1", "c2"], id="between-milk-and-tea"),
    ],
)
async def test_a_user_message_among_the_results_is_kept_once(text, tail, answered):
    adapter, model, added = _agent(_answer_through_bedrock)
    calls = AssistantMessage(
        id="a1", content=text, tool_calls=[_call("c1", "tea"), _call("c2", "milk")]
    )

    events = await collect(adapter, run_input(messages=[QUESTION, calls, *tail]))

    _assert_finished(events)
    assert added == []
    _question, called, results, cancel = model.seen_messages[0]
    assert _call_ids([called], "toolUse") == answered
    assert _call_ids([results], "toolResult") == answered
    assert cancel["role"] == "user"
    assert cancel["content"] == [{"text": "cancel the milk"}]


@pytest.mark.asyncio
@pytest.mark.parametrize("text", [None, "on it"], ids=["calls-only", "calls-with-text"])
async def test_a_call_made_after_the_user_message_keeps_its_own_result(text):
    adapter, model, added = _agent(_answer_through_bedrock)
    history = [
        QUESTION,
        AssistantMessage(id="a1", content=text, tool_calls=[_call("c1", "tea")]),
        UserMessage(id="u2", content="milk too"),
        AssistantMessage(id="a2", content=text, tool_calls=[_call("c2", "milk")]),
        TEA,
        MILK,
    ]

    events = await collect(adapter, run_input(messages=history))

    _assert_finished(events)
    assert added == []
    _question, tea, tea_result, message, milk, milk_result = model.seen_messages[0]
    assert _call_ids([tea], "toolUse") == _call_ids([tea_result], "toolResult") == ["c1"]
    assert message["content"] == [{"text": "milk too"}]
    assert _call_ids([milk], "toolUse") == _call_ids([milk_result], "toolResult") == ["c2"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("again", "milk_results"),
    [
        pytest.param([], ["added milk"], id="repeated-result"),
        pytest.param(
            [AssistantMessage(id="a3", tool_calls=[_call("c2", "milk")])],
            ["added milk", "milk again"],
            id="reused-id",
        ),
    ],
)
async def test_each_call_after_the_user_message_has_one_result(again, milk_results):
    adapter, model, added = _agent(_answer_through_bedrock)
    history = [
        QUESTION,
        AssistantMessage(id="a1", tool_calls=[_call("c1", "tea")]),
        UserMessage(id="u2", content="milk too"),
        AssistantMessage(id="a2", tool_calls=[_call("c2", "milk")]),
        MILK,
        UserMessage(id="u3", content="thanks"),
        *again,
        ToolMessage(id="t3", tool_call_id="c2", content="milk again"),
        TEA,
    ]

    events = await collect(adapter, run_input(messages=history))

    _assert_finished(events)
    assert added == []
    sent = model.seen_messages[0]
    for index, message in enumerate(sent):
        if results := _call_ids([message], "toolResult"):
            assert _call_ids([sent[index - 1]], "toolUse") == results
    assert [
        block["toolResult"]["content"][0]["text"]
        for message in sent
        for block in message["content"]
        if "toolResult" in block and block["toolResult"]["toolUseId"] == "c2"
    ] == milk_results


@pytest.mark.asyncio
async def test_a_reused_id_keeps_its_call_while_the_batch_is_pending():
    adapter, model, added = _agent(_answer_through_bedrock)
    history = [
        QUESTION,
        AssistantMessage(id="a1", tool_calls=[_call("a", "tea")]),
        UserMessage(id="u2", content="more"),
        AssistantMessage(id="a2", tool_calls=[_call("b", "milk"), _call("c", "sugar")]),
        ToolMessage(id="t1", tool_call_id="b", content="added milk"),
        ToolMessage(id="t2", tool_call_id="a", content="added tea"),
        UserMessage(id="u3", content="bread too"),
        AssistantMessage(id="a3", tool_calls=[_call("b", "bread")]),
        ToolMessage(id="t3", tool_call_id="b", content="added bread"),
        ToolMessage(id="t4", tool_call_id="c", content="added sugar"),
    ]

    events = await collect(adapter, run_input(messages=history))

    _assert_finished(events)
    assert added == []
    sent = model.seen_messages[0]
    turns = [
        (
            [block["toolUse"]["input"]["item"] for block in message["content"]],
            [block["toolResult"]["content"][0]["text"] for block in sent[index + 1]["content"]],
        )
        for index, message in enumerate(sent)
        if message["role"] == "assistant"
    ]
    assert turns == [
        (["tea"], ["added tea"]),
        (["milk", "sugar"], ["added milk", "added sugar"]),
        (["bread"], ["added bread"]),
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("tail", "item"),
    [
        pytest.param(
            [CALL, AssistantMessage(id="a3", tool_calls=[_call("c1", "bread")]), TEA],
            "bread",
            id="call-repeated",
        ),
        pytest.param(
            [
                AssistantMessage(id="a1", tool_calls=[_call("c1", "tea"), _call("c1", "bread")]),
                TEA,
            ],
            "bread",
            id="call-repeated-in-one-message",
        ),
        pytest.param([CALL, TEA, CANCEL, TEA], "tea", id="result-repeated"),
    ],
)
async def test_a_repeated_id_leaves_one_call_with_one_result(tail, item):
    adapter, model, added = _agent(_answer_through_bedrock)

    events = await collect(adapter, run_input(messages=[QUESTION, *tail]))

    _assert_finished(events)
    assert added == []
    sent = model.seen_messages[0]
    assert _call_ids(sent, "toolUse") == _call_ids(sent, "toolResult") == ["c1"]
    assert sent[1]["content"][0]["toolUse"]["input"] == {"item": item}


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


@pytest.mark.asyncio
async def test_extra_fields_on_non_tool_messages_do_not_answer_calls():
    adapter, model, added = _agent(_answer_through_bedrock)
    note = SystemMessage.model_validate(
        {"id": "s1", "role": "system", "content": "note", "tool_call_id": "c1"}
    )
    events = await collect(adapter, run_input(messages=[QUESTION, CALL, note]))

    _assert_finished(events)
    assert added == []
    assert _call_ids(model.seen_messages[0], "toolUse") == []


@pytest.mark.asyncio
async def test_only_assistant_messages_can_add_calls_to_the_replay():
    adapter, model, added = _agent(_answer_through_bedrock)
    user = UserMessage.model_validate(
        {"id": "u2", "role": "user", "content": "stop", "tool_calls": [{"id": "c1"}]}
    )
    events = await collect(adapter, run_input(messages=[QUESTION, CALL, user, TEA]))

    _assert_finished(events)
    assert added == []
    assert _call_ids(model.seen_messages[0], "toolResult") == ["c1"]
    assert model.seen_messages[0][-1]["content"] == [{"text": "stop"}]


@pytest.mark.asyncio
async def test_bedrock_can_retry_a_result_followed_by_a_user_message():
    """Let Strands handle Bedrock's turn validation without changing replay for OpenAI."""
    from botocore.exceptions import ClientError

    model = rejecting_bedrock_model()
    accept = model.client.converse_stream
    attempts = []

    def strict_converse_stream(**request):
        roles = [message["role"] for message in request["messages"]]
        attempts.append(roles)
        if roles[-2:] == ["user", "user"]:
            raise ClientError(
                {
                    "Error": {
                        "Code": "ValidationException",
                        "Message": (
                            "Conversation blocks and tool result blocks "
                            "cannot be provided in the same turn."
                        ),
                    }
                },
                "ConverseStream",
            )
        return accept(**request)

    model.client.converse_stream = strict_converse_stream
    core = strands.Agent(model=model, callback_handler=None)
    adapter = StrandsAgent(core, name="list")
    events = await collect(adapter, run_input(messages=[QUESTION, CALL, CANCEL, TEA]))

    _assert_finished(events)
    [request] = model.requests
    sent = request["messages"]
    assert attempts == [
        ["user", "assistant", "user", "user"],
        ["user", "assistant", "user", "assistant", "user"],
    ]
    assert _call_ids(sent, "toolUse") == _call_ids(sent, "toolResult") == ["c1"]
    assert sent[-1]["content"] == [{"text": "cancel the milk"}]


@pytest.mark.asyncio
async def test_openai_gets_the_result_before_the_user_message():
    adapter, model, added = _agent(lambda *_: "done")
    events = await collect(adapter, run_input(messages=[QUESTION, CALL, CANCEL, TEA]))

    _assert_finished(events)
    assert added == []
    openai = next(p for p in PROVIDER_FORMATTERS if p.name == "openai")
    roles = assert_binds_cleanly(openai, model.seen_messages[0])
    assert roles == ["user", "assistant", "tool", "user"]


def test_overlapping_turns_keep_their_results_when_answers_arrive_in_reverse():
    history = []
    results = []
    for i in range(1000):
        history.append(UserMessage(id=f"u{i}", content=f"add {i}"))
        history.append(AssistantMessage(id=f"a{i}", tool_calls=[_call(f"c{i}", str(i))]))
        results.append(ToolMessage(id=f"t{i}", tool_call_id=f"c{i}", content=f"added {i}"))

    replay = _build_strands_history([*history, *reversed(results)])

    assert len(replay) == 3 * len(results)
    for i in range(len(results)):
        user, call, result = replay[3 * i : 3 * i + 3]
        assert user["content"] == [{"text": f"add {i}"}]
        assert _call_ids([call], "toolUse") == _call_ids([result], "toolResult") == [f"c{i}"]
