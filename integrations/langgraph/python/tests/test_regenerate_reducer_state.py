"""Editing a message must not append reducer state to itself."""

import asyncio
import operator
from typing import Annotated

from ag_ui.core import RunAgentInput, UserMessage
from langchain_core.messages import AIMessage
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, MessagesState, StateGraph

from ag_ui_langgraph import LangGraphAgent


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


def test_editing_a_message_keeps_reducer_state_correct():
    builder = StateGraph(State)
    builder.add_node("node", node)
    builder.add_edge(START, "node")
    builder.add_edge("node", END)
    graph = builder.compile(checkpointer=InMemorySaver())
    agent = LangGraphAgent(name="test", graph=graph)

    async def run(run_id, *contents):
        messages = [
            UserMessage(id=f"u{i}", role="user", content=content)
            for i, content in enumerate(contents)
        ]
        run_input = RunAgentInput(
            thread_id="t", run_id=run_id, state={}, messages=messages,
            tools=[], context=[], forwarded_props={},
        )
        async for _ in agent.clone().run(run_input):
            pass
        return (await graph.aget_state({"configurable": {"thread_id": "t"}})).values

    async def scenario():
        await run("1", "one")
        await run("2", "one", "two")
        return await run("3", "one", "two edited")

    values = asyncio.run(scenario())

    assert [m.content for m in values["messages"]] == [
        "one", "re one", "two edited", "re two edited",
    ]
    assert values["notes"] == ["one", "two edited"]
    assert values["turns"] == 2
    assert values["last"] == "two edited"
