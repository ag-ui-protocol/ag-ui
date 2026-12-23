"""The two kinds the conversational endpoint serves, run the same way.

A conversational Flow, and a standalone CrewAI Agent through the Flow it runs
its turns on (``Agent.as_flow()``). Both keep their history as CrewAI's
``ConversationMessage`` models. These drive the real Flow and the real
endpoint; only the model call is replaced, so what the model is sent is what a
live run would send.
"""

import json

import pytest
from ag_ui.core import (
    AssistantMessage,
    FunctionCall,
    RunAgentInput,
    SystemMessage,
    ToolCall,
    ToolMessage,
    UserMessage,
)
from crewai import Agent
from crewai.flow.flow import Flow, listen
from crewai.llms.base_llm import BaseLLM
from fastapi import FastAPI
from fastapi.testclient import TestClient

from ag_ui_crewai import _capabilities as capabilities
from ag_ui_crewai.endpoint import add_crewai_flow_fastapi_endpoint

pytestmark = [
    pytest.mark.skipif(
        not capabilities._conversational_stream_available,
        reason="this crewai build exposes no conversational stream_turn surface",
    ),
    pytest.mark.skipif(
        not hasattr(Agent, "as_flow"),
        reason="this crewai build has no standalone Agent conversation Flow",
    ),
]


class _RecordingLLM(BaseLLM):
    """Answers every call with ``reply`` and keeps the messages it was sent."""

    reply: str = "an answer"

    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        object.__setattr__(self, "calls", [])

    def call(self, messages, tools=None, callbacks=None, available_functions=None,
             from_task=None, from_agent=None, response_model=None):
        self.calls.append(json.loads(json.dumps(messages, default=str)))
        return self.reply


def _standalone_agent(llm):
    return Agent(
        role="Support",
        goal="Answer the person.",
        backstory="A support agent.",
        llm=llm,
        conversational=True,
        verbose=False,
    ).as_flow()


def _conversational_flow(llm):
    from crewai.experimental.conversational import (
        ConversationConfig,
        ConversationState,
    )

    @ConversationConfig(defer_trace_finalization=False)
    class _Conversation(Flow[ConversationState]):
        conversational = True

        def route_turn(self, _context):
            return "reply"

        @listen("reply")
        def answer(self):
            self.append_assistant_message(llm.call(self.conversation_messages))

    return _Conversation()


@pytest.fixture(params=[_standalone_agent, _conversational_flow], ids=["agent", "flow"])
def serve(request):
    """``serve(llm)``: the Flow of one kind, answering through ``llm``."""
    return request.param


def _run(flow, messages, *, thread_id="thread-1", run_id="run-1", **endpoint_options):
    app = FastAPI()
    add_crewai_flow_fastapi_endpoint(
        app, flow, path="/", conversational=True, **endpoint_options
    )
    input_data = RunAgentInput(
        thread_id=thread_id,
        run_id=run_id,
        state={},
        messages=messages,
        tools=[],
        context=[],
        forwarded_props={},
    )
    response = TestClient(app).post("/", json=input_data.model_dump(by_alias=True))
    assert response.status_code == 200
    return [
        json.loads(line.removeprefix("data:").strip())
        for line in response.text.splitlines()
        if line.startswith("data:")
    ]


def _run_events(events):
    return [event["type"] for event in events if event["type"].startswith("RUN_")]


def _answer(serve, messages, **endpoint_options):
    """The run's events and the messages the model was last sent."""
    llm = _RecordingLLM(model="offline-test-model")
    events = _run(serve(llm), messages, **endpoint_options)
    assert _run_events(events) == ["RUN_STARTED", "RUN_FINISHED"], events
    assert llm.calls, "the model was never called"
    return events, llm.calls[-1]


def test_a_turn_reaches_the_model(serve):
    _, sent = _answer(serve, [UserMessage(id="u1", role="user", content="hello")])

    assert "hello" in json.dumps(sent)


def test_the_turn_keeps_the_user_message_id_in_every_snapshot(serve):
    events, _ = _answer(serve, [UserMessage(id="u1", role="user", content="hello")])

    user_ids = {
        message["id"]
        for event in events
        if event["type"] == "MESSAGES_SNAPSHOT"
        for message in event["messages"]
        if message["role"] == "user"
    }
    assert user_ids == {"u1"}


def test_the_model_is_sent_the_whole_thread(serve):
    _, sent = _answer(
        serve,
        [
            UserMessage(id="u1", role="user", content="EARLIER_QUESTION"),
            AssistantMessage(id="a1", role="assistant", content="EARLIER_ANSWER"),
            UserMessage(id="u2", role="user", content="LATEST_QUESTION"),
        ],
    )

    for marker in ("EARLIER_QUESTION", "EARLIER_ANSWER", "LATEST_QUESTION"):
        assert marker in json.dumps(sent)


_INSTRUCTED = [
    SystemMessage(id="s1", role="system", content="STANDING_ROLE"),
    UserMessage(id="u1", role="user", content="hello"),
]


def test_a_trusted_request_gives_the_model_its_instructions(serve):
    _, sent = _answer(serve, _INSTRUCTED, trusted_ingress=True)

    assert {"role": "system", "content": "STANDING_ROLE"} in sent


def test_any_other_request_s_instructions_never_reach_the_model(serve):
    _, sent = _answer(serve, _INSTRUCTED)

    assert "STANDING_ROLE" not in json.dumps(sent)


def test_a_turn_carries_on_from_a_tool_result(serve):
    _, sent = _answer(
        serve,
        [
            UserMessage(id="u1", role="user", content="change the background"),
            AssistantMessage(
                id="a1",
                role="assistant",
                tool_calls=[
                    ToolCall(
                        id="call-1",
                        type="function",
                        function=FunctionCall(
                            name="change_background", arguments='{"color":"blue"}'
                        ),
                    )
                ],
            ),
            ToolMessage(id="t1", role="tool", tool_call_id="call-1", content="TOOL_RESULT"),
        ],
    )

    roles = [message["role"] for message in sent]
    assert roles[-2:] == ["assistant", "tool"], roles
    assert sent[-1]["tool_call_id"] == "call-1"
    assert sent[-1]["content"] == "TOOL_RESULT"
