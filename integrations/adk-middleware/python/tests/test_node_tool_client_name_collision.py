"""A backend NodeTool may share its name with another agent's frontend tool (#2674).

The root owns ``NodeTool(workflow, name="classify")`` and a sub-agent exposes a
frontend tool through ``AGUIToolset``. No agent has two tools with one name, so
ADK resolves each call without ambiguity and the middleware has to as well.

Uses a real ADK Runner and a scripted model. Skips where NodeTool is missing.
"""

from __future__ import annotations

from typing import AsyncGenerator, List

import pytest
from google.adk.agents import LlmAgent
from google.adk.apps import App, ResumabilityConfig
from google.adk.models.base_llm import BaseLlm
from google.adk.models.llm_response import LlmResponse
from google.genai import types

from ag_ui.core import BaseEvent, EventType, RunAgentInput, Tool, UserMessage
from ag_ui_adk import ADKAgent, AGUIToolset
from ag_ui_adk.session_manager import SessionManager

pytest.importorskip("google.adk.workflow")
node_tool_module = pytest.importorskip("google.adk.tools._node_tool")

from google.adk.workflow import Workflow  # noqa: E402

APP_NAME = "node_tool_collision"
BACKEND_TOOL = "classify"


class ScriptedLlm(BaseLlm):
    """Replays one response per model turn."""

    turns: List[types.Part]
    position: int = 0

    async def generate_content_async(
        self, llm_request, stream: bool = False
    ) -> AsyncGenerator[LlmResponse, None]:
        part = self.turns[self.position]
        self.position += 1
        yield LlmResponse(content=types.Content(role="model", parts=[part]))


def _call(name: str, **args) -> types.Part:
    return types.Part(function_call=types.FunctionCall(name=name, args=args))


@pytest.fixture(autouse=True)
def reset_session_manager():
    SessionManager.reset_instance()
    yield
    SessionManager.reset_instance()


async def _run(
    *, frontend_tool: str, root_turns: List[types.Part], child_turns: List[types.Part]
) -> tuple[List[BaseEvent], List[str], List[str]]:
    executed: List[str] = []

    def label(node_input: str) -> str:
        executed.append(node_input)
        return "refund"

    workflow = Workflow(
        name="classifier", input_schema=str, edges=[("START", label)]
    )
    child = LlmAgent(
        name="child",
        model=ScriptedLlm(model="scripted-child", turns=child_turns),
        tools=[AGUIToolset()],
    )
    root = LlmAgent(
        name="root",
        model=ScriptedLlm(model="scripted-root", turns=root_turns),
        tools=[node_tool_module.NodeTool(workflow, name=BACKEND_TOOL)],
        sub_agents=[child],
    )
    agent = ADKAgent.from_app(
        App(
            name=APP_NAME,
            root_agent=root,
            resumability_config=ResumabilityConfig(is_resumable=True),
        ),
        user_id="user",
        use_in_memory_services=True,
    )
    run_input = RunAgentInput(
        thread_id="thread",
        run_id="run",
        messages=[UserMessage(id="u1", role="user", content="Classify this")],
        tools=[
            Tool(
                name=frontend_tool,
                description="Ask the user.",
                parameters={"type": "object", "properties": {"text": {"type": "string"}}},
            )
        ],
        context=[],
        state={},
        forwarded_props={},
    )
    events = [event async for event in agent.run(run_input)]
    assert not [e for e in events if e.type == EventType.RUN_ERROR]
    pending = await agent._get_pending_tool_call_ids(
        "thread", "user", app_name=APP_NAME
    )
    return events, executed, pending or []


def _lifecycle(events: List[BaseEvent], name: str) -> List[tuple[EventType, str]]:
    ids = {
        e.tool_call_id
        for e in events
        if e.type == EventType.TOOL_CALL_START and e.tool_call_name == name
    }
    orphans = {
        e.tool_call_id for e in events if e.type == EventType.TOOL_CALL_RESULT
    } - {e.tool_call_id for e in events if e.type == EventType.TOOL_CALL_START}
    return [
        (e.type, e.tool_call_id)
        for e in events
        if getattr(e, "tool_call_id", None) in ids | orphans
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("frontend_tool", ["ask_user", BACKEND_TOOL])
async def test_backend_call_emits_full_lifecycle(frontend_tool: str) -> None:
    events, executed, pending = await _run(
        frontend_tool=frontend_tool,
        root_turns=[_call(BACKEND_TOOL, request="money back"), types.Part(text="Done")],
        child_turns=[],
    )

    assert executed == ["money back"]
    lifecycle = _lifecycle(events, BACKEND_TOOL)
    assert [kind for kind, _ in lifecycle] == [
        EventType.TOOL_CALL_START,
        EventType.TOOL_CALL_ARGS,
        EventType.TOOL_CALL_END,
        EventType.TOOL_CALL_RESULT,
    ]
    assert len({call_id for _, call_id in lifecycle}) == 1
    assert pending == []


@pytest.mark.asyncio
async def test_child_frontend_call_stays_client_answerable() -> None:
    """The child's same-name call is still the client's to answer, emitted once."""
    events, executed, pending = await _run(
        frontend_tool=BACKEND_TOOL,
        root_turns=[_call("transfer_to_agent", agent_name="child")],
        child_turns=[_call(BACKEND_TOOL, text="which one?")],
    )

    assert executed == []
    lifecycle = _lifecycle(events, BACKEND_TOOL)
    assert [kind for kind, _ in lifecycle] == [
        EventType.TOOL_CALL_START,
        EventType.TOOL_CALL_ARGS,
        EventType.TOOL_CALL_END,
    ]
    assert pending == [lifecycle[0][1]]
