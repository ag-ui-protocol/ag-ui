"""Local Agent Server fixtures for the TypeScript adapter. No model keys required."""

from langchain_core.language_models.fake_chat_models import FakeListChatModel
from langchain_core.messages import AIMessage
from langgraph.graph import END, START, MessagesState, StateGraph


class PublicState(MessagesState):
    count: int


class State(PublicState):
    internal: str


async def increment(state: State):
    return {"count": state["count"] + 1, "internal": "checkpoint only"}


async def reply(state: PublicState, text: str):
    model = FakeListChatModel(responses=[text])
    chunks = [part async for part in model.astream(state["messages"])]
    message = AIMessage(content="".join(c.content for c in chunks), id=chunks[0].id)
    return {"messages": [message]}


async def finish(state: State):
    return await reply(state, f'count={state["count"]}')


async def respond(state: PublicState):
    return await reply(state, "Hi")


child = StateGraph(PublicState)
child.add_node("respond", respond)
child.add_edge(START, "respond")
child.add_edge("respond", END)


def build_graph(*, nested: bool):
    graph = StateGraph(State, output_schema=PublicState)
    graph.add_node("increment", increment)
    graph.add_node("finish", finish)
    graph.add_edge(START, "increment")
    if nested:
        graph.add_node("child", child.compile())
        graph.add_edge("increment", "child")
        graph.add_edge("child", "finish")
    else:
        graph.add_edge("increment", "finish")
    graph.add_edge("finish", END)
    return graph.compile()


shared = build_graph(nested=False)
nested = build_graph(nested=True)
