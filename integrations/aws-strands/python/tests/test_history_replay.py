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
        # that pairs calls with results never looks backwards for one. That leaves
        # the call open, so it is not replayed either.
        history = _build_strands_history(
            [
                ToolMessage(id="t1", content="sunny", tool_call_id="tc1"),
                AssistantMessage(id="a1", tool_calls=[_tool_call("tc1")]),
            ]
        )

        assert _tool_results(history) == []
        assert _tool_use_ids(history) == []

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
    @pytest.mark.parametrize("source", ["url", "serialized"])
    async def test_late_frontend_image_reaches_model_once(self, source, monkeypatch):
        import io
        from unittest.mock import Mock

        import strands
        from ag_ui.core import ImageInputContent, Tool
        from ag_ui.core.types import InputContentUrlSource
        from ag_ui_strands import StrandsAgent, StrandsAgentConfig, UrlFetchPolicy, utils
        from ag_ui_strands.agent import _serialize_tool_result_data
        from tests.media_helpers import png_bytes
        from tests.scripted_model import ScriptedModel, collect, run_input

        raw = png_bytes()
        opened = Mock(side_effect=lambda *args, **kwargs: io.BytesIO(raw))
        monkeypatch.setattr(utils, "_validate_fetch_url", lambda *args, **kwargs: None)
        monkeypatch.setattr(utils, "_open_url", opened)
        image = {"image": {"format": "png", "source": {"bytes": raw}}}
        if source == "url":
            url = InputContentUrlSource(value="https://example.org/a.png", mime_type="image/png")
            content = [ImageInputContent(source=url)]
        else:
            content = _serialize_tool_result_data(image)
        duplicate = InputContentUrlSource(
            value="https://example.org/dup.png", mime_type="image/png"
        )
        history = [
            UserMessage(id="u0", content="pick"),
            AssistantMessage(id="a0", tool_calls=[_tool_call("prev", "pick_image")]),
            ToolMessage(id="t0", tool_call_id="prev", content="ok"),
            ToolMessage(
                id="dup", tool_call_id="prev", content=[ImageInputContent(source=duplicate)]
            ),
            AssistantMessage(id="done", content="done"),
            UserMessage(id="u1", content="pick"),
            AssistantMessage(id="a1", tool_calls=[_tool_call("x", "pick_image")]),
            AssistantMessage(id="a2", content="moving on"),
            ToolMessage(id="t1", tool_call_id="x", content=content),
            UserMessage(id="u2", content="describe it"),
        ]
        model = ScriptedModel(lambda *_: "ok")
        adapter = StrandsAgent(
            strands.Agent(model=model, callback_handler=None),
            name="test",
            config=StrandsAgentConfig(url_fetch_policy=UrlFetchPolicy(max_attachments=1)),
        )
        tool = Tool(name="pick_image", description="Pick an image", parameters={})
        events = await collect(adapter, run_input(messages=history, tools=[tool]))
        assert events[-1].type == EventType.RUN_FINISHED
        [sent] = model.seen_messages
        assert opened.call_count == (1 if source == "url" else 0)
        assert [b for b in sent[-1]["content"] if "image" in b] == [image]
        text_blocks = [b["text"] for b in sent[-1]["content"] if "text" in b]
        assert len(text_blocks) == 1
        assert "base64" not in text_blocks[0] and "iVBOR" not in text_blocks[0]

    @pytest.mark.asyncio
    async def test_late_frontend_image_reaches_model_once_marks_unavailable_when_slot_exhausted(
        self, monkeypatch
    ):
        import io
        from unittest.mock import Mock

        import strands
        from ag_ui.core import ImageInputContent, Tool
        from ag_ui.core.types import InputContentUrlSource
        from ag_ui_strands import StrandsAgent, StrandsAgentConfig, UrlFetchPolicy, utils
        from tests.media_helpers import png_bytes
        from tests.scripted_model import ScriptedModel, collect, run_input

        raw = png_bytes()
        opened = Mock(side_effect=lambda *args, **kwargs: io.BytesIO(raw))
        monkeypatch.setattr(utils, "_validate_fetch_url", lambda *args, **kwargs: None)
        monkeypatch.setattr(utils, "_open_url", opened)
        image = {"image": {"format": "png", "source": {"bytes": raw}}}
        first_url = InputContentUrlSource(value="https://example.org/first.png", mime_type="image/png")
        late_url = InputContentUrlSource(value="https://example.org/late.png", mime_type="image/png")
        history = [
            UserMessage(id="u0", content="pick"),
            AssistantMessage(id="a0", tool_calls=[_tool_call("prev", "pick_image")]),
            ToolMessage(
                id="t0", tool_call_id="prev", content=[ImageInputContent(source=first_url)]
            ),
            AssistantMessage(id="done", content="done"),
            UserMessage(id="u1", content="pick"),
            AssistantMessage(id="a1", tool_calls=[_tool_call("x", "pick_image")]),
            AssistantMessage(id="a2", content="moving on"),
            ToolMessage(
                id="t1", tool_call_id="x", content=[ImageInputContent(source=late_url)]
            ),
            UserMessage(id="u2", content="describe it"),
        ]
        model = ScriptedModel(lambda *_: "ok")
        adapter = StrandsAgent(
            strands.Agent(model=model, callback_handler=None),
            name="test",
            config=StrandsAgentConfig(url_fetch_policy=UrlFetchPolicy(max_attachments=1)),
        )
        tool = Tool(name="pick_image", description="Pick an image", parameters={})
        events = await collect(adapter, run_input(messages=history, tools=[tool]))
        assert events[-1].type == EventType.RUN_FINISHED
        assert opened.call_count == 1
        dropped_events = [
            e for e in events if e.type == EventType.CUSTOM and e.name == "MediaDropped"
        ]
        assert len(dropped_events) == 1
        assert dropped_events[0].value["delivered"] == 1
        assert len(dropped_events[0].value["dropped"]) == 1
        [sent] = model.seen_messages
        assert [
            b
            for r in _tool_results(sent)
            for b in r["content"]
            if "image" in b
        ] == [image]
        assert [b for b in sent[-1]["content"] if "image" in b] == []
        final_text = "\n".join(b["text"] for b in sent[-1]["content"] if "text" in b)
        assert "[media unavailable]" in final_text
        assert "executed successfully with no return value" not in final_text

    @pytest.mark.asyncio
    async def test_late_frontend_empty_return_and_retried_id_controls(self, monkeypatch):
        import io
        from unittest.mock import Mock

        import strands
        from ag_ui.core import ImageInputContent, Tool
        from ag_ui.core.types import InputContentUrlSource
        from ag_ui_strands import StrandsAgent, StrandsAgentConfig, UrlFetchPolicy, utils
        from tests.media_helpers import png_bytes
        from tests.scripted_model import ScriptedModel, collect, run_input

        raw = png_bytes()
        opened = Mock(side_effect=lambda *args, **kwargs: io.BytesIO(raw))
        monkeypatch.setattr(utils, "_validate_fetch_url", lambda *args, **kwargs: None)
        monkeypatch.setattr(utils, "_open_url", opened)
        image = {"image": {"format": "png", "source": {"bytes": raw}}}
        dup_url = InputContentUrlSource(value="https://example.org/dup.png", mime_type="image/png")
        retry_url = InputContentUrlSource(value="https://example.org/retry.png", mime_type="image/png")
        history = [
            UserMessage(id="u0", content="pick"),
            AssistantMessage(id="a0", tool_calls=[_tool_call("prev", "pick_image")]),
            ToolMessage(id="t0", tool_call_id="prev", content="ok"),
            ToolMessage(
                id="dup", tool_call_id="prev", content=[ImageInputContent(source=dup_url)]
            ),
            AssistantMessage(id="a_retry", tool_calls=[_tool_call("prev", "pick_image")]),
            ToolMessage(
                id="t_retry", tool_call_id="prev", content=[ImageInputContent(source=retry_url)]
            ),
            AssistantMessage(id="done", content="done"),
            UserMessage(id="u1", content="clear"),
            AssistantMessage(id="a1", tool_calls=[_tool_call("x", "pick_image")]),
            AssistantMessage(id="a2", content="moving on"),
            ToolMessage(id="t1", tool_call_id="x", content=""),
            UserMessage(id="u2", content="what happened"),
        ]
        model = ScriptedModel(lambda *_: "ok")
        adapter = StrandsAgent(
            strands.Agent(model=model, callback_handler=None),
            name="test",
            config=StrandsAgentConfig(url_fetch_policy=UrlFetchPolicy(max_attachments=1)),
        )
        tool = Tool(name="pick_image", description="Pick an image", parameters={})
        events = await collect(adapter, run_input(messages=history, tools=[tool]))
        assert events[-1].type == EventType.RUN_FINISHED
        assert opened.call_count == 1
        [sent] = model.seen_messages
        assert [
            b
            for r in _tool_results(sent)
            for b in r["content"]
            if "image" in b
        ] == [image]
        final_text = "\n".join(b["text"] for b in sent[-1]["content"] if "text" in b)
        assert "executed successfully with no return value." in final_text
        assert "[media unavailable]" not in final_text

    @pytest.mark.asyncio
    async def test_late_frontend_mixed_media_reports_recovered_delivery_in_media_dropped(self):
        import strands
        from ag_ui.core import InputContentDataSource, Tool, VideoInputContent
        from ag_ui_strands import StrandsAgent
        from tests.media_helpers import image_part, png_bytes
        from tests.scripted_model import ScriptedModel, collect, run_input

        raw = png_bytes()
        video = VideoInputContent(
            source=InputContentDataSource(value="AAAA", mime_type="video/mp4")
        )
        history = [
            UserMessage(id="u1", content="pick"),
            AssistantMessage(id="a1", tool_calls=[_tool_call("x", "pick_media")]),
            AssistantMessage(id="a2", content="moving on"),
            ToolMessage(id="t1", tool_call_id="x", content=[image_part(raw), video]),
            UserMessage(id="u2", content="describe it"),
        ]
        model = ScriptedModel(lambda *_: "ok")
        adapter = StrandsAgent(strands.Agent(model=model, callback_handler=None), name="test")
        tool = Tool(name="pick_media", description="Pick media", parameters={})
        events = await collect(adapter, run_input(messages=history, tools=[tool]))
        assert events[-1].type == EventType.RUN_FINISHED
        dropped_events = [
            e for e in events if e.type == EventType.CUSTOM and e.name == "MediaDropped"
        ]
        assert len(dropped_events) == 1
        assert dropped_events[0].value["delivered"] == 1
        assert [d["type"] for d in dropped_events[0].value["dropped"]] == ["video"]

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
        assert sent_texts == ["Run step 99", "Stop, do not run step 99. What is 2 + 2?"]
        assert _tool_use_ids(model.calls[0]) == []

    @pytest.mark.asyncio
    @pytest.mark.parametrize("next_call", [False, True])
    async def test_surplus_result_does_not_reactivate_an_older_call(self, next_call):
        import strands
        from ag_ui.core import Tool
        from ag_ui_strands import StrandsAgent
        from tests.scripted_model import ScriptedModel, collect, run_input

        executed = []

        @strands.tool
        def record(step: int) -> str:
            """Record a step locally."""
            executed.append(step)
            return "ok"

        def call(call_id, arguments):
            return ToolCall(
                id=call_id, function=FunctionCall(name="record", arguments=arguments)
            )

        history = [
            UserMessage(id="u", content="start"),
            AssistantMessage(id="a", tool_calls=[_tool_call("x", "pick")]),
            ToolMessage(id="t", tool_call_id="x", content="ok"),
            AssistantMessage(id="b", content="starting", tool_calls=[call("y", '{"step":2}')]),
            ToolMessage(id="dup", tool_call_id="x", content="ok"),
        ]
        if next_call:
            history.append(AssistantMessage(id="c", tool_calls=[call("z", '{"step":3}')]))
        core = strands.Agent(
            model=ScriptedModel(lambda *_: "done"), tools=[record], callback_handler=None
        )
        pick = Tool(name="pick", description="Pick", parameters={})
        events = await collect(
            StrandsAgent(core, name="test"), run_input(messages=history, tools=[pick])
        )
        assert events[-1].type == EventType.RUN_FINISHED
        assert 2 not in executed

    @pytest.mark.asyncio
    async def test_repeated_pending_call_does_not_execute(self):
        import strands
        from ag_ui_strands import StrandsAgent
        from tests.scripted_model import ScriptedModel, collect, run_input

        executions = []

        @strands.tool
        def record_step() -> str:
            """Record one execution."""
            executions.append("ran")
            return "ok"

        history = [
            UserMessage(id="u1", content="start"),
            AssistantMessage(id="a1", content="starting", tool_calls=[_tool_call("x", "record_step")]),
            AssistantMessage(id="a2", tool_calls=[_tool_call("x", "record_step")]),
        ]
        core = strands.Agent(
            model=ScriptedModel(lambda *_: "ok"), tools=[record_step], callback_handler=None
        )
        events = await collect(StrandsAgent(core, name="test"), run_input(messages=history))
        assert events[-1].type == EventType.RUN_FINISHED
        assert executions == []

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "first, second",
        [
            ('{"step": 1}', '{"step": 2}'),
            ('{"step": true}', '{"step": 1}'),
            ('{"steps": [{"ok": false}]}', '{"steps": [{"ok": 0}]}'),
            ('{"a": 1, "b": true}', '{"b": true, "a": 1}'),
        ],
    )
    async def test_conflicting_or_reordered_pending_calls_never_execute(self, first, second):
        import strands
        from ag_ui_strands import StrandsAgent
        from tests.scripted_model import ScriptedModel, collect, run_input

        executions: list[object] = []

        @strands.tool
        def record_step(step: object = None, **kwargs: object) -> str:
            """Record one execution."""
            executions.append((step, kwargs))
            return "ok"

        history = [
            UserMessage(id="u1", content="start"),
            AssistantMessage(
                id="a1",
                content="starting",
                tool_calls=[
                    ToolCall(
                        id="x",
                        function=FunctionCall(name="record_step", arguments=first),
                    )
                ],
            ),
            AssistantMessage(
                id="a2",
                tool_calls=[
                    ToolCall(
                        id="x",
                        function=FunctionCall(name="record_step", arguments=second),
                    )
                ],
            ),
        ]
        assert _tool_use_ids(_build_strands_history(history)) == []
        core = strands.Agent(
            model=ScriptedModel(lambda *_: "ok"), tools=[record_step], callback_handler=None
        )
        events = await collect(StrandsAgent(core, name="test"), run_input(messages=history))
        assert executions == []
        assert events[-1].type == EventType.RUN_FINISHED
        assert EventType.RUN_ERROR not in [e.type for e in events]

    @pytest.mark.parametrize("retry", [None, "lookup", "pick"])
    def test_surplus_result_preserves_the_answered_call(self, retry):
        first = ToolCall(id="y", function=FunctionCall(name="lookup", arguments='{"n":2}'))
        messages = [
            UserMessage(id="u", content="start"),
            AssistantMessage(id="a", tool_calls=[_tool_call("x", "pick")]),
            ToolMessage(id="t", tool_call_id="x", content="ok"),
            AssistantMessage(id="b", content="starting", tool_calls=[first]),
            ToolMessage(id="dup", tool_call_id="x", content="ok"),
        ]
        if retry:
            second = ToolCall(id="y", function=FunctionCall(name=retry, arguments='{"n":3}'))
            messages.append(AssistantMessage(id="c", tool_calls=[second]))
        messages.append(ToolMessage(id="answer", tool_call_id="y", content="confirmed"))

        history = _build_strands_history(messages)
        assert _tool_use_ids(history) == ["x", "y"]
        assert [r["toolUseId"] for r in _tool_results(history)] == ["x", "y"]
        assert history[-2]["content"][-1]["toolUse"] == {
            "toolUseId": "y",
            "name": retry or "lookup",
            "input": {"n": 3 if retry else 2},
        }
        assert _tool_results(history)[-1]["content"] == [{"text": "confirmed"}]
        assert all("_ag_ui_dropped_result" not in msg for msg in history)

    def test_repeated_paired_call_emits_single_tooluse_and_toolresult(self):
        history = _build_strands_history(
            [
                UserMessage(id="u1", content="start"),
                AssistantMessage(id="a1", content="starting", tool_calls=[_tool_call("x", "lookup")]),
                AssistantMessage(id="a2", tool_calls=[_tool_call("x", "lookup")]),
                ToolMessage(id="t1", tool_call_id="x", content="found"),
            ]
        )
        assert _tool_use_ids(history) == ["x"]
        assert [r["toolUseId"] for r in _tool_results(history)] == ["x"]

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
            {"role": "user", "content": [{"text": "get_weather returned: stale\n\nWhich city?"}]},
        ]

    @pytest.mark.asyncio
    async def test_recovered_frontend_rejection_arriving_last_reaches_model(self):
        import strands
        from ag_ui.core import Tool
        from ag_ui_strands import StrandsAgent
        from tests.scripted_model import ScriptedModel, collect, run_input

        ui_tool = Tool(name="pick_city", description="Pick a city", parameters={})
        history_with_rejection = [
            UserMessage(id="u1", content="pick"),
            AssistantMessage(id="a1", tool_calls=[_tool_call("x", "pick_city")]),
            AssistantMessage(id="a2", content="moving on"),
            ToolMessage(id="t1", tool_call_id="x", content="", error="user declined"),
        ]
        model = ScriptedModel(lambda *_: "acknowledged")
        adapter = StrandsAgent(strands.Agent(model=model, callback_handler=None), name="test")
        events = await collect(adapter, run_input(messages=history_with_rejection, tools=[ui_tool]))
        assert events[-1].type == EventType.RUN_FINISHED
        assert EventType.RUN_ERROR not in [e.type for e in events]
        assert model.calls == 1
        [sent] = model.seen_messages
        assert [m["role"] for m in sent] == ["user", "assistant", "user"]
        assert "pick_city failed: user declined" in sent[-1]["content"][0]["text"]

        # Control: genuinely unanswered call followed by assistant text still finishes without calling the model.
        control_model = ScriptedModel(lambda *_: "unused")
        control_adapter = StrandsAgent(
            strands.Agent(model=control_model, callback_handler=None), name="test"
        )
        control_events = await collect(
            control_adapter,
            run_input(messages=history_with_rejection[:-1], tools=[ui_tool]),
        )
        assert control_events[-1].type == EventType.RUN_FINISHED
        assert control_model.calls == 0

    @pytest.mark.asyncio
    async def test_late_backend_confirmation_is_preserved_without_retrying_tool(self):
        import json

        import strands
        from ag_ui_strands import StrandsAgent
        from tests.scripted_model import ScriptedModel, collect, run_input

        executed: list[str] = []

        @strands.tool
        def save_order(order_id: str = "1") -> str:
            """Save an order."""
            executed.append(order_id)
            return "saved"

        def retry_when_missing(_model, messages):
            if "saved" in json.dumps(messages):
                return "order already saved"
            return ("save_order", {"order_id": "1"})

        history = [
            UserMessage(id="u1", content="save my order"),
            AssistantMessage(id="a1", tool_calls=[_tool_call("x", "save_order")]),
            AssistantMessage(id="a2", content="working on it"),
            ToolMessage(id="t1", tool_call_id="x", content="saved"),
            UserMessage(id="u2", content="continue"),
        ]
        model = ScriptedModel(retry_when_missing)
        adapter = StrandsAgent(
            strands.Agent(model=model, tools=[save_order], callback_handler=None),
            name="test",
        )
        events = await collect(adapter, run_input(messages=history))
        assert events[-1].type == EventType.RUN_FINISHED
        assert EventType.RUN_ERROR not in [e.type for e in events]
        assert executed == []
        assert model.calls == 1
        [sent] = model.seen_messages
        assert "save_order returned: saved" in sent[-1]["content"][0]["text"]

    @pytest.mark.asyncio
    async def test_pre_call_orphan_image_does_not_consume_late_image_url_slot(self, monkeypatch):
        import io
        from unittest.mock import Mock

        import strands
        from ag_ui.core import ImageInputContent, Tool
        from ag_ui.core.types import InputContentUrlSource
        from ag_ui_strands import StrandsAgent, StrandsAgentConfig, UrlFetchPolicy, utils
        from tests.media_helpers import png_bytes
        from tests.scripted_model import ScriptedModel, collect, run_input

        raw = png_bytes()
        opened_urls: list[str] = []

        def fake_open(url, *args, **kwargs):
            opened_urls.append(url)
            return io.BytesIO(raw)

        opened = Mock(side_effect=fake_open)
        monkeypatch.setattr(utils, "_validate_fetch_url", lambda *args, **kwargs: None)
        monkeypatch.setattr(utils, "_open_url", opened)
        orphan_url = InputContentUrlSource(
            value="https://example.org/orphan.png", mime_type="image/png"
        )
        valid_url = InputContentUrlSource(
            value="https://example.org/valid.png", mime_type="image/png"
        )
        history = [
            UserMessage(id="u1", content="pick"),
            ToolMessage(
                id="t_orphan",
                tool_call_id="x",
                content=[ImageInputContent(source=orphan_url)],
            ),
            AssistantMessage(id="a1", tool_calls=[_tool_call("x", "pick_image")]),
            AssistantMessage(id="a2", content="moving on"),
            ToolMessage(
                id="t_valid",
                tool_call_id="x",
                content=[ImageInputContent(source=valid_url)],
            ),
            UserMessage(id="u2", content="describe"),
        ]
        model = ScriptedModel(lambda *_: "ok")
        adapter = StrandsAgent(
            strands.Agent(model=model, callback_handler=None),
            name="test",
            config=StrandsAgentConfig(url_fetch_policy=UrlFetchPolicy(max_attachments=1)),
        )
        tool = Tool(name="pick_image", description="Pick an image", parameters={})
        events = await collect(adapter, run_input(messages=history, tools=[tool]))
        assert events[-1].type == EventType.RUN_FINISHED
        assert opened_urls == ["https://example.org/valid.png"]
        [sent] = model.seen_messages
        image = {"image": {"format": "png", "source": {"bytes": raw}}}
        assert [b for b in sent[-1]["content"] if "image" in b] == [image]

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
            AssistantMessage(id="a_moved_on", content="Moving on"),
            UserMessage(id="u2", content="Now current"),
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
        assert "Madrid" in sent2[2]["content"][0]["text"]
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

    @pytest.mark.asyncio
    @pytest.mark.parametrize("orphan_first", [True, False], ids=["before-call", "duplicate"])
    async def test_unowned_result_is_not_carried(self, orphan_first):
        import strands
        from ag_ui.core import Tool
        from ag_ui_strands import StrandsAgent
        from tests.scripted_model import ScriptedModel, collect, run_input

        call = AssistantMessage(id="a1", tool_calls=[_tool_call("x", "pick_city")])
        answer = ToolMessage(id="t1", tool_call_id="x", content="Lyon")
        stray = ToolMessage(id="t2", tool_call_id="x", content="Tokyo")
        history = [
            UserMessage(id="u1", content="pick"),
            *([stray, call, answer] if orphan_first else [call, answer, stray]),
            AssistantMessage(id="a2", content="done"),
            UserMessage(id="u2", content="continue"),
        ]
        model = ScriptedModel(lambda *_: "ok")
        adapter = StrandsAgent(strands.Agent(model=model, callback_handler=None), name="test")
        tool = Tool(name="pick_city", description="Pick a city", parameters={})
        events = await collect(adapter, run_input(messages=history, tools=[tool]))
        assert events[-1].type == EventType.RUN_FINISHED
        [sent] = model.seen_messages
        [result] = _tool_results(sent)
        assert result["content"] == [{"text": "Lyon"}]
        assert sent[-1]["content"] == [{"text": "continue"}]

    @pytest.mark.asyncio
    async def test_ambiguous_reused_id_retry_binds_first_post_retry_result_without_carrying_duplicate(self):
        import strands
        from ag_ui.core import Tool
        from ag_ui_strands import StrandsAgent
        from tests.scripted_model import ScriptedModel, collect, run_input

        history = [
            UserMessage(id="u1", content="pick"),
            AssistantMessage(id="a1", tool_calls=[_tool_call("x", "pick_city")]),
            UserMessage(id="u2", content="retry"),
            AssistantMessage(id="a2", tool_calls=[_tool_call("x", "pick_city")]),
            ToolMessage(id="t_old", tool_call_id="x", content="old_answer"),
            ToolMessage(id="t_new", tool_call_id="x", content="new_answer"),
            AssistantMessage(id="a3", content="recorded"),
            UserMessage(id="u3", content="continue"),
        ]
        model = ScriptedModel(lambda *_: "ok")
        adapter = StrandsAgent(strands.Agent(model=model, callback_handler=None), name="test")
        tool = Tool(name="pick_city", description="Pick a city", parameters={})
        events = await collect(adapter, run_input(messages=history, tools=[tool]))
        assert events[-1].type == EventType.RUN_FINISHED
        [sent] = model.seen_messages
        assert _tool_use_ids(sent) == ["x"]
        [result] = _tool_results(sent)
        assert result["content"] == [{"text": "old_answer"}]
        assert sent[-1]["content"] == [{"text": "continue"}]

    def test_stripped_pure_unanswered_call_preserves_single_text_block_per_user_turn(self):
        import importlib.util
        import sys
        import types

        from tests.provider_binding import SPLITTING_FORMATTERS, assert_binds_cleanly

        history = _build_strands_history(
            [
                UserMessage(id="u1", content="Run step 99"),
                AssistantMessage(id="a1", content=None, tool_calls=[_tool_call("x", "record_step")]),
                UserMessage(id="u2", content="Stop, what is 2 + 2?"),
            ]
        )
        assert history == [
            {"role": "user", "content": [{"text": "Run step 99"}]},
            {"role": "user", "content": [{"text": "Stop, what is 2 + 2?"}]},
        ]
        # Non-palmyra-x5 Writer models (e.g. palmyra-x4) reject >1 text block in a single user turn.
        stubbed_writer = importlib.util.find_spec("writerai") is None
        try:
            if stubbed_writer:
                stub_mod = types.ModuleType("writerai")
                stub_mod.AsyncClient = object  # type: ignore[attr-defined]
                sys.modules["writerai"] = stub_mod
            from strands.models.writer import WriterModel

            writer_x4 = WriterModel.__new__(WriterModel)
            writer_x4.config = {"model_id": "palmyra-x4"}
            formatted = writer_x4._format_request_messages(history, None)
        finally:
            if stubbed_writer:
                sys.modules.pop("strands.models.writer", None)
                sys.modules.pop("writerai", None)
        assert [m["content"] for m in formatted] == ["Run step 99", "Stop, what is 2 + 2?"]
        for provider in SPLITTING_FORMATTERS:
            try:
                roles = provider.bind(list(history))
            except ImportError:
                continue
            assert roles == ["user", "user"]
            assert_binds_cleanly(provider, history)

    def test_wedged_user_text_preserves_splitting_adjacency_and_keeps_text_out_of_tool_result(self):
        from tests.provider_binding import (
            PROVIDER_FORMATTERS,
            SPLITTING_FORMATTERS,
            assert_binds_cleanly,
            bound_roles,
        )

        history = _build_strands_history(
            [
                UserMessage(id="u1", content="hi"),
                AssistantMessage(id="a1", tool_calls=[_tool_call("x", "lookup")]),
                UserMessage(id="u2", content="wait, interrupting"),
                ToolMessage(id="t1", tool_call_id="x", content="ok"),
            ]
        )
        by_name = {p.name: p for p in PROVIDER_FORMATTERS}
        assert bound_roles(by_name["openai"], history) == ["user", "assistant", "tool", "user"]
        for provider in SPLITTING_FORMATTERS:
            try:
                provider.bind(list(history))
            except ImportError:
                continue
            assert_binds_cleanly(provider, history)
        # Keep wedged user text in chronological order after toolResult; general
        # user(toolResult) -> user(text) repair for one-to-one formatters remains
        # deferred per ARCHITECTURE.md.
        assert bound_roles(by_name["bedrock"], history) == ["user", "assistant", "user", "user"]
        assert history[-1] == {"role": "user", "content": [{"text": "wait, interrupting"}]}
