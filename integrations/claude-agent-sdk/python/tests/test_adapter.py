"""Tests for ClaudeAgentAdapter event translation and option building.

The adapter's job is to translate a Claude Agent SDK message stream into the
AG-UI protocol event sequence. We drive ``_stream_claude_sdk`` directly with a
fake stream of SDK ``StreamEvent`` / message objects, so no LLM call is made.

We also test ``run()`` error handling by injecting a fake SessionWorker, and
``build_options`` merging behavior.
"""

import asyncio
import json
import os
import stat
import tempfile
from pathlib import Path

import pytest

from ag_ui.core import PROTOCOL_VERSION, Context, EventType, RunAgentInput
from ag_ui_claude_sdk import prompt_files
from ag_ui_claude_sdk.session import SessionWorker
from ag_ui_claude_sdk.adapter import ClaudeAgentAdapter
from ag_ui_claude_sdk.config import STATE_MANAGEMENT_TOOL_FULL_NAME, AG_UI_MCP_SERVER_NAME

from ag_ui_claude_sdk.utils import extract_tool_names

from ag_ui_claude_sdk.handlers import SUBAGENT_TASK_ACTIVITY_TYPE

from claude_agent_sdk import AssistantMessage, ToolUseBlock, ToolResultBlock, UserMessage

from .conftest import stream_event, aiter


def _patch_of(event):
    """An ACTIVITY_DELTA's patch as plain dicts. ag-ui-protocol 1.0 validates
    each operation into a typed model; this is the shape it goes out on the
    wire as."""
    return [op.model_dump(by_alias=True) for op in event.patch]


def _types(events):
    return [e.type for e in events]


async def _drive(adapter, stream_items, make_input, **input_kwargs):
    """Run _stream_claude_sdk over a fake message stream and collect events."""
    inp = make_input(**input_kwargs)
    frontend = set(extract_tool_names(inp.tools)) if inp.tools else set()
    # Seed per-thread state as run() would.
    adapter._per_thread_state[inp.thread_id] = inp.state
    events = []
    async for ev in adapter._stream_claude_sdk(
        aiter(stream_items), inp.thread_id, inp.run_id, inp, frontend
    ):
        events.append(ev)
    return events


class TestStreamTextMessage:
    @pytest.mark.asyncio
    async def test_streamed_text_produces_start_content_end(self, make_input):
        adapter = ClaudeAgentAdapter(name="t")
        stream = [
            stream_event({"type": "message_start"}),
            stream_event(
                {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "Hello "}}
            ),
            stream_event(
                {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "world"}}
            ),
            stream_event({"type": "message_stop"}),
        ]
        events = await _drive(adapter, stream, make_input)
        types = _types(events)
        assert EventType.TEXT_MESSAGE_START in types
        assert EventType.TEXT_MESSAGE_END in types
        contents = [e for e in events if e.type == EventType.TEXT_MESSAGE_CONTENT]
        assert "".join(c.delta for c in contents) == "Hello world"
        # START precedes content precedes END
        assert types.index(EventType.TEXT_MESSAGE_START) < types.index(EventType.TEXT_MESSAGE_END)

    @pytest.mark.asyncio
    async def test_messages_snapshot_emitted_at_end(self, make_input):
        adapter = ClaudeAgentAdapter(name="t")
        stream = [
            stream_event({"type": "message_start"}),
            stream_event(
                {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "Hi"}}
            ),
            stream_event({"type": "message_stop"}),
        ]
        events = await _drive(adapter, stream, make_input)
        snapshots = [e for e in events if e.type == EventType.MESSAGES_SNAPSHOT]
        assert len(snapshots) == 1
        assert any(getattr(m, "content", None) == "Hi" for m in snapshots[0].messages)


class TestResultMessageErrorHandling:
    """Regression tests for ag-ui-protocol/ag-ui#2145.

    An errored turn used to fold its failure text into MESSAGES_SNAPSHOT
    twice (once via the streamed text, once via the non-streaming
    AssistantMessage fallback minting a fresh, never-streamed id) with no
    RUN_ERROR signal at all.
    """

    @pytest.mark.asyncio
    async def test_errored_turn_emits_one_assistant_message(self, make_input):
        from claude_agent_sdk import AssistantMessage, ResultMessage
        from claude_agent_sdk.types import TextBlock

        adapter = ClaudeAgentAdapter(name="t")
        error_text = "API Error: 400 You have reached your specified API usage limits."
        stream = [
            # Streamed text: gets a real message id, upserted at message_stop.
            stream_event({"type": "message_start"}),
            stream_event(
                {"type": "content_block_delta", "delta": {"type": "text_delta", "text": error_text}}
            ),
            stream_event({"type": "message_stop"}),
            # SDK redelivers the same content as a complete AssistantMessage
            # AFTER message_stop reset current_message_id to None — this used
            # to mint a second, never-streamed id for identical text.
            AssistantMessage(content=[TextBlock(text=error_text)], model="claude-x"),
            ResultMessage(
                subtype="error_during_execution",
                duration_ms=1,
                duration_api_ms=1,
                is_error=True,
                num_turns=1,
                session_id="thread-1",
                result=error_text,
            ),
        ]
        events = await _drive(adapter, stream, make_input)

        snapshots = [e for e in events if e.type == EventType.MESSAGES_SNAPSHOT]
        assert len(snapshots) == 1
        assistant_msgs = [
            m for m in snapshots[0].messages if getattr(m, "role", None) == "assistant"
        ]
        assert len(assistant_msgs) == 1, (
            f"expected exactly 1 assistant message on an errored turn, got "
            f"{len(assistant_msgs)}"
        )

        # Terminal events are owned by run(): the stream itself must NOT emit
        # RUN_ERROR (run() emits it in place of RUN_FINISHED).
        assert not any(e.type == EventType.RUN_ERROR for e in events)
        # The failure text is threaded to run() via the per-run result slot
        # (_drive never pops it, unlike run()'s finally).
        stored = adapter._per_run_result[("thread-1", "run-1")]
        assert stored["is_error"] is True
        assert stored["result"] == error_text

    @pytest.mark.asyncio
    async def test_successful_turn_unaffected(self, make_input):
        """The is_error gating must not touch normal, non-errored turns."""
        from claude_agent_sdk import ResultMessage

        adapter = ClaudeAgentAdapter(name="t")
        stream = [
            stream_event({"type": "message_start"}),
            stream_event(
                {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "Hi there"}}
            ),
            stream_event({"type": "message_stop"}),
            ResultMessage(
                subtype="success",
                duration_ms=1,
                duration_api_ms=1,
                is_error=False,
                num_turns=1,
                session_id="thread-1",
                result="Hi there",
            ),
        ]
        events = await _drive(adapter, stream, make_input)

        snapshots = [e for e in events if e.type == EventType.MESSAGES_SNAPSHOT]
        assert len(snapshots) == 1
        assistant_msgs = [
            m for m in snapshots[0].messages if getattr(m, "role", None) == "assistant"
        ]
        assert len(assistant_msgs) == 1
        assert assistant_msgs[0].content == "Hi there"
        assert not any(e.type == EventType.RUN_ERROR for e in events)
        # The failure-text slot is error-only: a success turn must not grow a
        # "result" key, or it would leak into RunFinishedEvent.result.
        assert "result" not in adapter._per_run_result[("thread-1", "run-1")]

    @pytest.mark.asyncio
    async def test_run_replaces_run_finished_with_run_error_on_api_error(
        self, make_input, monkeypatch
    ):
        """Terminal events are owned by run(): an errored turn must end in
        exactly one RUN_ERROR *in place of* RUN_FINISHED (verifyEvents rejects
        anything after RUN_ERROR), mirroring TestRunErrorPath."""
        from claude_agent_sdk import AssistantMessage, ResultMessage
        from claude_agent_sdk.types import TextBlock

        error_text = "API Error: 400 You have reached your specified API usage limits."
        result_msg = ResultMessage(
            subtype="error_during_execution",
            duration_ms=1,
            duration_api_ms=1,
            is_error=True,
            num_turns=1,
            session_id="thread-1",
            result=error_text,
        )
        # Newer SDKs add api_error_status to ResultMessage; the installed
        # version predates it, so attach dynamically (plain dataclass, no
        # slots) to exercise the best-effort code threading.
        result_msg.api_error_status = 400

        stream = [
            stream_event({"type": "message_start"}),
            stream_event(
                {"type": "content_block_delta", "delta": {"type": "text_delta", "text": error_text}}
            ),
            stream_event({"type": "message_stop"}),
            AssistantMessage(content=[TextBlock(text=error_text)], model="claude-x"),
            result_msg,
        ]

        class _FakeStreamingWorker:
            """SessionWorker stand-in that streams the canned errored turn."""

            def __init__(self, *args, **kwargs):
                pass

            async def start(self):
                pass

            def is_alive(self):
                return True

            def query(self, prompt, session_id="default"):
                async def _gen():
                    for m in stream:
                        yield m

                return _gen()

            async def stop(self):
                pass

        adapter = ClaudeAgentAdapter(name="t")
        monkeypatch.setattr("ag_ui_claude_sdk.adapter.SessionWorker", _FakeStreamingWorker)
        inp = make_input(messages=[{"id": "1", "role": "user", "content": "hi"}])
        events = [e async for e in adapter.run(inp)]
        types = _types(events)

        assert EventType.RUN_STARTED in types
        assert types.count(EventType.RUN_ERROR) == 1
        assert EventType.RUN_FINISHED not in types
        assert types[-1] == EventType.RUN_ERROR  # nothing may follow RUN_ERROR
        err = events[-1]
        assert err.message == error_text
        assert err.code == "400"

        snapshots = [e for e in events if e.type == EventType.MESSAGES_SNAPSHOT]
        assert len(snapshots) == 1
        assistant_msgs = [
            m for m in snapshots[0].messages if getattr(m, "role", None) == "assistant"
        ]
        assert len(assistant_msgs) == 1

        # The stream completed cleanly (unlike the exception paths), so the
        # healthy worker/session must NOT be evicted.
        assert "thread-1" in adapter._workers


class TestStreamToolCall:
    @pytest.mark.asyncio
    async def test_backend_tool_call_sequence(self, make_input):
        adapter = ClaudeAgentAdapter(name="t")
        stream = [
            stream_event({"type": "message_start"}),
            stream_event(
                {
                    "type": "content_block_start",
                    "content_block": {"type": "tool_use", "id": "tc1", "name": "mcp__srv__lookup"},
                }
            ),
            stream_event(
                {
                    "type": "content_block_delta",
                    "delta": {"type": "input_json_delta", "partial_json": '{"q":"x"}'},
                }
            ),
            stream_event({"type": "content_block_stop"}),
            stream_event({"type": "message_stop"}),
        ]
        events = await _drive(adapter, stream, make_input)
        types = _types(events)
        assert EventType.TOOL_CALL_START in types
        assert EventType.TOOL_CALL_ARGS in types
        assert EventType.TOOL_CALL_END in types
        start = next(e for e in events if e.type == EventType.TOOL_CALL_START)
        assert start.tool_call_name == "mcp__srv__lookup"  # native name retained
        # exactly one END for the one tool call
        assert types.count(EventType.TOOL_CALL_END) == 1

    @pytest.mark.asyncio
    async def test_subagent_tool_call_gets_parent_message_id(self, make_input):
        # A complete AssistantMessage, not a StreamEvent, is how a subagent's
        # own turn arrives — this hits the fallback branch (#2118).
        adapter = ClaudeAgentAdapter(name="t")
        subagent_message = AssistantMessage(
            content=[ToolUseBlock(id="tc-subagent-1", name="mcp__ui__render_ui", input={})],
            model="claude-haiku-4-5",
            parent_tool_use_id="tc-agent-call",
        )
        events = await _drive(adapter, [subagent_message], make_input)
        types = _types(events)
        assert EventType.TOOL_CALL_START in types
        start = next(e for e in events if e.type == EventType.TOOL_CALL_START)
        assert start.tool_call_name == "mcp__ui__render_ui"  # native name retained
        assert start.parent_message_id is not None
        assert start.parent_message_id != "tc-agent-call"  # not the SDK's parent_tool_use_id

        # The id must also be the one reported in the run's MESSAGES_SNAPSHOT,
        # i.e. it's a real, stable message id, not an arbitrary placeholder.
        snapshot = next(e for e in events if e.type == EventType.MESSAGES_SNAPSHOT)
        assert any(getattr(m, "id", None) == start.parent_message_id for m in snapshot.messages)

    @pytest.mark.asyncio
    async def test_frontend_tool_does_not_drop_later_sdk_events(self, make_input):
        adapter = ClaudeAgentAdapter(name="t")
        # Register a frontend tool named "confirm"
        tools = [{"name": "confirm", "description": "", "parameters": {}}]
        stream = [
            stream_event({"type": "message_start"}),
            stream_event(
                {
                    "type": "content_block_start",
                    "content_block": {"type": "tool_use", "id": "tc1", "name": "mcp__ag_ui__confirm"},
                }
            ),
            stream_event(
                {
                    "type": "content_block_delta",
                    "delta": {"type": "input_json_delta", "partial_json": "{}"},
                }
            ),
            stream_event({"type": "content_block_stop"}),
            # Continue reading: the durable deferred ResultMessage arrives after this block.
            stream_event(
                {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "AFTER"}}
            ),
        ]
        events = await _drive(adapter, stream, make_input, tools=tools)
        # Later SDK events must remain visible until the SDK stops.
        contents = [e for e in events if e.type == EventType.TEXT_MESSAGE_CONTENT]
        assert any(c.delta == "AFTER" for c in contents)
        assert EventType.TOOL_CALL_END in _types(events)

    @pytest.mark.asyncio
    async def test_state_update_after_frontend_tool_in_same_turn(self, make_input):
        # The model calls a frontend tool, then ag_ui_update_state, in one
        # turn. The frontend call must not end the stream before the state
        # update reaches the UI.
        adapter = ClaudeAgentAdapter(name="t")
        tools = [{"name": "enableAppMode", "description": "", "parameters": {}}]

        def tool_call(call_id, name, args):
            return [
                stream_event({"type": "content_block_start", "content_block": {"type": "tool_use", "id": call_id, "name": name}}),
                stream_event({"type": "content_block_delta", "delta": {"type": "input_json_delta", "partial_json": args}}),
                stream_event({"type": "content_block_stop"}),
            ]

        stream = [
            stream_event({"type": "message_start"}),
            *tool_call("fe1", "mcp__ag_ui__enableAppMode", "{}"),
            *tool_call("st1", STATE_MANAGEMENT_TOOL_FULL_NAME, '{"state_updates": {"appMode": true}}'),
            stream_event({"type": "message_stop"}),
        ]
        events = await _drive(adapter, stream, make_input, tools=tools, state={"appMode": False})
        types = _types(events)
        snapshot = next(e for e in events if e.type == EventType.STATE_SNAPSHOT)
        assert snapshot.snapshot == {"appMode": True}
        frontend_start = next(i for i, e in enumerate(events) if e.type == EventType.TOOL_CALL_START and e.tool_call_id == "fe1")
        assert frontend_start < types.index(EventType.STATE_SNAPSHOT)


class TestStreamStateMerge:
    # ── Item 1: state merge when prior thread state is None ──
    @pytest.mark.asyncio
    async def test_state_update_with_none_prior_merges_onto_empty(self, make_input):
        # When no prior state exists (None) and the update is a dict, the result
        # must be the dict itself (merge onto empty), and a STATE_SNAPSHOT must
        # be emitted — NOT silently treated as a non-dict replace that skips the
        # change check.
        adapter = ClaudeAgentAdapter(name="t")
        stream = [
            stream_event({"type": "message_start"}),
            stream_event(
                {
                    "type": "content_block_start",
                    "content_block": {
                        "type": "tool_use",
                        "id": "tc1",
                        "name": STATE_MANAGEMENT_TOOL_FULL_NAME,
                    },
                }
            ),
            stream_event(
                {
                    "type": "content_block_delta",
                    "delta": {
                        "type": "input_json_delta",
                        "partial_json": '{"state_updates": {"count": 5}}',
                    },
                }
            ),
            stream_event({"type": "content_block_stop"}),
            stream_event({"type": "message_stop"}),
        ]
        # state=None seeds _per_thread_state[thread] = None
        events = await _drive(adapter, stream, make_input, state=None)
        snaps = [e for e in events if e.type == EventType.STATE_SNAPSHOT]
        assert len(snaps) == 1
        assert snaps[0].snapshot == {"count": 5}
        assert adapter._per_thread_state["thread-1"] == {"count": 5}


class TestStreamReasoning:
    @pytest.mark.asyncio
    async def test_thinking_block_emits_reasoning_events(self, make_input):
        adapter = ClaudeAgentAdapter(name="t")
        stream = [
            stream_event({"type": "message_start"}),
            stream_event(
                {"type": "content_block_start", "content_block": {"type": "thinking"}}
            ),
            stream_event(
                {"type": "content_block_delta", "delta": {"type": "thinking_delta", "thinking": "hmm"}}
            ),
            stream_event(
                {"type": "content_block_delta", "delta": {"type": "signature_delta", "signature": "sig"}}
            ),
            stream_event({"type": "content_block_stop"}),
            stream_event({"type": "message_stop"}),
        ]
        events = await _drive(adapter, stream, make_input)
        types = _types(events)
        assert EventType.REASONING_START in types
        assert EventType.REASONING_MESSAGE_START in types
        assert EventType.REASONING_MESSAGE_CONTENT in types
        assert EventType.REASONING_END in types
        # signature was accumulated -> encrypted value emitted
        assert EventType.REASONING_ENCRYPTED_VALUE in types
        enc = next(e for e in events if e.type == EventType.REASONING_ENCRYPTED_VALUE)
        assert enc.encrypted_value == "sig"
        # The encrypted value must be tied to the reasoning block it belongs to,
        # not to the enclosing assistant message id.
        rstart = next(e for e in events if e.type == EventType.REASONING_START)
        assert enc.entity_id == rstart.message_id

    # ── Item 2: signature must not clobber across multiple thinking blocks ──
    @pytest.mark.asyncio
    async def test_two_thinking_blocks_each_emit_their_own_signature(self, make_input):
        # Two thinking blocks in ONE message, each with its own signature. Each
        # block's encrypted value must carry that block's signature, tied to
        # that block's reasoning id. The old code reset accumulated_signature on
        # the first block's stop but emitted with the message id, so a later
        # block's signature attached to the wrong entity / got dropped.
        adapter = ClaudeAgentAdapter(name="t")
        stream = [
            stream_event({"type": "message_start"}),
            # Block 1
            stream_event({"type": "content_block_start", "content_block": {"type": "thinking"}}),
            stream_event(
                {"type": "content_block_delta", "delta": {"type": "thinking_delta", "thinking": "one"}}
            ),
            stream_event(
                {"type": "content_block_delta", "delta": {"type": "signature_delta", "signature": "SIG1"}}
            ),
            stream_event({"type": "content_block_stop"}),
            # Block 2
            stream_event({"type": "content_block_start", "content_block": {"type": "thinking"}}),
            stream_event(
                {"type": "content_block_delta", "delta": {"type": "thinking_delta", "thinking": "two"}}
            ),
            stream_event(
                {"type": "content_block_delta", "delta": {"type": "signature_delta", "signature": "SIG2"}}
            ),
            stream_event({"type": "content_block_stop"}),
            stream_event({"type": "message_stop"}),
        ]
        events = await _drive(adapter, stream, make_input)
        encs = [e for e in events if e.type == EventType.REASONING_ENCRYPTED_VALUE]
        rstarts = [e for e in events if e.type == EventType.REASONING_START]
        assert len(rstarts) == 2
        # Exactly two signatures, one per block, no clobber.
        assert len(encs) == 2
        sigs = {e.encrypted_value for e in encs}
        assert sigs == {"SIG1", "SIG2"}
        # Each encrypted value is tied to a distinct reasoning block entity.
        entity_ids = {e.entity_id for e in encs}
        assert entity_ids == {r.message_id for r in rstarts}
        # And the pairing is correct: SIG1 -> block 1, SIG2 -> block 2.
        by_entity = {e.entity_id: e.encrypted_value for e in encs}
        assert by_entity[rstarts[0].message_id] == "SIG1"
        assert by_entity[rstarts[1].message_id] == "SIG2"


class TestStreamCleanup:
    @pytest.mark.asyncio
    async def test_hanging_tool_call_closed_on_stream_end(self, make_input):
        adapter = ClaudeAgentAdapter(name="t")
        # tool_use opened but stream ends without content_block_stop
        stream = [
            stream_event({"type": "message_start"}),
            stream_event(
                {
                    "type": "content_block_start",
                    "content_block": {"type": "tool_use", "id": "tc1", "name": "lookup"},
                }
            ),
        ]
        events = await _drive(adapter, stream, make_input)
        # Cleanup must close the hanging tool call.
        assert EventType.TOOL_CALL_END in _types(events)


class TestBuildOptions:
    def test_dict_options_merged(self):
        adapter = ClaudeAgentAdapter(name="t", options={"model": "claude-x"})
        opts = adapter.build_options()
        assert opts.model == "claude-x"
        # include_partial_messages default applied
        assert opts.include_partial_messages is True

    def test_no_filesystem_settings_by_default(self):
        # claude-agent-sdk 0.2 loads ~/.claude and the working directory's
        # CLAUDE.md when setting_sources is unset; the adapter keeps runs
        # isolated unless the caller opts in.
        adapter = ClaudeAgentAdapter(name="t")
        opts = adapter.build_options()
        assert opts.setting_sources == []

    def test_setting_sources_from_caller_wins(self):
        adapter = ClaudeAgentAdapter(name="t", options={"setting_sources": ["project"]})
        opts = adapter.build_options()
        assert opts.setting_sources == ["project"]

    def test_api_key_stripped(self):
        # api_key must be popped from the merged kwargs before constructing
        # ClaudeAgentOptions (it is handled via env var, and the options
        # dataclass has no such field). Build must succeed (proving the pop
        # happened — otherwise ClaudeAgentOptions(**kwargs) would raise on the
        # unexpected api_key kwarg) and the secret must be absent from vars(opts).
        adapter = ClaudeAgentAdapter(name="t", options={"api_key": "secret", "model": "m"})
        opts = adapter.build_options()
        opts_vars = vars(opts)
        assert "api_key" not in opts_vars
        assert "secret" not in opts_vars.values()
        # The non-secret kwargs still flow through.
        assert opts.model == "m"

    def test_state_adds_state_management_tool(self, make_input):
        adapter = ClaudeAgentAdapter(name="t")
        inp = make_input(state={"count": 1})
        opts = adapter.build_options(inp)
        assert STATE_MANAGEMENT_TOOL_FULL_NAME in (opts.allowed_tools or [])
        assert AG_UI_MCP_SERVER_NAME in (opts.mcp_servers or {})

    def test_state_addendum_appended_to_system_prompt(self, make_input):
        adapter = ClaudeAgentAdapter(name="t", options={"system_prompt": "BASE"})
        inp = make_input(state={"count": 1})
        opts = adapter.build_options(inp)
        assert opts.system_prompt.startswith("BASE")
        assert "Current Shared State" in opts.system_prompt

    def test_context_appended_to_preset_system_prompt(self, make_input):
        # A preset prompt must stay a preset: the context goes in its append,
        # not into a string that also holds the preset's own settings as text.
        adapter = ClaudeAgentAdapter(
            name="t", options={"system_prompt": {"type": "preset", "preset": "claude_code"}}
        )
        inp = make_input(context=[Context(description="Person", value="Ada")])
        opts = adapter.build_options(inp)
        assert opts.system_prompt["type"] == "preset"
        assert opts.system_prompt["preset"] == "claude_code"
        assert "- Person: Ada" in opts.system_prompt["append"]

    def test_context_appended_to_custom_system_prompt(self, make_input):
        adapter = ClaudeAgentAdapter(
            name="t", options={"system_prompt": {"type": "custom", "prompt": "BASE"}}
        )
        inp = make_input(context=[Context(description="Person", value="Ada")])
        opts = adapter.build_options(inp)
        assert opts.system_prompt["type"] == "custom"
        assert opts.system_prompt["prompt"].startswith("BASE")
        assert "- Person: Ada" in opts.system_prompt["prompt"]

    def test_context_appended_to_file_system_prompt(self, make_input, tmp_path):
        (tmp_path / "prompt.md").write_text("FROM FILE", encoding="utf-8")
        adapter = ClaudeAgentAdapter(
            name="t",
            options={"cwd": str(tmp_path), "system_prompt": {"type": "file", "path": "prompt.md"}},
        )
        inp = make_input(context=[Context(description="Person", value="Ada")])
        opts = adapter.build_options(inp)
        # Still a file, so a long prompt never becomes one command-line argument.
        assert opts.system_prompt["type"] == "file"
        written = opts.system_prompt["path"]
        assert os.path.isabs(written)
        assert written != str(tmp_path / "prompt.md")
        text = Path(written).read_text(encoding="utf-8")
        assert text.startswith("FROM FILE")
        assert "- Person: Ada" in text
        assert "'type'" not in text
        assert (tmp_path / "prompt.md").read_text(encoding="utf-8") == "FROM FILE"
        prompt_files.release(opts)
        assert not os.path.exists(written)

    def test_caller_prompt_file_is_never_released(self, tmp_path):
        source = tmp_path / "prompt.md"
        source.write_text("MINE", encoding="utf-8")
        adapter = ClaudeAgentAdapter(name="t", options={"system_prompt": {"type": "file", "path": str(source)}})
        opts = adapter.build_options()
        prompt_files.release(opts)
        assert source.read_text(encoding="utf-8") == "MINE"

    def test_state_appended_to_preset_keeps_callers_append(self, make_input):
        adapter = ClaudeAgentAdapter(
            name="t",
            options={"system_prompt": {"type": "preset", "preset": "claude_code", "append": "CALLER TEXT"}},
        )
        opts = adapter.build_options(make_input(state={"count": 1}))
        assert opts.system_prompt["type"] == "preset"
        assert opts.system_prompt["preset"] == "claude_code"
        assert opts.system_prompt["append"].startswith("CALLER TEXT")
        assert "Current Shared State" in opts.system_prompt["append"]


def _prompt_dir_files():
    directory = prompt_files._directory
    return set(os.listdir(directory)) if directory and os.path.isdir(directory) else set()


class TestPromptFileAccess:
    """Only the identity the CLI runs as can read the adapter's prompt file."""

    def test_private_to_this_user_by_default(self):
        prompt = prompt_files.materialize("TEXT")
        try:
            assert stat.S_IMODE(os.stat(prompt["path"]).st_mode) == 0o600
            assert os.stat(prompt["path"]).st_uid == os.geteuid()
        finally:
            prompt_files.release_prompt(prompt)

    @staticmethod
    def _private_tempdir(tmp_path, monkeypatch):
        """A TMPDIR under a 0700 directory another user cannot enter."""
        private = tmp_path / "private"
        (private / "tmp").mkdir(parents=True)
        private.chmod(0o700)
        monkeypatch.setattr(tempfile, "tempdir", str(private / "tmp"))
        monkeypatch.setattr(prompt_files, "_shared_directory", None)
        return private

    def test_given_to_the_configured_cli_user(self, monkeypatch):
        other = os.geteuid() + 4242
        chowned = []
        monkeypatch.setattr(prompt_files.os, "fchown", lambda fd, uid, gid: chowned.append((uid, gid)))
        monkeypatch.setattr(prompt_files, "_shared_directory", None)
        prompt = prompt_files.materialize("TEXT", user=other)
        try:
            assert chowned == [(other, -1)]
            directory = os.path.dirname(prompt["path"])
            # The directory can be passed through but not listed; the file stays 0600.
            assert stat.S_IMODE(os.stat(directory).st_mode) == 0o711
            assert stat.S_IMODE(os.stat(prompt["path"]).st_mode) == 0o600
            # Every directory above it lets the CLI user through.
            assert prompt_files._traversable_by(directory, other)
            # The adapter's own files stay in their private directory.
            assert directory != prompt_files._prompt_directory()
        finally:
            prompt_files.release_prompt(prompt)

    def test_private_tempdir_is_skipped_for_another_user(self, tmp_path, monkeypatch):
        other = os.geteuid() + 4242
        private = self._private_tempdir(tmp_path, monkeypatch)
        monkeypatch.setattr(prompt_files.os, "fchown", lambda fd, uid, gid: None)
        prompt = prompt_files.materialize("TEXT", user=other)
        try:
            assert not prompt["path"].startswith(str(private))
            assert prompt_files._traversable_by(os.path.dirname(prompt["path"]), other)
            # The caller's private directory is left as it was.
            assert stat.S_IMODE(private.stat().st_mode) == 0o700
        finally:
            prompt_files.release_prompt(prompt)

    def test_no_reachable_root_is_an_error_naming_the_fix(self, tmp_path, monkeypatch):
        other = os.geteuid() + 4242
        self._private_tempdir(tmp_path, monkeypatch)
        monkeypatch.setattr(prompt_files, "_SHARED_ROOT_CANDIDATES", ())
        with pytest.raises(PermissionError, match="TMPDIR"):
            prompt_files.materialize("TEXT", user=other)

    def test_build_options_passes_the_cli_user(self, tmp_path, monkeypatch, make_input):
        (tmp_path / "prompt.md").write_text("FROM FILE", encoding="utf-8")
        seen = []
        real = prompt_files.materialize
        monkeypatch.setattr(prompt_files, "materialize", lambda text, user=None: (seen.append(user), real(text))[1])
        adapter = ClaudeAgentAdapter(name="t", options={
            "cwd": str(tmp_path), "user": "agent-runner",
            "system_prompt": {"type": "file", "path": "prompt.md"},
        })
        opts = adapter.build_options(make_input(context=[Context(description="Person", value="Ada")]))
        prompt_files.release(opts)
        assert seen == ["agent-runner"]

    def test_group_access_counts_only_the_groups_the_cli_inherits(self, monkeypatch):
        # The SDK changes only the child's UID; it keeps this process's groups.
        # A 0710 directory grouped to G lets the CLI in only when this process holds G.
        from types import SimpleNamespace

        cli_uid, group = 4242, 4343
        tree = {
            "/": SimpleNamespace(st_uid=0, st_gid=0, st_mode=stat.S_IFDIR | 0o755),
            "/grouped": SimpleNamespace(st_uid=0, st_gid=group, st_mode=stat.S_IFDIR | 0o710),
        }
        groups = [0]
        # Only prompt_files sees this filesystem; the rest of the process keeps the real os.
        fake_os = SimpleNamespace(
            stat=lambda p: tree[p], getegid=lambda: 0, getgroups=lambda: list(groups),
            path=SimpleNamespace(realpath=lambda p: p, dirname=os.path.dirname),
        )
        monkeypatch.setattr(prompt_files, "os", fake_os)
        assert not prompt_files._traversable_by("/grouped", cli_uid)
        groups.append(group)
        assert prompt_files._traversable_by("/grouped", cli_uid)

    def test_tempdir_symlink_under_a_private_parent_is_resolved(self, tmp_path, monkeypatch):
        other = os.geteuid() + 4242
        private = tmp_path / "private"
        private.mkdir()
        (private / "link").symlink_to("/tmp")
        private.chmod(0o700)
        monkeypatch.setattr(tempfile, "tempdir", str(private / "link"))
        monkeypatch.setattr(prompt_files, "_shared_directory", None)
        monkeypatch.setattr(prompt_files.os, "fchown", lambda fd, uid, gid: None)
        prompt = prompt_files.materialize("TEXT", user=other)
        try:
            assert not prompt["path"].startswith(str(private))
            assert prompt["path"].startswith(os.path.realpath("/tmp") + os.sep)
        finally:
            prompt_files.release_prompt(prompt)
            private.chmod(0o700)

    @staticmethod
    def _read_as_nobody(path):
        import pwd
        import subprocess

        nobody = pwd.getpwnam("nobody")
        return subprocess.run(["cat", path], user=nobody.pw_uid, capture_output=True, text=True).stdout

    @pytest.mark.skipif(not hasattr(os, "geteuid") or os.geteuid() != 0, reason="needs root to launch as another user")
    def test_another_user_reads_it_past_a_group_it_does_not_inherit(self, monkeypatch):
        import pwd
        import shutil

        # TMPDIR under a 0710 directory grouped to nobody's own group: nobody's
        # account is in it, but the CLI keeps the adapter's groups, so it can't
        # enter. Everything above it is open, so the group alone decides.
        base = tempfile.mkdtemp(dir=os.path.realpath("/tmp"))
        try:
            os.chmod(base, 0o755)
            grouped = os.path.join(base, "grouped")
            os.makedirs(os.path.join(grouped, "tmp"))
            nobody_gid = pwd.getpwnam("nobody").pw_gid
            if nobody_gid in {os.getegid(), *os.getgroups()}:
                pytest.skip("the test process already inherits nobody's primary group")
            os.chown(grouped, 0, nobody_gid)
            os.chmod(grouped, 0o710)
            monkeypatch.setattr(tempfile, "tempdir", os.path.join(grouped, "tmp"))
            monkeypatch.setattr(prompt_files, "_shared_directory", None)
            prompt = prompt_files.materialize("READABLE BY NOBODY", user="nobody")
            try:
                assert not prompt["path"].startswith(grouped)
                assert self._read_as_nobody(prompt["path"]) == "READABLE BY NOBODY"
            finally:
                prompt_files.release_prompt(prompt)
        finally:
            shutil.rmtree(base, ignore_errors=True)

    @pytest.mark.skipif(not hasattr(os, "geteuid") or os.geteuid() != 0, reason="needs root to launch as another user")
    def test_another_user_reads_it_through_a_tempdir_symlink(self, tmp_path, monkeypatch):
        private = tmp_path / "private"
        private.mkdir()
        (private / "link").symlink_to("/tmp")
        private.chmod(0o700)
        monkeypatch.setattr(tempfile, "tempdir", str(private / "link"))
        monkeypatch.setattr(prompt_files, "_shared_directory", None)
        prompt = prompt_files.materialize("READABLE BY NOBODY", user="nobody")
        try:
            assert self._read_as_nobody(prompt["path"]) == "READABLE BY NOBODY"
        finally:
            prompt_files.release_prompt(prompt)

    @pytest.mark.skipif(not hasattr(os, "geteuid") or os.geteuid() != 0, reason="needs root to launch as another user")
    def test_another_user_can_read_it(self, tmp_path, monkeypatch):
        import pwd
        import subprocess

        nobody = pwd.getpwnam("nobody")
        # TMPDIR under a directory nobody cannot enter, as with a private per-user temp dir.
        self._private_tempdir(tmp_path, monkeypatch)
        prompt = prompt_files.materialize("READABLE BY NOBODY", user="nobody")
        try:
            result = subprocess.run(["cat", prompt["path"]], user=nobody.pw_uid, capture_output=True, text=True)
            assert result.stdout == "READABLE BY NOBODY"
        finally:
            prompt_files.release_prompt(prompt)


class TestPromptFileLeftovers:
    def test_failed_write_leaves_no_file(self):
        before = _prompt_dir_files()
        with pytest.raises(UnicodeEncodeError):
            prompt_files.materialize("bad \ud800 text")
        assert _prompt_dir_files() == before

    def test_failed_options_construction_leaves_no_file(self, tmp_path, monkeypatch, make_input):
        import dataclasses

        import claude_agent_sdk

        @dataclasses.dataclass
        class Unbuildable(claude_agent_sdk.ClaudeAgentOptions):
            def __post_init__(self):
                raise ValueError("options rejected")

        monkeypatch.setattr(claude_agent_sdk, "ClaudeAgentOptions", Unbuildable)
        (tmp_path / "prompt.md").write_text("FROM FILE", encoding="utf-8")
        adapter = ClaudeAgentAdapter(name="t", options={
            "cwd": str(tmp_path), "system_prompt": {"type": "file", "path": "prompt.md"},
        })
        before = _prompt_dir_files()
        with pytest.raises(ValueError, match="options rejected"):
            adapter.build_options(make_input(context=[Context(description="Person", value="Ada")]))
        assert _prompt_dir_files() == before


class TestRunGuidanceKeepsPromptFiles:
    def test_guidance_goes_into_a_file_and_refreshes(self, tmp_path):
        source = tmp_path / "prompt.md"
        source.write_text("FROM FILE", encoding="utf-8")
        adapter = ClaudeAgentAdapter(name="t", run_guidance=True, options={
            "cwd": str(tmp_path), "system_prompt": {"type": "file", "path": "prompt.md"},
        })
        opts = adapter.build_options()
        ClaudeAgentAdapter._apply_run_guidance(opts, "GUIDANCE")
        try:
            assert opts.system_prompt["type"] == "file"
            text = Path(opts.system_prompt["path"]).read_text(encoding="utf-8")
            assert text.startswith("FROM FILE") and "GUIDANCE" in text
            assert opts.extra_args["system-prompt-snapshot"] == "off"
        finally:
            prompt_files.release(opts)
        assert source.read_text(encoding="utf-8") == "FROM FILE"

    def test_guidance_supersedes_the_file_build_options_wrote(self, tmp_path, make_input):
        (tmp_path / "prompt.md").write_text("FROM FILE", encoding="utf-8")
        adapter = ClaudeAgentAdapter(name="t", run_guidance=True, options={
            "cwd": str(tmp_path), "system_prompt": {"type": "file", "path": "prompt.md"},
        })
        opts = adapter.build_options(make_input(context=[Context(description="Person", value="Ada")]))
        first = opts.system_prompt["path"]
        ClaudeAgentAdapter._apply_run_guidance(opts, "GUIDANCE")
        try:
            assert not os.path.exists(first)
            text = Path(opts.system_prompt["path"]).read_text(encoding="utf-8")
            assert "- Person: Ada" in text and "GUIDANCE" in text
        finally:
            prompt_files.release(opts)

    def test_no_guidance_keeps_the_callers_file(self, tmp_path):
        adapter = ClaudeAgentAdapter(name="t", run_guidance=True, options={
            "cwd": str(tmp_path), "system_prompt": {"type": "file", "path": "prompt.md"},
        })
        opts = adapter.build_options()
        ClaudeAgentAdapter._apply_run_guidance(opts, "")
        assert opts.system_prompt == {"type": "file", "path": "prompt.md"}
        assert opts.extra_args["system-prompt-snapshot"] == "off"


class TestPromptFileLifecycle:
    """A prompt file the adapter wrote is removed when the worker that reads it ends."""

    @staticmethod
    def _written(tmp_path):
        (tmp_path / "prompt.md").write_text("FROM FILE", encoding="utf-8")
        adapter = ClaudeAgentAdapter(
            name="t",
            options={"cwd": str(tmp_path), "system_prompt": {"type": "file", "path": "prompt.md"}},
        )
        inp = RunAgentInput(thread_id="t", run_id="r", messages=[], tools=[], state=None,
                            context=[Context(description="Person", value="Ada")], forwarded_props={})
        opts = adapter.build_options(inp)
        assert os.path.exists(opts.system_prompt["path"])
        return opts

    @staticmethod
    def _client(monkeypatch, connect):
        import claude_agent_sdk

        class Client:
            def __init__(self, options):
                self.options = options

            async def connect(self):
                await connect()

            async def disconnect(self):
                pass

        monkeypatch.setattr(claude_agent_sdk, "ClaudeSDKClient", Client)

    @pytest.mark.asyncio
    async def test_removed_on_stop(self, tmp_path, monkeypatch):
        async def connect():
            pass

        self._client(monkeypatch, connect)
        opts = self._written(tmp_path)
        worker = SessionWorker("t", opts)
        await worker.start()
        assert os.path.exists(opts.system_prompt["path"])
        await worker.stop()
        assert not os.path.exists(opts.system_prompt["path"])

    @pytest.mark.asyncio
    async def test_removed_when_start_fails(self, tmp_path, monkeypatch):
        async def connect():
            raise RuntimeError("CLI did not start")

        self._client(monkeypatch, connect)
        opts = self._written(tmp_path)
        worker = SessionWorker("t", opts)
        await worker.start()
        await asyncio.wait({worker._task})
        assert not os.path.exists(opts.system_prompt["path"])

    @pytest.mark.asyncio
    async def test_removed_on_cancellation(self, tmp_path, monkeypatch):
        started = asyncio.Event()

        async def connect():
            started.set()
            await asyncio.Event().wait()

        self._client(monkeypatch, connect)
        opts = self._written(tmp_path)
        worker = SessionWorker("t", opts)
        await worker.start()
        await started.wait()
        worker._task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await worker._task
        assert not os.path.exists(opts.system_prompt["path"])

    # ── Item 6: forwarded prop that isn't a valid ClaudeAgentOptions kwarg ──
    def test_forwarded_prop_invalid_kwarg_does_not_crash(self, make_input):
        # `temperature` is whitelisted in ALLOWED_FORWARDED_PROPS but is NOT a
        # valid ClaudeAgentOptions field. Applying it must not raise a TypeError
        # from ClaudeAgentOptions(**kwargs); the invalid kwarg is dropped and a
        # valid one alongside it still flows through.
        adapter = ClaudeAgentAdapter(name="t")
        inp = make_input(forwarded_props={"temperature": 0.5, "model": "claude-x"})
        opts = adapter.build_options(inp)  # must not raise
        assert opts.model == "claude-x"
        assert not hasattr(opts, "temperature")

    def test_forwarded_prop_valid_kwarg_still_applied(self, make_input):
        adapter = ClaudeAgentAdapter(name="t")
        inp = make_input(forwarded_props={"max_turns": 3})
        opts = adapter.build_options(inp)
        assert opts.max_turns == 3


class _FakeFailingWorker:
    """A SessionWorker stand-in whose query raises immediately."""

    def __init__(self, *args, **kwargs):
        pass

    async def start(self):
        pass

    def query(self, prompt, session_id="default"):
        async def _gen():
            raise RuntimeError("boom")
            yield  # pragma: no cover

        return _gen()

    async def stop(self):
        pass


class _WorkerThatCannotBeMade:
    def __init__(self, *args, **kwargs):
        raise RuntimeError("worker could not be made")


class TestRunLockSurvivesPromptCleanup:
    @pytest.mark.asyncio
    async def test_failed_prompt_cleanup_still_releases_the_thread(self, make_input, monkeypatch):
        # The first run builds options it never hands to a worker, so run()
        # releases them itself; that release fails. The thread's next run must
        # still get the lock instead of waiting forever.
        adapter = ClaudeAgentAdapter(name="t")
        inp = make_input(messages=[{"id": "1", "role": "user", "content": "hi"}])

        def failing_release(options):
            raise RuntimeError("cleanup failed")

        monkeypatch.setattr("ag_ui_claude_sdk.adapter.SessionWorker", _WorkerThatCannotBeMade)
        monkeypatch.setattr(prompt_files, "release", failing_release)
        with pytest.raises(RuntimeError, match="cleanup failed"):
            [e async for e in adapter.run(inp)]

        monkeypatch.undo()
        monkeypatch.setattr("ag_ui_claude_sdk.adapter.SessionWorker", _FakeFailingWorker)

        async def second_run():
            return [e async for e in adapter.run(inp.model_copy(update={"run_id": "run-2"}))]

        events = await asyncio.wait_for(second_run(), timeout=5)
        assert EventType.RUN_STARTED in _types(events)


class TestRunErrorPath:
    @pytest.mark.asyncio
    async def test_run_emits_run_error_on_worker_failure(self, make_input, monkeypatch):
        adapter = ClaudeAgentAdapter(name="t")
        monkeypatch.setattr("ag_ui_claude_sdk.adapter.SessionWorker", _FakeFailingWorker)

        inp = make_input(messages=[{"id": "1", "role": "user", "content": "hi"}])
        events = [e async for e in adapter.run(inp)]
        types = _types(events)
        # RUN_STARTED then RUN_ERROR (not RUN_FINISHED)
        assert EventType.RUN_STARTED in types
        assert events[0].protocol_version == PROTOCOL_VERSION
        assert EventType.RUN_ERROR in types
        assert EventType.RUN_FINISHED not in types
        err = next(e for e in events if e.type == EventType.RUN_ERROR)
        assert "boom" in err.message

    @pytest.mark.asyncio
    async def test_error_path_cleans_all_three_dicts(self, make_input, monkeypatch):
        # The run() error path must evict the worker AND drop per-thread state
        # and per-run results, not just the worker + lock. Otherwise an errored
        # thread leaks _per_thread_state / _per_run_result forever.
        adapter = ClaudeAgentAdapter(name="t")
        monkeypatch.setattr("ag_ui_claude_sdk.adapter.SessionWorker", _FakeFailingWorker)

        inp = make_input(
            thread_id="leaky",
            state={"x": 1},
            messages=[{"id": "1", "role": "user", "content": "hi"}],
        )
        _ = [e async for e in adapter.run(inp)]
        assert "leaky" not in adapter._workers
        assert "leaky" not in adapter._state_locks
        assert "leaky" not in adapter._per_thread_state
        # No per-run result entry for the errored thread survives.
        assert not any(k[0] == "leaky" for k in adapter._per_run_result)

    @pytest.mark.asyncio
    async def test_input_error_preserves_live_session_worker(self, make_input, monkeypatch):
        class _ReusableWorker:
            def __init__(self, *args, **kwargs):
                self.query_count = 0
                self.stopped = False

            async def start(self):
                pass

            def is_alive(self):
                return True

            def query(self, prompt, session_id="default"):
                self.query_count += 1

                async def _gen():
                    return
                    yield  # pragma: no cover

                return _gen()

            async def stop(self):
                self.stopped = True

        adapter = ClaudeAgentAdapter(name="t")
        monkeypatch.setattr("ag_ui_claude_sdk.adapter.SessionWorker", _ReusableWorker)

        first = make_input(
            thread_id="live-session",
            run_id="run-1",
            messages=[{"id": "1", "role": "user", "content": "hello"}],
        )
        first_events = [event async for event in adapter.run(first)]
        worker = adapter._workers["live-session"]["worker"]
        assert EventType.RUN_FINISHED in _types(first_events)

        invalid = make_input(
            thread_id="live-session",
            run_id="run-2",
            messages=[
                {
                    "id": "2",
                    "role": "user",
                    "content": [
                        {"type": "text", "text": "look"},
                        {
                            "type": "image",
                            "source": {
                                "type": "data",
                                "value": "Ynl0ZXM=",
                                "mime_type": "image/tiff",
                            },
                        },
                    ],
                }
            ],
        )
        invalid_events = [event async for event in adapter.run(invalid)]

        assert _types(invalid_events) == [EventType.RUN_ERROR]
        assert "mime_type must be" in invalid_events[0].message
        assert adapter._workers["live-session"]["worker"] is worker
        assert worker.stopped is False
        assert worker.query_count == 1

        third = make_input(
            thread_id="live-session",
            run_id="run-3",
            messages=[{"id": "3", "role": "user", "content": "still there?"}],
        )
        third_events = [event async for event in adapter.run(third)]
        assert EventType.RUN_FINISHED in _types(third_events)
        assert adapter._workers["live-session"]["worker"] is worker
        assert worker.query_count == 2


class TestMultimodalQueryBoundary:
    @pytest.mark.asyncio
    async def test_worker_receives_structured_image_and_pdf_prompt(
        self, make_input, monkeypatch
    ):
        captured = {}

        class _CapturingWorker:
            def __init__(self, *args, **kwargs):
                pass

            async def start(self):
                pass

            def is_alive(self):
                return True

            def query(self, prompt, session_id="default"):
                captured["prompt"] = prompt
                captured["session_id"] = session_id

                async def _gen():
                    return
                    yield  # pragma: no cover

                return _gen()

            async def stop(self):
                pass

        adapter = ClaudeAgentAdapter(name="t")
        monkeypatch.setattr("ag_ui_claude_sdk.adapter.SessionWorker", _CapturingWorker)
        inp = make_input(
            thread_id="thread-media",
            messages=[
                {
                    "id": "1",
                    "role": "user",
                    "content": [
                        {"type": "text", "text": "look"},
                        {
                            "type": "image",
                            "source": {
                                "type": "data",
                                "value": "aW1hZ2U=",
                                "mime_type": "image/png",
                            },
                        },
                        {
                            "type": "document",
                            "source": {
                                "type": "data",
                                "value": "cGRm",
                                "mime_type": "application/pdf",
                            },
                        },
                    ],
                }
            ],
        )

        _ = [event async for event in adapter.run(inp)]
        sdk_messages = [message async for message in captured["prompt"]]

        assert captured["session_id"] == "thread-media"
        assert sdk_messages == [
            {
                "type": "user",
                "message": {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": "look"},
                        {
                            "type": "image",
                            "source": {
                                "type": "base64",
                                "media_type": "image/png",
                                "data": "aW1hZ2U=",
                            },
                        },
                        {
                            "type": "document",
                            "source": {
                                "type": "base64",
                                "media_type": "application/pdf",
                                "data": "cGRm",
                            },
                        },
                    ],
                },
                "parent_tool_use_id": None,
                "session_id": "thread-media",
            }
        ]

    @pytest.mark.asyncio
    async def test_worker_does_not_receive_empty_text_blocks(
        self, make_input, monkeypatch
    ):
        captured = {}

        class _CapturingWorker:
            def __init__(self, *args, **kwargs):
                pass

            async def start(self):
                pass

            def is_alive(self):
                return True

            def query(self, prompt, session_id="default"):
                captured["prompt"] = prompt

                async def _gen():
                    return
                    yield  # pragma: no cover

                return _gen()

            async def stop(self):
                pass

        adapter = ClaudeAgentAdapter(name="t")
        monkeypatch.setattr("ag_ui_claude_sdk.adapter.SessionWorker", _CapturingWorker)
        inp = make_input(
            messages=[
                {
                    "id": "1",
                    "role": "user",
                    "content": [
                        {"type": "text", "text": ""},
                        {"type": "text", "text": "   "},
                    ],
                }
            ]
        )

        events = [event async for event in adapter.run(inp)]

        assert captured["prompt"] == ""
        assert EventType.RUN_FINISHED in _types(events)


class _FakeAliveWorker:
    """A SessionWorker stand-in that stays alive and is never queried."""

    def __init__(self, *args, **kwargs):
        pass

    async def start(self):
        pass

    def is_alive(self):
        return True

    async def stop(self):
        pass


class _FakeDeadWorker:
    """A SessionWorker stand-in whose background task has died."""

    def __init__(self, *args, **kwargs):
        self.stopped = False

    async def start(self):
        pass

    def is_alive(self):
        return False

    def query(self, prompt, session_id="default"):
        async def _gen():
            # A dead worker can never serve a query; if reuse isn't guarded the
            # real worker would hang here forever. Make the test fail loudly.
            raise AssertionError("dead worker was reused for a query")
            yield  # pragma: no cover

        return _gen()

    async def stop(self):
        self.stopped = True


class TestEviction:
    @pytest.mark.asyncio
    async def test_lru_eviction_cleans_all_three_dicts(self):
        # LRU eviction must pop _per_thread_state and per-run results, not
        # just _workers + _state_locks. Cap at 1 worker, insert 2 idle entries.
        # Async so _evict_workers' asyncio.create_task has a running loop.
        import asyncio
        from datetime import datetime, timedelta

        adapter = ClaudeAgentAdapter(name="t", max_workers=1)
        for i, tid in enumerate(["old", "new"]):
            adapter._workers[tid] = {
                "worker": _FakeAliveWorker(),
                "last_used": datetime.now() + timedelta(seconds=i),
                "active": False,
            }
            adapter._state_locks[tid] = asyncio.Lock()
            adapter._per_thread_state[tid] = {"v": i}
            adapter._per_run_result[(tid, "r")] = {"r": i}

        adapter._evict_workers()

        # "old" (lowest last_used) is evicted; all per-thread state cleaned for it.
        assert "old" not in adapter._workers
        assert "old" not in adapter._state_locks
        assert "old" not in adapter._per_thread_state
        assert not any(k[0] == "old" for k in adapter._per_run_result)
        # "new" survives.
        assert "new" in adapter._workers
        assert any(k[0] == "new" for k in adapter._per_run_result)

    @pytest.mark.asyncio
    async def test_clear_session_cleans_all_three_dicts(self):
        import asyncio

        adapter = ClaudeAgentAdapter(name="t")
        adapter._workers["s"] = {"worker": _FakeAliveWorker(), "last_used": None, "active": False}
        adapter._state_locks["s"] = asyncio.Lock()
        adapter._per_thread_state["s"] = {"v": 1}
        adapter._per_run_result[("s", "r")] = {"r": 1}

        await adapter.clear_session("s")

        assert "s" not in adapter._workers
        assert "s" not in adapter._state_locks
        assert "s" not in adapter._per_thread_state
        assert not any(k[0] == "s" for k in adapter._per_run_result)


class _FakeSlowStopWorker:
    """A worker whose stop() yields control, so the eviction task is pending
    when _evict_workers returns — exercising the fire-and-forget GC hazard."""

    def __init__(self, *args, **kwargs):
        self.stopped = False

    async def start(self):
        pass

    def is_alive(self):
        return True

    async def stop(self):
        # Yield so the task is not synchronously complete.
        import asyncio
        await asyncio.sleep(0)
        self.stopped = True


class TestWorkerLifecycle:
    # ── Item 7(b): eviction stop tasks must not be GC-able before completion ──
    @pytest.mark.asyncio
    async def test_eviction_stop_tasks_are_retained_until_complete(self):
        import asyncio
        from datetime import datetime, timedelta

        adapter = ClaudeAgentAdapter(name="t", max_workers=1)
        for i, tid in enumerate(["old", "new"]):
            adapter._workers[tid] = {
                "worker": _FakeSlowStopWorker(),
                "last_used": datetime.now() + timedelta(seconds=i),
                "active": False,
            }

        evicted_worker = adapter._workers["old"]["worker"]
        adapter._evict_workers()

        # A strong reference to the in-flight stop task must be retained by the
        # adapter so the garbage collector cannot reap it mid-flight.
        assert hasattr(adapter, "_pending_tasks")
        assert len(adapter._pending_tasks) >= 1

        # Let the retained task run to completion.
        await asyncio.gather(*list(adapter._pending_tasks))
        assert evicted_worker.stopped is True
        # Completed tasks are dropped from the retention set.
        assert len(adapter._pending_tasks) == 0

    # ── Run-admission serialization (Fix 1): two same-thread runs no longer run
    # concurrently — the run-lock serializes them, so the refcount never exceeds
    # 1. The active_runs refcount machinery is retained purely as
    # DEFENSE-IN-DEPTH: ``active_runs`` is PER-THREAD, and the per-thread run-lock
    # caps it at 1, so ``active_runs > 1`` is unreachable on every path — both
    # same-thread (serialized) AND cross-thread (distinct threads have distinct
    # refcounts, so a single thread's count is never bumped by a peer thread). ──
    @pytest.mark.asyncio
    async def test_same_thread_runs_serialized_refcount_bounded_at_one(self, make_input, monkeypatch):
        import asyncio

        gate = asyncio.Event()
        max_seen = {"n": 0}

        class _GatedWorker:
            def __init__(self, *a, **kw):
                pass

            async def start(self):
                pass

            def is_alive(self):
                return True

            def query(self, prompt, session_id="default"):
                async def _gen():
                    # Block the FIRST admitted run's stream open; while it holds
                    # the run-lock the second run cannot even increment the
                    # refcount (it waits at admission).
                    await gate.wait()
                    return
                    yield  # pragma: no cover

                return _gen()

            async def stop(self):
                pass

        adapter = ClaudeAgentAdapter(name="t")
        monkeypatch.setattr("ag_ui_claude_sdk.adapter.SessionWorker", _GatedWorker)
        inp = make_input(thread_id="shared", messages=[{"id": "1", "role": "user", "content": "hi"}])

        async def drive():
            return [e async for e in adapter.run(inp)]

        t1 = asyncio.create_task(drive())
        t2 = asyncio.create_task(drive())
        # Let scheduling settle; the refcount must NEVER exceed 1 (serialized).
        for _ in range(60):
            await asyncio.sleep(0)
            entry = adapter._workers.get("shared")
            if entry:
                max_seen["n"] = max(max_seen["n"], entry.get("active_runs", 0))
        assert max_seen["n"] == 1, (
            f"same-thread runs were not serialized; refcount reached {max_seen['n']}"
        )

        # Release the gate so the first run finishes and the second proceeds.
        gate.set()
        await asyncio.gather(t1, t2)
        entry = adapter._workers.get("shared")
        assert entry is not None
        # After BOTH ran (serially) the worker is idle and evictable.
        assert entry["active_runs"] == 0
        assert entry["active"] is False

    # ── Run-lock release on the error path (Fix 1): a same-thread run that
    # raises must release the run-lock so the next same-thread run proceeds; the
    # shared worker must not be torn down out from under a still-pending run. ──
    @pytest.mark.asyncio
    async def test_erroring_run_releases_lock_for_next_same_thread_run(
        self, make_input, monkeypatch
    ):
        import asyncio

        stop_calls = {"n": 0}

        class _FailThenOkWorker:
            call_index = 0

            def __init__(self, *a, **kw):
                pass

            async def start(self):
                pass

            def is_alive(self):
                return True

            def query(self, prompt, session_id="default"):
                idx = _FailThenOkWorker.call_index
                _FailThenOkWorker.call_index += 1

                async def _fail():
                    raise RuntimeError("boom")
                    yield  # pragma: no cover

                async def _ok():
                    return
                    yield  # pragma: no cover

                return _fail() if idx == 0 else _ok()

            async def stop(self):
                stop_calls["n"] += 1

        adapter = ClaudeAgentAdapter(name="t")
        monkeypatch.setattr("ag_ui_claude_sdk.adapter.SessionWorker", _FailThenOkWorker)
        inp = make_input(
            thread_id="shared", messages=[{"id": "1", "role": "user", "content": "hi"}]
        )

        async def drive():
            return [e async for e in adapter.run(inp)]

        # A (fails) is admitted first; B waits on the run-lock. Launch overlapping.
        t_a = asyncio.create_task(drive())
        t_b = asyncio.create_task(drive())
        events_a, events_b = await asyncio.wait_for(
            asyncio.gather(t_a, t_b), timeout=5.0
        )

        # A surfaced RUN_ERROR; B then proceeded once the run-lock was released.
        assert EventType.RUN_ERROR in _types(events_a)
        assert EventType.RUN_FINISHED in _types(events_b)

        # A's error path tore down its (solo, at that moment) worker; B re-created
        # a fresh one and finished cleanly. End state: idle/evictable, no leak.
        entry = adapter._workers.get("shared")
        assert entry is not None
        assert entry["active_runs"] == 0
        assert entry["active"] is False

    # ── Single erroring run (the common path) still pops + stops the worker ──
    @pytest.mark.asyncio
    async def test_single_erroring_run_still_evicts_worker(self, make_input, monkeypatch):
        stop_calls = {"n": 0}

        class _SoloFailingWorker:
            def __init__(self, *a, **kw):
                pass

            async def start(self):
                pass

            def is_alive(self):
                return True

            def query(self, prompt, session_id="default"):
                async def _gen():
                    raise RuntimeError("boom")
                    yield  # pragma: no cover

                return _gen()

            async def stop(self):
                stop_calls["n"] += 1

        adapter = ClaudeAgentAdapter(name="t")
        monkeypatch.setattr("ag_ui_claude_sdk.adapter.SessionWorker", _SoloFailingWorker)
        inp = make_input(
            thread_id="solo", messages=[{"id": "1", "role": "user", "content": "hi"}]
        )
        events = [e async for e in adapter.run(inp)]
        assert EventType.RUN_ERROR in _types(events)
        # No peer: the worker is popped and stopped exactly as before.
        assert "solo" not in adapter._workers
        assert stop_calls["n"] == 1
        assert "solo" not in adapter._state_locks
        assert "solo" not in adapter._per_thread_state
        assert not any(k[0] == "solo" for k in adapter._per_run_result)

    @pytest.mark.asyncio
    async def test_active_worker_not_evicted_by_ttl(self):
        from datetime import datetime, timedelta

        adapter = ClaudeAgentAdapter(name="t", worker_ttl_seconds=0.0)
        w = _FakeAliveWorker()
        # active=True simulates a concurrent in-flight run holding the worker.
        adapter._workers["busy"] = {
            "worker": w,
            "last_used": datetime.now() - timedelta(seconds=10),
            "active": True,
        }
        adapter._evict_workers()
        # An active worker must survive TTL eviction even though it is stale.
        assert "busy" in adapter._workers


class TestPoisonedWorkerCache:
    @pytest.mark.asyncio
    async def test_dead_cached_worker_is_evicted_and_replaced(self, make_input, monkeypatch):
        # A cached worker whose task has died must be evicted so the next run
        # creates a fresh worker instead of reusing the dead one (which would
        # hang forever waiting on a queue nothing drains).
        adapter = ClaudeAgentAdapter(name="t")
        dead = _FakeDeadWorker()
        adapter._workers["th"] = {"worker": dead, "last_used": None, "active": False}

        # The fresh worker created on the retry uses a fake that errors on query
        # (so run still completes via RUN_ERROR rather than touching the LLM),
        # but crucially the DEAD worker must NOT be the one queried.
        monkeypatch.setattr("ag_ui_claude_sdk.adapter.SessionWorker", _FakeFailingWorker)

        inp = make_input(thread_id="th", messages=[{"id": "1", "role": "user", "content": "hi"}])
        events = [e async for e in adapter.run(inp)]
        types = _types(events)
        # Dead worker was stopped during eviction.
        assert dead.stopped is True
        # A fresh worker replaced it (RUN_ERROR comes from _FakeFailingWorker,
        # NOT the AssertionError the dead worker would have raised).
        assert EventType.RUN_ERROR in types
        err = next(e for e in events if e.type == EventType.RUN_ERROR)
        assert "boom" in err.message

    @pytest.mark.asyncio
    async def test_dead_cached_worker_with_live_peer_fails_loud(self, make_input):
        # The dead-worker branch is refcount-aware: when a cached worker reports
        # is_alive()==False BUT a concurrent peer still holds it (active_runs > 0),
        # the arriving NEW run must FAIL LOUD. It must neither reuse the dead
        # worker (querying it would hang — the peer's exited run-loop will never
        # service the new run's output queue) nor evict it (that would tear the
        # worker out from under the live peer). Instead it emits a descriptive
        # RunErrorEvent and stops WITHOUT disturbing the peer's entry. (Item 7a)
        stop_calls = {"n": 0}
        query_calls = {"n": 0}

        class _DeadWorkerWithLivePeer:
            """Reports dead. If the new run ever reuses it and calls query(),
            that is the hang-risk bug — flag it loudly so the test catches a
            regression to the reuse behavior."""

            def __init__(self, *args, **kwargs):
                pass

            async def start(self):
                pass

            def is_alive(self):
                return False

            def query(self, prompt, session_id="default"):
                query_calls["n"] += 1

                async def _gen():
                    # A real dead worker would hang here forever; raise instead
                    # so a reuse regression fails fast rather than blocking.
                    raise AssertionError(
                        "dead worker was queried by the arriving run (hang risk)"
                    )
                    yield  # pragma: no cover

                return _gen()

            async def stop(self):
                stop_calls["n"] += 1

        adapter = ClaudeAgentAdapter(name="t")
        worker = _DeadWorkerWithLivePeer()
        # Pre-seed the cache as if a concurrent peer run already holds this
        # (now-dead) worker: active_runs=1 simulates the live peer.
        adapter._workers["shared"] = {
            "worker": worker,
            "last_used": None,
            "active": True,
            "active_runs": 1,
        }

        inp = make_input(
            thread_id="shared", messages=[{"id": "1", "role": "user", "content": "hi"}]
        )
        events = [e async for e in adapter.run(inp)]

        # LOUD FAILURE: the arriving run emits RUN_ERROR (never reuses → never
        # queries the dead worker → no hang).
        assert EventType.RUN_ERROR in _types(events), (
            "arriving run on a dead-worker-with-live-peer must fail loud"
        )
        assert EventType.RUN_FINISHED not in _types(events)
        assert query_calls["n"] == 0, "dead worker must not be queried (hang risk)"

        # PEER UNTOUCHED: the shared entry survives, is not popped, not stopped.
        entry = adapter._workers.get("shared")
        assert entry is not None, "shared worker evicted while a peer run was live"
        assert entry["worker"] is worker
        assert stop_calls["n"] == 0, "shared worker stopped while a peer run was live"
        # REFCOUNT INTACT: the peer's count must be exactly what it was (1). The
        # arriving run must not increment-then-abandon, nor decrement the peer's
        # count via the finally block.
        assert entry["active_runs"] == 1, (
            f"peer refcount corrupted: expected 1, got {entry['active_runs']}"
        )
        assert entry["active"] is True

@pytest.mark.asyncio
@pytest.mark.parametrize('texts', [[], ['FINAL'], ['OTHER'], ['FINAL', 'FINAL']])
async def test_unstreamed_result_reuses_only_matching_latest_assistant(make_input, texts):
    from claude_agent_sdk import AssistantMessage, ResultMessage
    from claude_agent_sdk.types import TextBlock
    stream = []
    for i, text in enumerate(texts):
        message = AssistantMessage(content=[TextBlock(text=text)], model='claude-x')
        message.uuid = f'canonical-{i}'
        stream.append(message)
    stream.append(ResultMessage(subtype='success', duration_ms=1, duration_api_ms=1, is_error=False, num_turns=1, session_id='thread-1', result='FINAL'))
    events = await _drive(ClaudeAgentAdapter(name='t'), stream, make_input)
    snapshot = next(e for e in events if e.type == EventType.MESSAGES_SNAPSHOT)
    assistants = [m for m in snapshot.messages if m.role == 'assistant']
    expected_count = len(texts) + (0 if texts and texts[-1] == 'FINAL' else 1)
    assert len(assistants) == expected_count
    start = next(e for e in events if e.type == EventType.TEXT_MESSAGE_START)
    assert start.message_id == assistants[-1].id
    if texts and texts[-1] == 'FINAL':
        assert start.message_id == f'canonical-{len(texts)-1}'


class TestStreamTaskSubagentActivity:
    """Claude's `Task` tool must surface as an AG-UI activity on the STREAMING
    path too — the path a real call takes, because the adapter requests
    ``include_partial_messages`` and so sees tool uses as stream events rather
    than as blocks on a complete AssistantMessage.
    """

    @staticmethod
    def _task_stream(tool_id="task-s1", partial_json='{"subagent_type":"explorer","description":"Find it","prompt":"go find it"}', name="Task"):
        return [
            stream_event({"type": "message_start"}),
            stream_event(
                {
                    "type": "content_block_start",
                    "content_block": {"type": "tool_use", "id": tool_id, "name": name},
                }
            ),
            stream_event(
                {
                    "type": "content_block_delta",
                    "delta": {"type": "input_json_delta", "partial_json": partial_json},
                }
            ),
            stream_event({"type": "content_block_stop"}),
            stream_event({"type": "message_stop"}),
        ]

    @pytest.mark.asyncio
    async def test_streamed_task_emits_activity_snapshot(self, make_input):
        adapter = ClaudeAgentAdapter(name="t")
        events = await _drive(adapter, self._task_stream(), make_input)
        snapshots = [e for e in events if e.type == EventType.ACTIVITY_SNAPSHOT]
        assert len(snapshots) == 1
        snap = snapshots[0]
        assert snap.message_id == "task-s1"
        assert snap.activity_type == SUBAGENT_TASK_ACTIVITY_TYPE
        assert snap.content == {
            "taskId": "task-s1",
            "toolName": "Task",
            "toolCallId": "task-s1",
            "status": "running",
            "subagentType": "explorer",
            "description": "Find it",
            "prompt": "go find it",
            "outputs": [],
        }
        # The generic tool-call events still flow, and the activity opens after
        # the call is closed.
        types = _types(events)
        assert types.index(EventType.TOOL_CALL_END) < types.index(EventType.ACTIVITY_SNAPSHOT)

    @pytest.mark.asyncio
    async def test_streamed_agent_named_tool_opens_and_closes_activity(self, make_input):
        # Newer Claude Code CLIs name the subagent tool "Agent" ("Task" is only
        # an alias), so this is the name a fresh install actually streams.
        adapter = ClaudeAgentAdapter(name="t")
        stream = self._task_stream(tool_id="agent-s1", name="Agent")[:-1] + [
            stream_event({"type": "message_stop"}),
            UserMessage(
                content=[
                    ToolResultBlock(
                        tool_use_id="agent-s1",
                        content=[{"type": "text", "text": "done"}],
                    )
                ]
            ),
        ]
        events = await _drive(adapter, stream, make_input)
        types = _types(events)
        assert types.count(EventType.ACTIVITY_SNAPSHOT) == 1
        assert types.count(EventType.ACTIVITY_DELTA) == 1
        snap = next(e for e in events if e.type == EventType.ACTIVITY_SNAPSHOT)
        assert snap.message_id == "agent-s1"
        assert snap.activity_type == SUBAGENT_TASK_ACTIVITY_TYPE
        assert snap.content["subagentType"] == "explorer"
        delta = next(e for e in events if e.type == EventType.ACTIVITY_DELTA)
        assert delta.message_id == "agent-s1"
        assert _patch_of(delta)[0] == {"op": "add", "path": "/status", "value": "completed"}

    @pytest.mark.asyncio
    # "mcp__ag_ui__Task" is a frontend tool named "Task": it renders as
    # "Task" on TOOL_CALL_START, which is why the match is on the raw name.
    @pytest.mark.parametrize("name", ["mcp__x__Agent", "mcp__x__Task", "mcp__ag_ui__Task"])
    async def test_streamed_mcp_tool_named_like_subagent_tool_emits_no_activity(
        self, make_input, name
    ):
        # The CLI's built-in subagent tool never carries an MCP prefix. An MCP
        # tool ending in "__Agent" / "__Task" must not open an activity, and so
        # must leave nothing in the registry for teardown to close as failed.
        adapter = ClaudeAgentAdapter(name="t")
        events = await _drive(adapter, self._task_stream(tool_id="mcp-s1", name=name), make_input)
        types = _types(events)
        assert EventType.ACTIVITY_SNAPSHOT not in types
        assert EventType.ACTIVITY_DELTA not in types

    @pytest.mark.asyncio
    async def test_streamed_non_task_tool_emits_no_activity(self, make_input):
        adapter = ClaudeAgentAdapter(name="t")
        stream = [
            stream_event({"type": "message_start"}),
            stream_event(
                {
                    "type": "content_block_start",
                    "content_block": {"type": "tool_use", "id": "tc1", "name": "Bash"},
                }
            ),
            stream_event(
                {
                    "type": "content_block_delta",
                    "delta": {"type": "input_json_delta", "partial_json": '{"command":"ls"}'},
                }
            ),
            stream_event({"type": "content_block_stop"}),
            stream_event({"type": "message_stop"}),
        ]
        events = await _drive(adapter, stream, make_input)
        assert EventType.ACTIVITY_SNAPSHOT not in _types(events)

    @pytest.mark.asyncio
    async def test_streamed_task_with_unparseable_args_still_opens_activity(self, make_input):
        # A truncated / malformed argument stream must not lose the activity,
        # and must not crash the run.
        adapter = ClaudeAgentAdapter(name="t")
        events = await _drive(
            adapter, self._task_stream(partial_json='{"prompt": "trunc'), make_input
        )
        snapshots = [e for e in events if e.type == EventType.ACTIVITY_SNAPSHOT]
        assert len(snapshots) == 1
        assert snapshots[0].content["status"] == "running"
        assert "prompt" not in snapshots[0].content

    @pytest.mark.asyncio
    async def test_streamed_task_result_closes_activity_exactly_once(self, make_input):
        adapter = ClaudeAgentAdapter(name="t")
        stream = self._task_stream()[:-1] + [
            stream_event({"type": "message_stop"}),
            UserMessage(
                content=[
                    ToolResultBlock(
                        tool_use_id="task-s1",
                        content=[{"type": "text", "text": '{"found": true}'}],
                    )
                ]
            ),
        ]
        events = await _drive(adapter, stream, make_input)
        types = _types(events)
        assert types.count(EventType.ACTIVITY_SNAPSHOT) == 1
        assert types.count(EventType.ACTIVITY_DELTA) == 1
        delta = next(e for e in events if e.type == EventType.ACTIVITY_DELTA)
        assert delta.message_id == "task-s1"
        assert delta.activity_type == SUBAGENT_TASK_ACTIVITY_TYPE
        assert _patch_of(delta) == [
            {"op": "add", "path": "/status", "value": "completed"},
            {"op": "add", "path": "/result", "value": {"found": True}},
        ]

    @pytest.mark.asyncio
    async def test_same_task_seen_by_both_paths_emits_one_snapshot_and_one_delta(
        self, make_input
    ):
        # The streamed tool use and a complete AssistantMessage carrying the
        # same block both reach the adapter. Exactly one activity must be
        # opened, and exactly one delta must close it.
        adapter = ClaudeAgentAdapter(name="t")
        stream = self._task_stream()[:-1] + [
            stream_event({"type": "message_stop"}),
            AssistantMessage(
                content=[
                    ToolUseBlock(id="task-s1", name="Task", input={"prompt": "go find it"})
                ],
                model="claude-haiku-4-5",
            ),
            UserMessage(
                content=[
                    ToolResultBlock(
                        tool_use_id="task-s1",
                        content=[{"type": "text", "text": '{"found": true}'}],
                    )
                ]
            ),
        ]
        events = await _drive(adapter, stream, make_input)
        types = _types(events)
        assert types.count(EventType.ACTIVITY_SNAPSHOT) == 1
        assert types.count(EventType.ACTIVITY_DELTA) == 1

    @pytest.mark.asyncio
    async def test_one_runs_result_cannot_close_another_runs_activity(self, make_input):
        # The activity registry is per run, like processed_tool_ids. A run that
        # never opened an activity for this id must emit no closing delta, even
        # though another run has one open for exactly that id. With a
        # process-wide registry the second run would have closed the first
        # run's activity.
        adapter = ClaudeAgentAdapter(name="t")
        opening = await _drive(
            adapter, self._task_stream(tool_id="task-shared"), make_input, thread_id="thread-a"
        )
        assert _types(opening).count(EventType.ACTIVITY_SNAPSHOT) == 1

        other_run = await _drive(
            adapter,
            [
                stream_event({"type": "message_start"}),
                stream_event({"type": "message_stop"}),
                UserMessage(
                    content=[
                        ToolResultBlock(
                            tool_use_id="task-shared",
                            content=[{"type": "text", "text": "done"}],
                        )
                    ]
                ),
            ],
            make_input,
            thread_id="thread-b",
        )
        assert EventType.ACTIVITY_DELTA not in _types(other_run)

    @pytest.mark.asyncio
    async def test_concurrent_runs_each_see_only_their_own_activity(self, make_input):
        # Two runs driven concurrently, interleaved at every stream item. Each
        # must emit exactly one snapshot and one delta, for its own task id.
        #
        # What this does NOT pin: the two runs use distinct task ids, so a
        # single process-wide registry would still route them correctly and
        # this test would pass. The test that actually requires per-run state
        # is test_one_runs_result_cannot_close_another_runs_activity above.
        # Keep this one as a guard against future cross-run bleed.
        import asyncio

        async def slow_aiter(items):
            for item in items:
                await asyncio.sleep(0)
                yield item

        async def run_one(task_id, thread_id):
            adapter = ClaudeAgentAdapter(name="t")
            inp = make_input(thread_id=thread_id)
            adapter._per_thread_state[inp.thread_id] = inp.state
            stream = self._task_stream(tool_id=task_id)[:-1] + [
                stream_event({"type": "message_stop"}),
                UserMessage(
                    content=[
                        ToolResultBlock(
                            tool_use_id=task_id,
                            content=[{"type": "text", "text": '{"ok": true}'}],
                        )
                    ]
                ),
            ]
            return [
                ev
                async for ev in adapter._stream_claude_sdk(
                    slow_aiter(stream), inp.thread_id, inp.run_id, inp, set()
                )
            ]

        left, right = await asyncio.gather(
            run_one("task-left", "thread-left"), run_one("task-right", "thread-right")
        )
        for events, own_id, foreign_id in (
            (left, "task-left", "task-right"),
            (right, "task-right", "task-left"),
        ):
            activity = [
                e
                for e in events
                if e.type in (EventType.ACTIVITY_SNAPSHOT, EventType.ACTIVITY_DELTA)
            ]
            assert _types(activity) == [
                EventType.ACTIVITY_SNAPSHOT,
                EventType.ACTIVITY_DELTA,
            ]
            assert {e.message_id for e in activity} == {own_id}
            assert foreign_id not in {e.message_id for e in activity}


class TestTaskActivityTeardown:
    """A Task activity is normally closed by the ToolResultBlock carrying the
    subagent's result. When the run ends before that result arrives — the turn
    was interrupted, the SDK stream dropped, the run errored — nothing else
    would ever close it, and the subagent widget spins at ``running`` for good.
    The run must close it on the way out, in every one of those cases.
    """

    _task_stream = staticmethod(TestStreamTaskSubagentActivity._task_stream)

    @staticmethod
    def _activity_deltas(events):
        return [e for e in events if e.type == EventType.ACTIVITY_DELTA]

    @pytest.mark.asyncio
    async def test_stream_ending_without_a_result_closes_the_activity(self, make_input):
        # The dropped / aborted stream: a Task opened, then nothing more.
        adapter = ClaudeAgentAdapter(name="t")
        events = await _drive(adapter, self._task_stream(), make_input)
        types = _types(events)
        assert types.count(EventType.ACTIVITY_SNAPSHOT) == 1
        deltas = self._activity_deltas(events)
        assert len(deltas) == 1
        assert deltas[0].message_id == "task-s1"
        assert deltas[0].activity_type == SUBAGENT_TASK_ACTIVITY_TYPE
        assert _patch_of(deltas[0])[0] == {"op": "add", "path": "/status", "value": "failed"}
        assert _patch_of(deltas[0])[1]["path"] == "/error"

    @pytest.mark.asyncio
    async def test_a_task_that_did_get_its_result_is_not_closed_twice(self, make_input):
        adapter = ClaudeAgentAdapter(name="t")
        stream = self._task_stream()[:-1] + [
            stream_event({"type": "message_stop"}),
            UserMessage(
                content=[
                    ToolResultBlock(
                        tool_use_id="task-s1",
                        content=[{"type": "text", "text": '{"found": true}'}],
                    )
                ]
            ),
        ]
        events = await _drive(adapter, stream, make_input)
        deltas = self._activity_deltas(events)
        assert len(deltas) == 1
        assert _patch_of(deltas[0])[0]["value"] == "completed"

    @pytest.mark.asyncio
    async def test_run_that_errors_mid_stream_closes_the_activity_before_run_error(
        self, make_input, monkeypatch
    ):
        task_stream = self._task_stream()

        class _DyingAfterTaskWorker:
            def __init__(self, *args, **kwargs):
                pass

            async def start(self):
                pass

            def is_alive(self):
                return True

            def query(self, prompt, session_id="default"):
                async def _gen():
                    for m in task_stream:
                        yield m
                    raise RuntimeError("stream dropped")

                return _gen()

            async def stop(self):
                pass

        adapter = ClaudeAgentAdapter(name="t")
        monkeypatch.setattr(
            "ag_ui_claude_sdk.adapter.SessionWorker", _DyingAfterTaskWorker
        )
        inp = make_input(messages=[{"id": "1", "role": "user", "content": "hi"}])
        events = [e async for e in adapter.run(inp)]
        types = _types(events)

        assert types.count(EventType.ACTIVITY_SNAPSHOT) == 1
        deltas = self._activity_deltas(events)
        assert len(deltas) == 1
        assert deltas[0].message_id == "task-s1"
        assert _patch_of(deltas[0])[0] == {"op": "add", "path": "/status", "value": "failed"}
        # Nothing may follow RUN_ERROR, so the delta has to land in front of it.
        assert types[-1] == EventType.RUN_ERROR
        assert types.index(EventType.ACTIVITY_DELTA) < types.index(EventType.RUN_ERROR)

    @pytest.mark.asyncio
    async def test_run_whose_turn_reports_an_api_error_closes_the_activity(
        self, make_input, monkeypatch
    ):
        from claude_agent_sdk import ResultMessage

        result_msg = ResultMessage(
            subtype="error",
            duration_ms=1,
            duration_api_ms=1,
            is_error=True,
            num_turns=1,
            session_id="s",
            result="upstream exploded",
        )
        task_stream = self._task_stream() + [result_msg]

        class _ErroredTurnWorker:
            def __init__(self, *args, **kwargs):
                pass

            async def start(self):
                pass

            def is_alive(self):
                return True

            def query(self, prompt, session_id="default"):
                async def _gen():
                    for m in task_stream:
                        yield m

                return _gen()

            async def stop(self):
                pass

        adapter = ClaudeAgentAdapter(name="t")
        monkeypatch.setattr("ag_ui_claude_sdk.adapter.SessionWorker", _ErroredTurnWorker)
        inp = make_input(messages=[{"id": "1", "role": "user", "content": "hi"}])
        events = [e async for e in adapter.run(inp)]
        types = _types(events)

        deltas = self._activity_deltas(events)
        assert len(deltas) == 1
        assert _patch_of(deltas[0])[0] == {"op": "add", "path": "/status", "value": "failed"}
        assert types[-1] == EventType.RUN_ERROR
        assert types.index(EventType.ACTIVITY_DELTA) < types.index(EventType.RUN_ERROR)

    @pytest.mark.asyncio
    async def test_run_that_times_out_closes_the_activity_before_run_error(
        self, make_input, monkeypatch
    ):
        import asyncio

        task_stream = self._task_stream()

        class _HangingAfterTaskWorker:
            def __init__(self, *args, **kwargs):
                pass

            async def start(self):
                pass

            def is_alive(self):
                return True

            def query(self, prompt, session_id="default"):
                async def _gen():
                    for m in task_stream:
                        yield m
                    await asyncio.sleep(3600)

                return _gen()

            async def abandon_inflight(self, timeout):
                return True

            async def stop(self):
                pass

        adapter = ClaudeAgentAdapter(name="t", query_timeout_seconds=0.05)
        monkeypatch.setattr(
            "ag_ui_claude_sdk.adapter.SessionWorker", _HangingAfterTaskWorker
        )
        inp = make_input(messages=[{"id": "1", "role": "user", "content": "hi"}])
        events = [e async for e in adapter.run(inp)]
        types = _types(events)

        deltas = self._activity_deltas(events)
        assert len(deltas) == 1
        assert _patch_of(deltas[0])[0] == {"op": "add", "path": "/status", "value": "failed"}
        assert types[-1] == EventType.RUN_ERROR
        assert types.index(EventType.ACTIVITY_DELTA) < types.index(EventType.RUN_ERROR)


class TestEventsCarryOnlySpecFields:
    """TEXT_MESSAGE_* and TOOL_CALL_* events have no threadId/runId in the
    AG-UI spec (``spec/1.0/schema.json`` sets ``unevaluatedProperties:
    false``). The Python models keep unknown fields, so passing them put the
    extra keys on the wire, and ``@ag-ui/client`` strips them with an
    ``[ag-ui][enforce]`` warning for every event."""

    @staticmethod
    def _assert_no_extra_fields(events):
        checked = [
            e for e in events
            if e.type.value.startswith(("TEXT_MESSAGE_", "TOOL_CALL_"))
        ]
        assert checked
        for event in checked:
            assert not event.model_extra, (event.type, event.model_extra)
            wire = event.model_dump(by_alias=True)
            assert "threadId" not in wire and "runId" not in wire, wire

    @pytest.mark.asyncio
    async def test_streamed_text_and_tool_calls(self, make_input):
        adapter = ClaudeAgentAdapter(name="t")
        stream = [
            stream_event({"type": "message_start", "message": {"id": "m1"}}),
            stream_event({"type": "content_block_delta", "delta": {"type": "text_delta", "text": "Hi"}}),
            stream_event({"type": "content_block_start", "content_block": {"type": "tool_use", "id": "tc1", "name": "mcp__srv__lookup"}}),
            stream_event({"type": "content_block_delta", "delta": {"type": "input_json_delta", "partial_json": "{}"}}),
            stream_event({"type": "content_block_stop"}),
            stream_event({"type": "message_stop"}),
            # A second message left open: the cleanup path closes the tool
            # call and the text message.
            stream_event({"type": "message_start", "message": {"id": "m2"}}),
            stream_event({"type": "content_block_delta", "delta": {"type": "text_delta", "text": "More"}}),
            stream_event({"type": "content_block_start", "content_block": {"type": "tool_use", "id": "tc2", "name": "mcp__srv__lookup"}}),
        ]
        self._assert_no_extra_fields(await _drive(adapter, stream, make_input))

    @pytest.mark.asyncio
    async def test_non_streamed_tool_calls_results_and_text(self, make_input):
        from claude_agent_sdk import ResultMessage
        adapter = ClaudeAgentAdapter(name="t")
        stream = [
            AssistantMessage(content=[ToolUseBlock(id="tc1", name="mcp__srv__lookup", input={"q": "x"})], model="claude-x"),
            UserMessage(content=[ToolResultBlock(tool_use_id="tc1", content="found", is_error=False)]),
            ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1, is_error=False,
                          num_turns=1, session_id="thread-1", result="Final answer"),
        ]
        events = await _drive(adapter, stream, make_input)
        types = _types(events)
        assert EventType.TOOL_CALL_RESULT in types
        assert EventType.TEXT_MESSAGE_CONTENT in types
        self._assert_no_extra_fields(events)
