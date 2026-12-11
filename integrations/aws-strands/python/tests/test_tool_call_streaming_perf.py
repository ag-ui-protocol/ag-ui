"""Regression tests for issue #3619: deferring tool-call state persistence."""

from __future__ import annotations

from copy import deepcopy
import json
from unittest.mock import MagicMock, patch

import pytest
from ag_ui.core import EventType, RunAgentInput, Tool, UserMessage
from strands.tools.registry import ToolRegistry

from ag_ui_strands.agent import StrandsAgent
from ag_ui_strands.config import StrandsAgentConfig, ToolBehavior
from ag_ui_strands.session_reconcile import AG_UI_TOOL_CALL_MAP_STATE_KEY


class _TrackingState:
    def __init__(self, initial: dict | None = None) -> None:
        self._data: dict = dict(initial or {})
        self.get_keys: list[str | None] = []
        self.set_keys: list[str] = []

    def get(self, key: str | None = None):
        self.get_keys.append(key)
        if key is None:
            return deepcopy(self._data)
        return deepcopy(self._data.get(key))

    def set(self, key: str, value) -> None:
        self.set_keys.append(key)
        self._data[key] = deepcopy(value)


def _template_agent() -> MagicMock:
    mock = MagicMock()
    mock.model = MagicMock()
    mock.system_prompt = "You are helpful"
    mock.tool_registry.registry = {}
    mock.record_direct_tool_call = True
    return mock


def _build_agent(
    thread_id: str,
    stream_events: list,
    state: _TrackingState,
    config: StrandsAgentConfig | None = None,
) -> StrandsAgent:
    agent = StrandsAgent(
        _template_agent(),
        name="perf-test-agent",
        config=config or StrandsAgentConfig(),
    )
    mock_inner = MagicMock()
    mock_inner.tool_registry = ToolRegistry()
    mock_inner.session_manager = None
    mock_inner.state = state

    async def _stream(_msg):
        for event in stream_events:
            yield event

    mock_inner.stream_async = _stream
    agent._agents_by_thread[thread_id] = mock_inner
    return agent


def _run_input(thread_id: str, tools: list[Tool] | None = None) -> RunAgentInput:
    return RunAgentInput(
        thread_id=thread_id,
        run_id="run-3619",
        state={},
        messages=[UserMessage(id="u-1", content="hello")],
        tools=tools or [],
        context=[],
        forwarded_props={},
    )


@pytest.mark.asyncio
async def test_current_tool_use_defers_json_parse_and_state_set_until_block_stop() -> None:
    payload = '{"query": "strands", "limit": 5}'
    prefixes = [payload[:i] for i in range(1, len(payload) + 1, 3)]
    if prefixes[-1] != payload:
        prefixes.append(payload)

    stream_events = [
        {
            "current_tool_use": {
                "name": "search_docs",
                "toolUseId": "call-new",
                "input": prefix,
            }
        }
        for prefix in prefixes
    ] + [
        {"event": {"contentBlockStop": {}}},
        {"result": {}},
    ]

    prior_map = {
        "call-old": {
            "name": "other_tool",
            "args": '{"x": 1}',
            "input": {"x": 1},
            "strands_tool_id": "call-old",
        }
    }
    state = _TrackingState({AG_UI_TOOL_CALL_MAP_STATE_KEY: prior_map})
    agent = _build_agent(
        "thread-perf-1",
        stream_events,
        state,
        config=StrandsAgentConfig(emit_messages_snapshot=False),
    )

    with patch("ag_ui_strands.agent.json.loads", wraps=json.loads) as loads_spy:
        events = [
            event
            async for event in agent.run(
                _run_input(
                    "thread-perf-1",
                    tools=[Tool(name="search_docs", description="search", parameters={})],
                )
            )
        ]

    # Pre-existing read once at startup; zero per-chunk reads or writes during streaming.
    assert state.get_keys.count(AG_UI_TOOL_CALL_MAP_STATE_KEY) == 1
    assert state.set_keys.count(AG_UI_TOOL_CALL_MAP_STATE_KEY) == 1
    assert sum(1 for call in loads_spy.call_args_list if call.args[0] == payload) == 1
    assert loads_spy.call_count == 1

    starts = [e for e in events if e.type == EventType.TOOL_CALL_START]
    args = [e for e in events if e.type == EventType.TOOL_CALL_ARGS]
    ends = [e for e in events if e.type == EventType.TOOL_CALL_END]
    assert len(starts) == 1
    assert len(ends) == 1
    assert "".join(e.delta for e in args) == payload

    persisted = state.get(AG_UI_TOOL_CALL_MAP_STATE_KEY)
    assert "call-old" in persisted
    assert persisted["call-new"] == {
        "name": "search_docs",
        "args": '{"query":"strands","limit":5}',
        "input": {"query": "strands", "limit": 5},
        "strands_tool_id": "call-new",
    }


@pytest.mark.asyncio
async def test_synthetic_stream_without_block_stop_flushes_at_exit() -> None:
    stream_events = [
        {
            "current_tool_use": {
                "name": "confirm",
                "toolUseId": "call-no-stop",
                "input": '{"ok": true}',
            }
        }
    ]
    state = _TrackingState()
    agent = _build_agent(
        "thread-perf-2",
        stream_events,
        state,
        config=StrandsAgentConfig(emit_messages_snapshot=False),
    )

    _ = [event async for event in agent.run(_run_input("thread-perf-2"))]

    assert state.set_keys.count(AG_UI_TOOL_CALL_MAP_STATE_KEY) == 1
    assert state.get(AG_UI_TOOL_CALL_MAP_STATE_KEY)["call-no-stop"]["input"] == {
        "ok": True
    }


@pytest.mark.asyncio
async def test_synthetic_stream_with_tool_result_and_no_block_stop_materializes_and_skips_persist() -> None:
    seen_contexts = []

    def _state_from_result(ctx):
        seen_contexts.append(ctx)
        return {"seen": ctx.tool_input["x"]}

    stream_events = [
        {
            "current_tool_use": {
                "name": "calc",
                "toolUseId": "call-res",
                "input": '{"x": 42}',
            }
        },
        {
            "message": {
                "role": "user",
                "content": [
                    {
                        "toolResult": {
                            "toolUseId": "call-res",
                            "status": "success",
                            "content": [{"text": "42"}],
                        }
                    }
                ],
            }
        },
    ]
    state = _TrackingState()
    agent = _build_agent(
        "thread-perf-3",
        stream_events,
        state,
        config=StrandsAgentConfig(
            emit_messages_snapshot=False,
            tool_behaviors={"calc": ToolBehavior(state_from_result=_state_from_result)},
        ),
    )

    events = [event async for event in agent.run(_run_input("thread-perf-3"))]

    assert len(seen_contexts) == 1
    assert seen_contexts[0].tool_input == {"x": 42}
    assert seen_contexts[0].args_str == '{"x":42}'
    assert any(
        e.type == EventType.STATE_SNAPSHOT and e.snapshot == {"seen": 42}
        for e in events
    )
    assert state.set_keys.count(AG_UI_TOOL_CALL_MAP_STATE_KEY) == 0
