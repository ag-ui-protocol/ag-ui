"""A resume must run with the tools and context of the request that resumes.

A start run streams the merged state, so the graph reads the request's tools and
context from ``state["ag-ui"]``. A resume streamed ``Command(resume=...)`` alone,
so everything after the interrupt kept the tools and context of the run that
paused: a frontend that moved on while it waited (another page, other tools) was
not seen.

These tests run a real, minimal, fully offline graph (one node that interrupts,
``MemorySaver``) through the adapter.
"""
import unittest
from typing import Annotated, List, Optional
from unittest.mock import patch

from langchain_core.messages import AnyMessage
from langgraph.checkpoint.memory import MemorySaver
from langgraph.graph import START, MessagesState, StateGraph
from langgraph.graph.message import add_messages
from langgraph.types import Command, interrupt
from typing_extensions import TypedDict

from ag_ui.core import Context, EventType, ResumeEntry, RunAgentInput, Tool, UserMessage
from ag_ui_langgraph import LangGraphAgent

AguiState = TypedDict(
    "AguiState",
    {
        "messages": Annotated[List[AnyMessage], add_messages],
        "ag-ui": dict,
        "seen": dict,
    },
    total=False,
)


def _value(item):
    return item["value"] if isinstance(item, dict) else item.value


def _name(item):
    return item["name"] if isinstance(item, dict) else item.name


def ask(state: AguiState):
    answer = interrupt({"question": "go on?"})
    ag_ui = state.get("ag-ui") or {}
    return {"seen": {
        "answer": answer,
        "context": [_value(c) for c in ag_ui.get("context") or []],
        "tools": [_name(t) for t in ag_ui.get("tools") or []],
    }}


def _agent(state_schema=AguiState, node=ask, agent_class=LangGraphAgent) -> LangGraphAgent:
    graph = StateGraph(state_schema)
    graph.add_node("ask", node)
    graph.add_edge(START, "ask")
    return agent_class(name="resume-request-state",
                       graph=graph.compile(checkpointer=MemorySaver()),
                       emit_interrupt_outcome=True)


def _input(run_id: str, page: str, resume: Optional[List[ResumeEntry]] = None) -> RunAgentInput:
    return RunAgentInput(
        thread_id="thread-1", run_id=run_id, state={},
        messages=[UserMessage(id="user-1", role="user", content="Open the next page.")],
        tools=[Tool(name=f"open{page}", description=f"Open {page}.",
                    parameters={"type": "object", "properties": {}})],
        context=[Context(description="Current page", value=page)],
        forwarded_props={}, resume=resume,
    )


async def _run(agent: LangGraphAgent, run_input: RunAgentInput) -> list:
    return [e async for e in agent.run(run_input) if not isinstance(e, str)]


async def _pause_then_resume(agent: LangGraphAgent):
    first = await _run(agent, _input("run-1", "Claims"))
    finished = next(e for e in first if e.type == EventType.RUN_FINISHED)
    interrupt_id = finished.outcome.interrupts[0].id
    await _run(agent, _input("run-2", "Payments", resume=[
        ResumeEntry(interrupt_id=interrupt_id, status="resolved", payload="yes"),
    ]))
    return await agent.graph.aget_state({"configurable": {"thread_id": "thread-1"}})


class TestResumeRequestState(unittest.IsolatedAsyncioTestCase):

    async def test_the_resumed_node_reads_the_resuming_request(self):
        state = await _pause_then_resume(_agent())

        self.assertEqual(state.values["seen"], {
            "answer": "yes", "context": ["Payments"], "tools": ["openPayments"],
        })
        self.assertEqual(state.tasks, ())

    async def test_the_resume_writes_no_messages(self):
        state = await _pause_then_resume(_agent())

        # The request's messages are already in the thread; a resume adds none.
        self.assertEqual([m.id for m in state.values["messages"]], ["user-1"])

    async def test_a_graph_without_the_channels_resumes_without_warnings(self):
        def ask_plain(state: MessagesState):
            return {"messages": [("ai", f"answer: {interrupt('go on?')}")]}

        agent = _agent(MessagesState, ask_plain)
        # Neither LangGraph nor the adapter: a resolved schema without the keys is not a fault.
        with self.assertNoLogs("langgraph", level="WARNING"), \
                self.assertNoLogs("ag_ui_langgraph", level="WARNING"):
            state = await _pause_then_resume(agent)

        self.assertEqual(state.values["messages"][-1].content, "answer: yes")

    async def test_an_unresolved_input_schema_names_the_keys_the_resume_drops(self):
        agent = _agent()
        with patch.object(agent.graph, "get_input_jsonschema",
                          side_effect=AttributeError("no schema")), \
                self.assertLogs("ag_ui_langgraph.agent", level="WARNING") as logs:
            await _pause_then_resume(agent)

        resume_warnings = [r.getMessage() for r in logs.records
                           if r.getMessage().startswith("resume did not write")]
        self.assertEqual(len(resume_warnings), 1)
        self.assertIn("request's ag-ui, copilotkit:", resume_warnings[0])
        self.assertIn("run_id='run-2'", resume_warnings[0])

    async def test_an_update_a_subclass_sets_is_kept(self):
        class OwnUpdate(LangGraphAgent):
            def _build_command_from_agui_resume(self, entries, *, open_interrupts=None):
                return Command(resume=entries[0].payload, update={"seen": {"from": "subclass"}})

        def ask_seen(state: AguiState):
            interrupt("go on?")
            return {}

        state = await _pause_then_resume(_agent(node=ask_seen, agent_class=OwnUpdate))

        self.assertEqual(state.values["seen"], {"from": "subclass"})
        self.assertEqual([_value(c) for c in state.values["ag-ui"]["context"]], ["Claims"])
