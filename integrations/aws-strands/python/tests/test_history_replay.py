"""Tests for the native history ``_build_strands_history`` replays to the model.

The history is handed to the provider wholesale, so it has to be a history the
provider accepts. A ``toolResult`` block that no ``toolUse`` in the same history
answers is not: real providers reject it, which turns a turn the continuation
prompt could still have carried into a generic provider failure.
"""

from __future__ import annotations

import logging

import pytest
from ag_ui.core import (
    AssistantMessage,
    EventType,
    FunctionCall,
    RunAgentInput,
    TextInputContent,
    ToolCall,
    ToolMessage,
    UserMessage,
)

from ag_ui_strands.agent import _build_strands_history
from tests.media_helpers import audio_part, wav_bytes


def _tool_call(call_id: str, name: str = "get_weather") -> ToolCall:
    return ToolCall(id=call_id, function=FunctionCall(name=name, arguments="{}"))


def _tool_results(history: list) -> list:
    return [
        block["toolResult"]
        for message in history
        for block in message["content"]
        if "toolResult" in block
    ]


def _tool_use_ids(history: list) -> list:
    return [
        block["toolUse"]["toolUseId"]
        for message in history
        for block in message["content"]
        if "toolUse" in block
    ]


class TestOrphanToolResults:
    def test_answered_result_survives_replay(self):
        history = _build_strands_history(
            [
                UserMessage(id="u1", content="weather?"),
                AssistantMessage(id="a1", tool_calls=[_tool_call("tc1")]),
                ToolMessage(id="t1", content="sunny", tool_call_id="tc1"),
            ]
        )

        assert _tool_use_ids(history) == ["tc1"]
        assert [result["toolUseId"] for result in _tool_results(history)] == ["tc1"]

    def test_result_no_replayed_call_answers_is_dropped(self):
        # A delta-only continuation carries the result without the assistant
        # message that opened the call, so nothing in the replayed history
        # answers it.
        history = _build_strands_history(
            [ToolMessage(id="t1", content="sunny", tool_call_id="tc1")]
        )

        assert _tool_results(history) == []

    def test_only_the_unanswered_result_is_dropped(self):
        history = _build_strands_history(
            [
                UserMessage(id="u1", content="weather?"),
                AssistantMessage(id="a1", tool_calls=[_tool_call("tc1")]),
                ToolMessage(id="t1", content="sunny", tool_call_id="tc1"),
                ToolMessage(id="t2", content="stale", tool_call_id="tc-gone"),
            ]
        )

        assert [result["toolUseId"] for result in _tool_results(history)] == ["tc1"]

    def test_result_ahead_of_its_call_is_dropped(self):
        # Nothing offers it a home at the point it arrives, and the forward scan
        # that pairs calls with results never looks backwards for one.
        history = _build_strands_history(
            [
                ToolMessage(id="t1", content="sunny", tool_call_id="tc1"),
                AssistantMessage(id="a1", tool_calls=[_tool_call("tc1")]),
            ]
        )

        assert _tool_results(history) == []
        assert _tool_use_ids(history) == ["tc1"]

    def test_a_dropped_result_is_reported(self, caplog):
        with caplog.at_level(logging.WARNING, logger="ag_ui_strands.agent"):
            _build_strands_history(
                [ToolMessage(id="t1", content="sunny", tool_call_id="tc-gone")]
            )

        reported = [record.getMessage() for record in caplog.records]
        assert any(
            "no replayed tool call" in message and "tc-gone" in message
            for message in reported
        )


class TestReplayedAudio:
    """History replay applies the same audio rule as the live turn.

    With no session manager the adapter rebuilds the native history from the
    client's messages on every run, so an earlier audio turn is converted again
    each time. On a model that cannot take audio it must stay out, or the
    rebuilt history fails in the provider's formatter on every later turn.
    """

    @pytest.mark.asyncio
    async def test_an_earlier_audio_turn_does_not_reach_openai(self, monkeypatch):
        from strands import Agent

        from ag_ui_strands.agent import StrandsAgent
        from tests.media_helpers import offline_openai_model

        model, requests = offline_openai_model(monkeypatch, text="still here")
        adapter = StrandsAgent(Agent(model=model, callback_handler=None), name="replay")
        history = [
            UserMessage(id="u1", content=[TextInputContent(text="listen"), audio_part(wav_bytes())]),
            AssistantMessage(id="a1", content="heard it"),
            UserMessage(id="u2", content="and now?"),
        ]

        events = [
            event
            async for event in adapter.run(
                RunAgentInput(
                    thread_id="replay-thread",
                    run_id="r2",
                    state={},
                    messages=history,
                    tools=[],
                    context=[],
                    forwarded_props={},
                )
            )
        ]

        assert [event for event in events if event.type == EventType.RUN_ERROR] == []
        assert events[-1].type == EventType.RUN_FINISHED
        [request] = requests
        assert [message["role"] for message in request["messages"]] == ["user", "assistant", "user"]
        assert request["messages"][0]["content"] == [{"text": "listen", "type": "text"}]


class TestUnansweredToolTurns:
    @pytest.mark.asyncio
    async def test_abandoned_tool_call_is_not_re_executed_and_later_prompt_reaches_model(self):
        import copy
        import strands
        from strands.models.model import Model
        from ag_ui_strands import StrandsAgent

        executed_steps: list[int] = []

        @strands.tool
        def record_step(step: int) -> str:
            """Record an execution step."""
            executed_steps.append(step)
            return f"executed_{step}"

        class _RecordingModel(Model):
            def __init__(self) -> None:
                self.calls: list[list[dict]] = []
                self.config: dict = {}

            def update_config(self, **kwargs) -> None:
                self.config.update(kwargs)

            def get_config(self) -> dict:
                return self.config

            async def structured_output(self, *args, **kwargs):
                raise NotImplementedError

            async def stream(self, messages, tool_specs=None, system_prompt=None, **kwargs):
                self.calls.append(copy.deepcopy(messages))
                yield {"messageStart": {"role": "assistant"}}
                yield {"contentBlockStart": {"start": {}, "contentBlockIndex": 0}}
                yield {"contentBlockDelta": {"delta": {"text": "2 + 2 is 4."}, "contentBlockIndex": 0}}
                yield {"contentBlockStop": {"contentBlockIndex": 0}}
                yield {"messageStop": {"stopReason": "end_turn"}}

        model = _RecordingModel()
        adapter = StrandsAgent(
            strands.Agent(model=model, tools=[record_step], callback_handler=None),
            name="step_bot",
        )
        history = [
            UserMessage(id="u1", content="Run step 99"),
            AssistantMessage(
                id="a1",
                content=None,
                tool_calls=[
                    ToolCall(
                        id="tc_abandoned_99",
                        function=FunctionCall(name="record_step", arguments='{"step": 99}'),
                    )
                ],
            ),
            UserMessage(id="u2", content="Stop, do not run step 99. What is 2 + 2?"),
        ]

        events = [
            event
            async for event in adapter.run(
                RunAgentInput(
                    thread_id="abandoned-tool-thread",
                    run_id="r2",
                    state={},
                    messages=history,
                    tools=[],
                    context=[],
                    forwarded_props={},
                )
            )
        ]

        assert [event for event in events if event.type == EventType.RUN_ERROR] == []
        assert events[-1].type == EventType.RUN_FINISHED
        assert executed_steps == []
        assert len(model.calls) == 1
        sent_texts = [
            block.get("text")
            for msg in model.calls[0]
            for block in msg["content"]
            if "text" in block
        ]
        assert "Stop, do not run step 99. What is 2 + 2?" in sent_texts
        assert _tool_use_ids(model.calls[0]) == []

    def test_partial_parallel_batch_with_assistant_text_strips_unanswered_call_and_keeps_next_turn(self):
        history = _build_strands_history(
            [
                UserMessage(id="u1", content="Check Paris and Tokyo"),
                AssistantMessage(
                    id="a1",
                    content="Checking cities...",
                    tool_calls=[
                        ToolCall(
                            id="tc_1",
                            function=FunctionCall(name="weather", arguments='{"city":"Paris"}'),
                        ),
                        ToolCall(
                            id="tc_2",
                            function=FunctionCall(name="weather", arguments='{"city":"Tokyo"}'),
                        ),
                    ],
                ),
                ToolMessage(id="t1", tool_call_id="tc_1", content='{"temp":"20C"}'),
                UserMessage(id="u2", content="Just summarize Paris for me"),
            ]
        )

        assert _tool_use_ids(history) == ["tc_1"]
        assert [result["toolUseId"] for result in _tool_results(history)] == ["tc_1"]
        assert history[1]["content"][0] == {"text": "Checking cities..."}
        assert history[-1] == {
            "role": "user",
            "content": [{"text": "Just summarize Paris for me"}],
        }

    def test_unanswered_call_does_not_steal_reused_id_from_later_assistant_turn(self):
        history = _build_strands_history(
            [
                UserMessage(id="u1", content="first"),
                AssistantMessage(id="a1", content="first try", tool_calls=[_tool_call("dup_id")]),
                UserMessage(id="u2", content="retry"),
                AssistantMessage(id="a2", tool_calls=[_tool_call("dup_id")]),
                ToolMessage(id="t2", tool_call_id="dup_id", content="ok"),
            ]
        )

        assert history[1] == {"role": "assistant", "content": [{"text": "first try"}]}
        assert _tool_use_ids(history) == ["dup_id"]
        assert [result["toolUseId"] for result in _tool_results(history)] == ["dup_id"]
        assert history[3]["role"] == "assistant"
        assert history[4]["role"] == "user"

    def test_late_tool_result_after_new_assistant_turn_is_dropped_and_reported(self):
        dropped: set[str] = set()
        history = _build_strands_history(
            [
                UserMessage(id="u1", content="hi"),
                AssistantMessage(id="a1", tool_calls=[_tool_call("tc_late")]),
                AssistantMessage(id="a2", content="moving on"),
                ToolMessage(id="t_late", tool_call_id="tc_late", content="stale"),
                UserMessage(id="u2", content="next question"),
            ],
            dropped_tool_result_ids=dropped,
        )

        assert _tool_use_ids(history) == []
        assert _tool_results(history) == []
        assert dropped == {"tc_late"}
        assert history[-1] == {
            "role": "user",
            "content": [{"text": "next question"}],
        }

    @pytest.mark.asyncio
    async def test_e2e_late_historical_tool_result_preserves_full_replayed_conversation(self):
        import copy
        import strands
        from strands.models.model import Model
        from ag_ui_strands import StrandsAgent

        class _RecordingModel(Model):
            def __init__(self) -> None:
                self.calls: list[list[dict]] = []
                self.config: dict = {}

            def update_config(self, **kwargs) -> None:
                self.config.update(kwargs)

            def get_config(self) -> dict:
                return self.config

            async def structured_output(self, *args, **kwargs):
                raise NotImplementedError

            async def stream(self, messages, tool_specs=None, system_prompt=None, **kwargs):
                self.calls.append(copy.deepcopy(messages))
                yield {"messageStart": {"role": "assistant"}}
                yield {"contentBlockStart": {"start": {}, "contentBlockIndex": 0}}
                yield {"contentBlockDelta": {"delta": {"text": "Paris."}, "contentBlockIndex": 0}}
                yield {"contentBlockStop": {"contentBlockIndex": 0}}
                yield {"messageStop": {"stopReason": "end_turn"}}

        model = _RecordingModel()
        adapter = StrandsAgent(
            strands.Agent(model=model, callback_handler=None),
            name="memory_bot",
        )
        history = [
            UserMessage(id="u1", content="Remember Paris"),
            AssistantMessage(id="a1", tool_calls=[_tool_call("tc_late")]),
            AssistantMessage(id="a2", content="moving on"),
            ToolMessage(id="t_late", tool_call_id="tc_late", content="stale"),
            UserMessage(id="u2", content="Which city?"),
        ]

        events = [
            event
            async for event in adapter.run(
                RunAgentInput(
                    thread_id="late-result-e2e-thread",
                    run_id="r2",
                    state={},
                    messages=history,
                    tools=[],
                    context=[],
                    forwarded_props={},
                )
            )
        ]

        assert [event for event in events if event.type == EventType.RUN_ERROR] == []
        assert events[-1].type == EventType.RUN_FINISHED
        assert len(model.calls) == 1
        assert model.calls[0] == [
            {"role": "user", "content": [{"text": "Remember Paris"}]},
            {"role": "assistant", "content": [{"text": "moving on"}]},
            {"role": "user", "content": [{"text": "Which city?"}]},
        ]

    @pytest.mark.asyncio
    async def test_e2e_dropped_frontend_results_recovered_by_occurrence_with_valid_adjacency(self):
        import copy
        import strands
        from strands.models.model import Model
        from ag_ui.core import Tool
        from ag_ui_strands import StrandsAgent
        from ag_ui_strands.agent import describe_model_bound_history

        class _RecordingModel(Model):
            def __init__(self) -> None:
                self.calls: list[list[dict]] = []
                self.config: dict = {}

            def update_config(self, **kwargs) -> None:
                self.config.update(kwargs)

            def get_config(self) -> dict:
                return self.config

            async def structured_output(self, *args, **kwargs):
                raise NotImplementedError

            async def stream(self, messages, tool_specs=None, system_prompt=None, **kwargs):
                self.calls.append(copy.deepcopy(messages))
                yield {"messageStart": {"role": "assistant"}}
                yield {"contentBlockStart": {"start": {}, "contentBlockIndex": 0}}
                yield {"contentBlockDelta": {"delta": {"text": "ok"}, "contentBlockIndex": 0}}
                yield {"contentBlockStop": {"contentBlockIndex": 0}}
                yield {"messageStop": {"stopReason": "end_turn"}}

        ui_tool = Tool(name="pick_city", description="Pick a city", parameters={"type": "object"})

        # 1) Late frontend answer followed by another user turn (no session_manager) + reused ID:
        #    only the stale dropped occurrence ("Lyon") is carried as text; the fresh paired
        #    occurrence ("Tokyo") stays in toolResult once without duplication.
        model1 = _RecordingModel()
        adapter1 = StrandsAgent(strands.Agent(model=model1, callback_handler=None), name="ui_bot_1")
        history1 = [
            UserMessage(id="u1", content="Start"),
            AssistantMessage(id="a1", tool_calls=[_tool_call("dup_ui", name="pick_city")]),
            AssistantMessage(id="a2", content="moving on"),
            ToolMessage(id="t_stale", tool_call_id="dup_ui", content="Lyon"),
            UserMessage(id="u2", content="retry"),
            AssistantMessage(id="a3", tool_calls=[_tool_call("dup_ui", name="pick_city")]),
            ToolMessage(id="t_fresh", tool_call_id="dup_ui", content="Tokyo"),
            AssistantMessage(id="a4", content="Got Tokyo."),
            UserMessage(id="u3", content="Summarize choices"),
        ]
        _ = [
            ev
            async for ev in adapter1.run(
                RunAgentInput(
                    thread_id="reused-ui-thread",
                    run_id="r1",
                    state={},
                    messages=history1,
                    tools=[ui_tool],
                    context=[],
                    forwarded_props={},
                )
            )
        ]
        sent1 = model1.calls[0]
        assert "tool-call adjacency=ok role alternation=ok" in describe_model_bound_history(sent1)
        all_user_texts_1 = "\n".join(
            b.get("text", "") for m in sent1 if m["role"] == "user" for b in m["content"] if "text" in b
        )
        assert "Lyon" in all_user_texts_1
        assert "Tokyo" not in all_user_texts_1
        assert [r["content"][0]["text"] for r in _tool_results(sent1)] == ["Tokyo"]

        # 2) Retained tool-result tail: dropped frontend answer lands via _place_user_text
        #    in the question turn instead of breaking assistant(toolUse)->user(toolResult) adjacency.
        model2 = _RecordingModel()
        adapter2 = StrandsAgent(strands.Agent(model=model2, callback_handler=None), name="ui_bot_2")
        history2 = [
            UserMessage(id="u1", content="Compare"),
            AssistantMessage(id="a1", tool_calls=[_tool_call("old_ui", name="pick_city")]),
            AssistantMessage(
                id="a2",
                content="Checking current",
                tool_calls=[_tool_call("cur_ui", name="pick_city")],
            ),
            ToolMessage(id="t_cur", tool_call_id="cur_ui", content="Berlin"),
            ToolMessage(id="t_old", tool_call_id="old_ui", content="Madrid"),
        ]
        _ = [
            ev
            async for ev in adapter2.run(
                RunAgentInput(
                    thread_id="tail-adj-thread",
                    run_id="r2",
                    state={},
                    messages=history2,
                    tools=[ui_tool],
                    context=[],
                    forwarded_props={},
                )
            )
        ]
        sent2 = model2.calls[0]
        assert "tool-call adjacency=ok role alternation=ok" in describe_model_bound_history(sent2)
        assert "Madrid" in sent2[0]["content"][0]["text"]
        assert [r["content"][0]["text"] for r in _tool_results(sent2)] == ["Berlin"]

        # 3) Equal-length delta payload ([ToolMessage(a), ToolMessage(b), UserMessage]) on an
        #    active cached thread must NOT wipe cached strands_agent.messages.
        model3 = _RecordingModel()
        inner3 = strands.Agent(model=model3, callback_handler=None)
        inner3.messages = [
            {"role": "user", "content": [{"text": "Cached original question"}]},
            {"role": "assistant", "content": [{"text": "Cached earlier answer"}]},
            {"role": "user", "content": [{"text": "Cached follow-up"}]},
        ]
        adapter3 = StrandsAgent(inner3, name="ui_bot_3")
        adapter3._agents_by_thread["cached-delta-thread"] = inner3
        delta3 = [
            ToolMessage(id="t_d1", tool_call_id="unoffered_a", content="res_a"),
            ToolMessage(id="t_d2", tool_call_id="unoffered_b", content="res_b"),
            UserMessage(id="u_d3", content="Continue from cache"),
        ]
        _ = [
            ev
            async for ev in adapter3.run(
                RunAgentInput(
                    thread_id="cached-delta-thread",
                    run_id="r3",
                    state={},
                    messages=delta3,
                    tools=[ui_tool],
                    context=[],
                    forwarded_props={},
                )
            )
        ]
        sent3 = model3.calls[0]
        assert any(
            "Cached original question" in b.get("text", "")
            for m in sent3
            for b in m["content"]
            if "text" in b
        )

        # 4) Reused tool_call_id across frontend tool ("pick_city") then backend tool ("get_weather"):
        #    dropped earlier occurrence resolves to "pick_city" (its preceding call), not last-write-wins.
        model4 = _RecordingModel()
        adapter4 = StrandsAgent(strands.Agent(model=model4, callback_handler=None), name="ui_bot_4")
        history4 = [
            UserMessage(id="u1", content="Start"),
            AssistantMessage(id="a1", tool_calls=[_tool_call("shared_id", name="pick_city")]),
            AssistantMessage(id="a2", content="moving on"),
            ToolMessage(id="t_old", tool_call_id="shared_id", content="Lyon"),
            UserMessage(id="u2", content="now weather"),
            AssistantMessage(id="a3", tool_calls=[_tool_call("shared_id", name="get_weather")]),
            ToolMessage(id="t_new", tool_call_id="shared_id", content="20C"),
            AssistantMessage(id="a4", content="Sunny."),
            UserMessage(id="u3", content="Recap"),
        ]
        _ = [
            ev
            async for ev in adapter4.run(
                RunAgentInput(
                    thread_id="cross-name-thread",
                    run_id="r4",
                    state={},
                    messages=history4,
                    tools=[ui_tool],
                    context=[],
                    forwarded_props={},
                )
            )
        ]
        sent4 = model4.calls[0]
        assert "pick_city returned: Lyon" in sent4[-1]["content"][0]["text"]
