"""The two kinds the conversational endpoint serves, run the same way.

A conversational Flow, and a standalone CrewAI Agent, which the endpoint serves
through the Flow it runs its turns on (``Agent.as_flow()``). Both keep their
history as CrewAI's ``ConversationMessage`` models. These drive the real Flow and the real
endpoint; only the model call is replaced, so what the model is sent is what a
live run would send.
"""

import json
from typing import Any

import pytest
from ag_ui.core import (
    AssistantMessage,
    FunctionCall,
    RunAgentInput,
    SystemMessage,
    Tool,
    ToolCall,
    ToolMessage,
    UserMessage,
)
from crewai import Agent
from crewai.flow.flow import Flow, listen
from crewai.llms.base_llm import BaseLLM, llm_call_context
from crewai.tools import BaseTool
from pydantic import BaseModel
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


def _standalone_agent(llm, tools=()):
    return Agent(
        role="Support",
        goal="Answer the person.",
        backstory="A support agent.",
        llm=llm,
        tools=list(tools),
        conversational=True,
        verbose=False,
    )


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


def _run(
    flow, messages, *, tools=(), thread_id="thread-1", run_id="run-1", **endpoint_options
):
    app = FastAPI()
    add_crewai_flow_fastapi_endpoint(
        app, flow, path="/", conversational=True, **endpoint_options
    )
    input_data = RunAgentInput(
        thread_id=thread_id,
        run_id=run_id,
        state={},
        messages=messages,
        tools=list(tools),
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


def test_the_thread_keeps_its_ids_in_every_snapshot(serve):
    events, _ = _answer(
        serve,
        [
            UserMessage(id="u1", role="user", content="hi"),
            AssistantMessage(id="a1", role="assistant", content="Hello."),
            UserMessage(id="u2", role="user", content="And again?"),
        ],
    )

    for snapshot in (e for e in events if e["type"] == "MESSAGES_SNAPSHOT"):
        assert [m["id"] for m in snapshot["messages"][:3]] == ["u1", "a1", "u2"]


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


# A standalone Agent and the request's tools. A conversational Flow calls its
# model itself, so it hands those to the model and back on its own.


class _ToolCallingLLM(_RecordingLLM):
    """Answers with ``script``, in order: a list is a turn of tool calls."""

    script: list[Any] = []

    def supports_function_calling(self):
        return True

    def call(self, messages, tools=None, **kwargs):
        self.calls.append(
            {
                "messages": json.loads(json.dumps(messages, default=str)),
                "tools": [tool["function"]["name"] for tool in tools or []],
            }
        )
        return self.script[min(len(self.calls), len(self.script)) - 1]


def _call(call_id, name, arguments):
    return {
        "id": call_id,
        "type": "function",
        "function": {"name": name, "arguments": json.dumps(arguments)},
    }


_CHANGE_BACKGROUND = Tool(
    name="change_background",
    description="Change the page's background color.",
    parameters={
        "type": "object",
        "properties": {"color": {"type": "string", "description": "A CSS color."}},
        "required": ["color"],
    },
)
_MAKE_IT_BLUE = [UserMessage(id="u1", role="user", content="make it blue")]


class _LookupArgs(BaseModel):
    plan: str


class _LookupPlan(BaseTool):
    name: str = "lookup_plan"
    description: str = "Look up a plan."
    args_schema: type[BaseModel] = _LookupArgs

    def _run(self, plan: str) -> str:
        return f"PLAN_{plan.upper()}"


def test_the_model_is_offered_the_request_s_tools():
    llm = _ToolCallingLLM(model="offline-test-model", script=["no tools needed"])

    _run(_standalone_agent(llm), _MAKE_IT_BLUE, tools=[_CHANGE_BACKGROUND])

    assert llm.calls[0]["tools"] == ["change_background"]


def test_a_request_tool_call_is_handed_back_under_the_model_s_own_id():
    llm = _ToolCallingLLM(
        model="offline-test-model",
        script=[[_call("call-abc", "change_background", {"color": "blue"})]],
    )

    events = _run(_standalone_agent(llm), _MAKE_IT_BLUE, tools=[_CHANGE_BACKGROUND])

    assert _run_events(events) == ["RUN_STARTED", "RUN_FINISHED"], events
    assert len(llm.calls) == 1, "the run went on after the call it hands back"
    tool_events = [event for event in events if event["type"].startswith("TOOL_CALL")]
    assert [event["type"] for event in tool_events] == [
        "TOOL_CALL_START",
        "TOOL_CALL_ARGS",
        "TOOL_CALL_END",
    ]
    assert {event["toolCallId"] for event in tool_events} == {"call-abc"}
    assert tool_events[0]["toolCallName"] == "change_background"
    assert json.loads(tool_events[1]["delta"]) == {"color": "blue"}
    last_snapshot = [e for e in events if e["type"] == "MESSAGES_SNAPSHOT"][-1]
    assert last_snapshot["messages"][-1] == {
        "id": tool_events[0]["parentMessageId"],
        "role": "assistant",
        "toolCalls": [_call("call-abc", "change_background", {"color": "blue"})],
    }
    assert "Handed to the application" not in json.dumps(events)


def test_the_agent_s_own_tools_still_run_on_the_server():
    llm = _ToolCallingLLM(
        model="offline-test-model",
        script=[[_call("call-own", "lookup_plan", {"plan": "pro"})], "The pro plan."],
    )

    events = _run(
        _standalone_agent(llm, tools=[_LookupPlan()]),
        _MAKE_IT_BLUE,
        tools=[_CHANGE_BACKGROUND],
    )

    assert _run_events(events) == ["RUN_STARTED", "RUN_FINISHED"], events
    assert llm.calls[0]["tools"] == ["lookup_plan", "change_background"]
    assert "PLAN_PRO" in json.dumps(llm.calls[-1]["messages"])
    results = [event for event in events if event["type"] == "TOOL_CALL_RESULT"]
    assert [result["content"] for result in results] == ["PLAN_PRO"]
    last_snapshot = [e for e in events if e["type"] == "MESSAGES_SNAPSHOT"][-1]
    assert last_snapshot["messages"][-1]["content"] == "The pro plan."


def test_a_run_never_changes_the_agent_it_serves():
    llm = _ToolCallingLLM(
        model="offline-test-model",
        script=[[_call("call-abc", "change_background", {"color": "blue"})]],
    )
    agent = _standalone_agent(llm, tools=[_LookupPlan()])

    _run(agent, _MAKE_IT_BLUE, tools=[_CHANGE_BACKGROUND])

    assert [tool.name for tool in agent.tools] == ["lookup_plan"]


def test_a_standalone_agent_is_served_only_as_a_conversation():
    agent = _standalone_agent(_RecordingLLM(model="offline-test-model"))

    with pytest.raises(ValueError, match="conversational=True"):
        add_crewai_flow_fastapi_endpoint(FastAPI(), agent, path="/")


# Streaming. A model call's words stream as TEXT_MESSAGE_* under the id its
# message keeps in every snapshot.


class _StreamingLLM(_ToolCallingLLM):
    """Like ``_ToolCallingLLM``, streaming each turn's words a word at a time.

    A ``(words, calls)`` turn streams the words and then makes the calls.
    ``task`` marks every chunk as a crew task's.
    """

    task: Any = None

    def call(self, messages, tools=None, callbacks=None, available_functions=None,
             from_task=None, from_agent=None, response_model=None):
        super().call(messages, tools=tools)
        turn = self.script[min(len(self.calls), len(self.script)) - 1]
        words, calls = turn if isinstance(turn, tuple) else (
            (turn, None) if isinstance(turn, str) else (None, turn)
        )
        with llm_call_context():
            for index, piece in enumerate((words or "").split(" ") if words else []):
                self._emit_stream_chunk_event(
                    piece if index == 0 else f" {piece}",
                    from_task=self.task,
                    from_agent=from_agent,
                )
        return calls if calls is not None else words


def _streamed(events):
    """Each streamed text message's id and words, in order."""
    texts: dict[str, str] = {}
    for event in events:
        if event["type"] == "TEXT_MESSAGE_START":
            texts[event["messageId"]] = ""
        elif event["type"] == "TEXT_MESSAGE_CONTENT":
            texts[event["messageId"]] += event["delta"]
    return list(texts.items())


def _final(events):
    return [e for e in events if e["type"] == "MESSAGES_SNAPSHOT"][-1]["messages"]


def test_the_reply_streams_under_the_id_its_message_keeps(serve):
    llm = _StreamingLLM(model="offline-test-model", script=["Hello there, friend."])

    events = _run(serve(llm), [UserMessage(id="u1", role="user", content="hi")])

    assert _run_events(events) == ["RUN_STARTED", "RUN_FINISHED"], events
    [(message_id, words)] = _streamed(events)
    assert words == "Hello there, friend."
    replies = [m for m in _final(events) if m["role"] == "assistant"]
    assert replies == [{"id": message_id, "role": "assistant", "content": words}]


def test_a_crew_task_s_words_never_stream_as_the_reply():
    from types import SimpleNamespace

    llm = _StreamingLLM(model="offline-test-model", script=["thinking aloud"])
    llm.task = SimpleNamespace(id="task-1", name="research")

    events = _run(_conversational_flow(llm), [UserMessage(id="u1", role="user", content="hi")])

    assert _run_events(events) == ["RUN_STARTED", "RUN_FINISHED"], events
    assert _streamed(events) == []


def test_words_before_the_agent_s_own_tool_call_stay_with_it():
    llm = _StreamingLLM(
        model="offline-test-model",
        script=[
            ("Let me check.", [_call("call-own", "lookup_plan", {"plan": "pro"})]),
            "The pro plan.",
        ],
    )

    events = _run(_standalone_agent(llm, tools=[_LookupPlan()]), _MAKE_IT_BLUE)

    assert _run_events(events) == ["RUN_STARTED", "RUN_FINISHED"], events
    [(before, said_before), (reply, said_after)] = _streamed(events)
    assert (said_before, said_after) == ("Let me check.", "The pro plan.")
    [start] = [e for e in events if e["type"] == "TOOL_CALL_START"]
    assert start["parentMessageId"] == before
    final = _final(events)
    assert [(m["role"], m["id"]) for m in final[1:]] == [
        ("assistant", before),
        ("tool", final[2]["id"]),
        ("assistant", reply),
    ]
    assert final[1]["content"] == "Let me check."
    assert final[1]["toolCalls"][0]["function"]["name"] == "lookup_plan"
    assert final[3]["content"] == "The pro plan."


def test_words_with_a_handed_back_call_stay_with_it():
    llm = _StreamingLLM(
        model="offline-test-model",
        script=[
            ("Changing it now.", [_call("call-abc", "change_background", {"color": "blue"})]),
        ],
    )

    events = _run(_standalone_agent(llm), _MAKE_IT_BLUE, tools=[_CHANGE_BACKGROUND])

    assert _run_events(events) == ["RUN_STARTED", "RUN_FINISHED"], events
    [(message_id, words)] = _streamed(events)
    assert words == "Changing it now."
    [start] = [e for e in events if e["type"] == "TOOL_CALL_START"]
    assert (start["toolCallId"], start["parentMessageId"]) == ("call-abc", message_id)
    assert _final(events)[-1] == {
        "id": message_id,
        "role": "assistant",
        "content": "Changing it now.",
        "toolCalls": [_call("call-abc", "change_background", {"color": "blue"})],
    }


def test_a_later_turn_s_tool_call_comes_after_its_question():
    llm = _StreamingLLM(
        model="offline-test-model",
        script=[[_call("call-own", "lookup_plan", {"plan": "pro"})], "The pro plan."],
    )

    events = _run(
        _standalone_agent(llm, tools=[_LookupPlan()]),
        [
            UserMessage(id="u1", role="user", content="hi"),
            AssistantMessage(id="a1", role="assistant", content="Hello."),
            UserMessage(id="u2", role="user", content="What does pro cost?"),
        ],
    )

    assert _run_events(events) == ["RUN_STARTED", "RUN_FINISHED"], events
    roles = [(m["role"], m.get("id")) for m in _final(events)]
    assert roles[:3] == [("user", "u1"), ("assistant", "a1"), ("user", "u2")], roles
    assert [role for role, _ in roles[3:]] == ["assistant", "tool", "assistant"], roles
