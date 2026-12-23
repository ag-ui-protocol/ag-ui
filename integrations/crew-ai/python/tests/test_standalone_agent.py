"""A standalone CrewAI Agent, served through its conversational Flow.

``Agent.as_flow()`` is the Flow a standalone Agent project runs its turns on.
These drive a real Agent, its real Flow and the real endpoint; only the model
call is replaced, so what the model is sent is what a live Agent would send.
"""

import json

import pytest
from ag_ui.core import AssistantMessage, RunAgentInput, SystemMessage, UserMessage
from crewai import Agent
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


def _agent(llm):
    return Agent(
        role="Support",
        goal="Answer the person.",
        backstory="A support agent.",
        llm=llm,
        conversational=True,
        verbose=False,
    )


def _run(agent, messages, *, thread_id="thread-1", run_id="run-1", **endpoint_options):
    app = FastAPI()
    add_crewai_flow_fastapi_endpoint(
        app, agent.as_flow(), path="/", conversational=True, **endpoint_options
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


def test_a_standalone_agent_answers_a_turn():
    llm = _RecordingLLM(model="offline-test-model")

    events = _run(_agent(llm), [UserMessage(id="u1", role="user", content="hello")])

    assert _run_events(events) == ["RUN_STARTED", "RUN_FINISHED"], events
    assert llm.calls, "the model was never called"
    assert "hello" in json.dumps(llm.calls[-1])


def test_the_turn_keeps_the_user_message_id_in_every_snapshot():
    events = _run(
        _agent(_RecordingLLM(model="offline-test-model")),
        [UserMessage(id="u1", role="user", content="hello")],
    )

    user_ids = {
        message["id"]
        for event in events
        if event["type"] == "MESSAGES_SNAPSHOT"
        for message in event["messages"]
        if message["role"] == "user"
    }
    assert user_ids == {"u1"}


def test_the_model_is_sent_the_whole_thread():
    llm = _RecordingLLM(model="offline-test-model")

    events = _run(
        _agent(llm),
        [
            UserMessage(id="u1", role="user", content="EARLIER_QUESTION"),
            AssistantMessage(id="a1", role="assistant", content="EARLIER_ANSWER"),
            UserMessage(id="u2", role="user", content="LATEST_QUESTION"),
        ],
    )

    assert _run_events(events) == ["RUN_STARTED", "RUN_FINISHED"], events
    sent = json.dumps(llm.calls[-1])
    for marker in ("EARLIER_QUESTION", "EARLIER_ANSWER", "LATEST_QUESTION"):
        assert marker in sent
