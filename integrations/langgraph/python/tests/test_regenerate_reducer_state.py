"""Editing a message must not append reducer state to itself."""

import asyncio
import operator
from typing import Annotated, Optional

import pytest
from ag_ui.core import RunAgentInput, Tool, UserMessage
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
    # Optional[list] can't be instantiated, so this channel starts empty.
    extra: Annotated[Optional[list], operator.add]
    tools: Annotated[list, operator.add]
    copilotkit: dict
    actions_seen: list


def node(state):
    text = state["messages"][-1].content
    return {
        "messages": [AIMessage(content=f"re {text}")],
        "notes": [text],
        "turns": 1,
        "last": text,
        "extra": [text],
        "actions_seen": [a["name"] for a in state["copilotkit"]["actions"]],
    }


def tool(name):
    return Tool(name=name, description=name, parameters={"type": "object", "properties": {}})


def run_turns(*turns):
    """Run each (contents, state[, tools]) turn on one thread; return the final values."""
    builder = StateGraph(State)
    builder.add_node("node", node)
    builder.add_edge(START, "node")
    builder.add_edge("node", END)
    graph = builder.compile(checkpointer=InMemorySaver())
    agent = LangGraphAgent(name="test", graph=graph)

    async def scenario():
        for run_id, (contents, state, *tools) in enumerate(turns):
            messages = [
                UserMessage(id=f"u{i}", role="user", content=content)
                for i, content in enumerate(contents)
            ]
            run_input = RunAgentInput(
                thread_id="t", run_id=str(run_id), state=state, messages=messages,
                tools=tools[0] if tools else [], context=[], forwarded_props={},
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


def test_reducer_channel_that_starts_empty_keeps_a_list():
    """An Optional[list] channel holds a value at the fork, never an Overwrite."""
    values = run_turns(
        (["one"], {}),
        (["one", "two"], {}),
        (["one", "two edited"], {}),
        (["one", "two edited", "three"], {}),
    )

    assert values["extra"] == ["one", "two edited", "three"]


def test_editing_the_first_message_with_an_empty_reducer_channel():
    """The fork base predates the channel's first write, so it is not wrapped."""
    values = run_turns(
        (["one"], {}),
        (["one edited"], {}),
        (["one edited", "two"], {}),
    )

    assert values["extra"] == ["one edited", "two"]


def test_editing_a_message_keeps_checkpoint_tools_in_the_actions():
    """A tool only the checkpoint holds still reaches copilotkit.actions."""
    values = run_turns(
        (["one"], {}, [tool("search")]),
        (["one", "two"], {}),
        (["one", "two edited"], {}),
    )

    assert values["actions_seen"] == ["search"]
    assert [t["name"] for t in values["tools"]] == ["search"]


def test_editing_a_message_keeps_empty_channel_state_sent_with_it():
    """State sent with the edited message is absent from the fork base.

    The channel starts empty there, so it must get the plain value, not an
    Overwrite it would store as is.
    """
    values = run_turns(
        (["one"], {"extra": ["seed"]}),
        (["one edited"], {}),
        (["one edited", "two"], {}),
    )

    assert values["extra"] == ["seed", "one edited", "two"]


def test_editing_a_message_keeps_tools_sent_with_the_edit():
    """A tool sent with the edit reaches the tools channel once."""
    values = run_turns(
        (["one"], {}),
        (["one", "two"], {}),
        (["one", "two edited"], {}, [tool("search")]),
    )

    assert values["actions_seen"] == ["search"]
    assert [t["name"] for t in values["tools"]] == ["search"]
