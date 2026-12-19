"""Editing a message must not append reducer state to itself."""

import asyncio
import operator
from typing import Annotated

import pytest
from ag_ui.core import RunAgentInput, UserMessage
from langchain_core.messages import AIMessage
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, MessagesState, StateGraph

from ag_ui_langgraph import LangGraphAgent
from ag_ui_langgraph.agent import Overwrite

pytestmark = pytest.mark.skipif(Overwrite is None, reason="needs langgraph>=1.0.2")


class State(MessagesState):
    notes: Annotated[list, operator.add]
    turns: Annotated[int, operator.add]
    last: str


def node(state):
    text = state["messages"][-1].content
    return {
        "messages": [AIMessage(content=f"re {text}")],
        "notes": [text],
        "turns": 1,
        "last": text,
    }


def run_turns(*turns):
    """Run each (contents, state) turn on one thread; return the final values."""
    builder = StateGraph(State)
    builder.add_node("node", node)
    builder.add_edge(START, "node")
    builder.add_edge("node", END)
    graph = builder.compile(checkpointer=InMemorySaver())
    agent = LangGraphAgent(name="test", graph=graph)

    async def scenario():
        for run_id, (contents, state) in enumerate(turns):
            messages = [
                UserMessage(id=f"u{i}", role="user", content=content)
                for i, content in enumerate(contents)
            ]
            run_input = RunAgentInput(
                thread_id="t", run_id=str(run_id), state=state, messages=messages,
                tools=[], context=[], forwarded_props={},
            )
            async for _ in agent.clone().run(run_input):
                pass
        return (await graph.aget_state({"configurable": {"thread_id": "t"}})).values

    return asyncio.run(scenario())


def test_editing_a_message_keeps_reducer_state_correct():
    values = run_turns(
        (["one"], {}),
        (["one", "two"], {}),
        (["one", "two edited"], {}),
    )

    assert [m.content for m in values["messages"]] == [
        "one", "re one", "two edited", "re two edited",
    ]
    assert values["notes"] == ["one", "two edited"]
    assert values["turns"] == 2
    assert values["last"] == "two edited"


def test_editing_a_message_keeps_state_sent_with_it():
    values = run_turns(
        (["one"], {}),
        (["one", "two"], {"notes": ["seed"]}),
        (["one", "two edited"], {}),
    )

    assert values["notes"] == ["one", "seed", "two edited"]


def test_editing_the_first_message_keeps_state_sent_with_it():
    values = run_turns(
        (["one"], {"notes": ["seed"]}),
        (["one edited"], {}),
    )

    assert values["notes"] == ["seed", "one edited"]
