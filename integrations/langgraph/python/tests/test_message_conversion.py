"""Tests for AG-UI <-> LangChain message conversion functions."""
import unittest
import json
import pytest
from datetime import datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

from langchain_core.messages import HumanMessage, AIMessage, SystemMessage, ToolMessage

from ag_ui.core import (
    EventType,
    RunAgentInput,
    UserMessage as AGUIUserMessage,
    AssistantMessage as AGUIAssistantMessage,
    SystemMessage as AGUISystemMessage,
    ToolMessage as AGUIToolMessage,
    ReasoningMessage as AGUIReasoningMessage,
    DeveloperMessage as AGUIDeveloperMessage,
    ToolCall as AGUIToolCall,
    FunctionCall as AGUIFunctionCall,
)
# 1.0's part vocabulary, bound to whichever name the installed SDK exports — see
# THE CONTENT-PART NAMES in `_helpers`.
from tests._helpers import TextPart
from ag_ui_langgraph.utils import BinaryInputContent
from ag_ui_langgraph.utils import (
    agui_messages_to_langchain,
    langchain_messages_to_agui,
    normalize_tool_content,
    resolve_message_content,
)
from ag_ui_langgraph import LangGraphAgent


class TestTextBlocks(unittest.TestCase):
    def test_content_and_empty_values(self):
        cases = [
            ("plain", "plain"),
            ("", ""),
            (None, None),
            ([], None),
            ([{"type": "text", "text": "one"}], "one"),
            ([{"type": "text", "text": ""}], ""),
            ([{"type": "text", "text": ""}, {"type": "text", "text": "later"}], "later"),
            ([{"type": "text", "text": "sta"}, {"type": "text", "text": "tus"}], "status"),
            ([{"type": "image_url", "image_url": "image"}], None),
            ([None, "ignored", {"type": "text"}, {"type": "text", "text": 7}], None),
            ([{"type": "text", "text": "private", "thought": True}], None),
            ([{"type": "text", "text": "visible", "thought": False}], "visible"),
            ([{"type": "text", "text": "visible", "thought": "true"}], "visible"),
        ]
        for content, expected in cases:
            with self.subTest(content=content):
                self.assertEqual(resolve_message_content(content), expected)

    def test_shared_message_callers_join_text_and_preserve_metadata(self):
        blocks = [{"type": "text", "text": "Let me look. "}, {"type": "text", "text": "The status is OK."}]
        messages = [
            SystemMessage(id="system", content=blocks),
            AIMessage(id="assistant", content=blocks, tool_calls=[{"id": "call", "name": "check", "args": {}}]),
            ToolMessage(id="tool", content=blocks, tool_call_id="call", status="error", artifact={"detail": 42}),
        ]
        converted = langchain_messages_to_agui(messages)
        self.assertEqual([message.id for message in converted], ["system", "assistant", "tool"])
        self.assertEqual([message.content for message in converted], ["Let me look. The status is OK."] * 3)
        self.assertEqual(converted[1].tool_calls[0].id, "call")
        self.assertEqual(converted[2].tool_call_id, "call")
        self.assertEqual(converted[2].error, "error")
        self.assertEqual(converted[2].metadata, {"langgraph": {"artifact": {"detail": 42}}})

    def test_malformed_and_reasoning_blocks_do_not_hide_later_text(self):
        message = AIMessage(id="assistant", content=[
            {"type": "text", "text": None},
            {"type": "text", "text": " Let "},
            {"type": "text", "text": "private", "thought": True},
            {"type": "reasoning", "id": "reason", "summary": [{"type": "summary_text", "text": "Separate reasoning"}]},
            {"type": "text", "text": ["invalid"]},
            {"type": "image_url", "image_url": {"url": "https://example.com/image.png"}},
            {"type": "text", "text": "me\nlook. "},
        ])
        converted = langchain_messages_to_agui([message])
        self.assertEqual([item.role for item in converted], ["reasoning", "assistant"])
        self.assertEqual(converted[0].content, "Separate reasoning")
        self.assertEqual(converted[1].content, " Let me\nlook. ")
        self.assertEqual(converted[1].id, "assistant")

    def test_snapshot_empty_fallbacks(self):
        for content in ("", [], [{"type": "text", "text": ""}], [{"type": "image_url", "image_url": "image"}]):
            with self.subTest(content=content):
                messages = [SystemMessage(id="s", content=content), AIMessage(id="a", content=content),
                            ToolMessage(id="t", content=content, tool_call_id="call")]
                self.assertEqual([m.content for m in langchain_messages_to_agui(messages)], ["", "", ""])

    def test_human_multimodal_blocks_stay_separate(self):
        converted = langchain_messages_to_agui([HumanMessage(id="user", content=[
            {"type": "text", "text": "Before "},
            {"type": "image_url", "image_url": {"url": "https://example.com/image.png"}},
            {"type": "text", "text": "after"},
        ])])[0]
        self.assertEqual([part.type for part in converted.content], ["text", "image", "text"])
        self.assertEqual([converted.content[0].text, converted.content[2].text], ["Before ", "after"])


class TestTextBlockSnapshots(unittest.IsolatedAsyncioTestCase):
    async def test_streamed_text_matches_final_checkpoint_snapshot(self):
        from langgraph.graph.state import CompiledStateGraph

        blocks = [{"type": "text", "text": "Let me look. "}, {"type": "text", "text": "The status is OK."}]
        history = [SystemMessage(id="s", content=blocks), HumanMessage(id="u", content="Status?")]
        checkpoint = history + [AIMessage(id="a", content=blocks), ToolMessage(
            id="t", content=blocks, tool_call_id="call", status="error", artifact={"detail": 42},
        )]
        graph = MagicMock(spec=CompiledStateGraph)
        graph.config_specs = []
        graph.nodes = {}
        graph.aget_state = AsyncMock(return_value=SimpleNamespace(
            values={"messages": checkpoint}, tasks=[], next=[], metadata={"writes": {}},
        ))
        agent = LangGraphAgent(name="test", graph=graph, emit_raw_events=False)

        async def stream():
            for block in blocks:
                yield {"event": "on_chat_model_stream", "metadata": {"langgraph_node": "model"}, "data": {
                    "chunk": {"id": "a", "content": [block], "tool_call_chunks": [], "response_metadata": {}},
                }}

        prepared = {"state": {"messages": history}, "stream": stream(), "config": {"configurable": {"thread_id": "thread"}}}
        with patch.object(agent, "prepare_stream", AsyncMock(return_value=prepared)):
            events = [event async for event in agent._handle_stream_events(RunAgentInput(
                thread_id="thread", run_id="run", messages=[], state={}, tools=[], context=[], forwarded_props={},
            ))]

        deltas = [e for e in events if e.type == EventType.TEXT_MESSAGE_CONTENT]
        self.assertEqual([e.delta for e in deltas], ["Let me look. ", "The status is OK."])
        self.assertEqual([e.message_id for e in deltas], ["a", "a"])
        snapshot = [e for e in events if e.type == EventType.MESSAGES_SNAPSHOT][-1]
        self.assertEqual([m.id for m in snapshot.messages], ["s", "u", "a", "t"])
        self.assertEqual(snapshot.messages[2].content, "".join(e.delta for e in deltas))
        self.assertEqual(snapshot.messages[0].content, snapshot.messages[2].content)
        self.assertEqual(snapshot.messages[3].content, snapshot.messages[2].content)
        self.assertEqual(snapshot.messages[3].tool_call_id, "call")
        self.assertEqual(snapshot.messages[3].error, "error")
        self.assertEqual(snapshot.messages[3].metadata, {"langgraph": {"artifact": {"detail": 42}}})
        self.assertEqual(events[-1].type, EventType.RUN_FINISHED)

    async def test_multi_block_chunk_and_empty_chunk_behavior(self):
        agent = LangGraphAgent(name="test", graph=MagicMock())
        agent.active_run = {"id": "run", "node_name": "model", "has_function_streaming": False}
        events = []
        for content in ([{"type": "text", "text": "sta"}, {"type": "text", "text": "tus"}], "", None):
            emitted = [event async for event in agent._handle_single_event({
                "event": "on_chat_model_stream", "metadata": {}, "data": {
                    "chunk": {"id": "a", "content": content, "tool_call_chunks": [], "response_metadata": {}},
                },
            }, {})]
            if content == "":
                self.assertEqual(emitted, [])
                self.assertIsNotNone(agent.get_message_in_progress("run"))
            events.extend(emitted)
        self.assertEqual([e.type for e in events], [EventType.TEXT_MESSAGE_START, EventType.TEXT_MESSAGE_CONTENT, EventType.TEXT_MESSAGE_END])
        self.assertEqual(events[1].delta, "status")


class TestAguiMessagesToLangchain(unittest.TestCase):
    """Tests for agui_messages_to_langchain()."""

    def test_human_message(self):
        msg = AGUIUserMessage(id="h1", role="user", content="Hello")
        result = agui_messages_to_langchain([msg])
        assert len(result) == 1
        assert isinstance(result[0], HumanMessage)
        assert result[0].content == "Hello"
        assert result[0].id == "h1"

    def test_assistant_message_plain(self):
        msg = AGUIAssistantMessage(id="a1", role="assistant", content="Hi there")
        result = agui_messages_to_langchain([msg])
        assert len(result) == 1
        assert isinstance(result[0], AIMessage)
        assert result[0].content == "Hi there"
        assert result[0].id == "a1"

    def test_assistant_message_with_tool_calls(self):
        msg = AGUIAssistantMessage(
            id="a2",
            role="assistant",
            content="",
            tool_calls=[
                AGUIToolCall(
                    id="tc1",
                    type="function",
                    function=AGUIFunctionCall(
                        name="search",
                        arguments='{"query": "weather"}',
                    ),
                )
            ],
        )
        result = agui_messages_to_langchain([msg])
        assert len(result) == 1
        ai = result[0]
        assert isinstance(ai, AIMessage)
        assert len(ai.tool_calls) == 1
        assert ai.tool_calls[0]["id"] == "tc1"
        assert ai.tool_calls[0]["name"] == "search"
        assert ai.tool_calls[0]["args"] == {"query": "weather"}

    def test_assistant_message_with_corrupted_tool_call_arguments(self):
        """A tool call's `arguments` string is the client's own locally-
        accumulated buffer of streamed TOOL_CALL_ARGS deltas from a prior
        run — it can arrive here corrupted for reasons outside this
        function's control (e.g. a parallel-tool-call stream whose deltas
        got merged under the wrong tool_call_id, or a run stopped mid-
        stream leaving a truncated JSON string). Since `messages` is the
        client's full history replayed on every future run, this must not
        raise: raising here crashes not just the run that produced the bad
        arguments but every subsequent run in the same conversation."""
        msg = AGUIAssistantMessage(
            id="a3",
            role="assistant",
            content="",
            tool_calls=[
                AGUIToolCall(
                    id="tc2",
                    type="function",
                    function=AGUIFunctionCall(
                        name="write_file",
                        arguments='{"path": "a.txt" "content": "x"}',
                    ),
                )
            ],
        )
        result = agui_messages_to_langchain([msg])
        assert len(result) == 1
        ai = result[0]
        assert isinstance(ai, AIMessage)
        assert len(ai.tool_calls) == 1
        assert ai.tool_calls[0]["id"] == "tc2"
        assert ai.tool_calls[0]["name"] == "write_file"
        assert ai.tool_calls[0]["args"] == {}

    def test_system_message(self):
        msg = AGUISystemMessage(id="s1", role="system", content="You are helpful")
        result = agui_messages_to_langchain([msg])
        assert len(result) == 1
        assert isinstance(result[0], SystemMessage)
        assert result[0].content == "You are helpful"

    def test_tool_message(self):
        msg = AGUIToolMessage(id="t1", role="tool", content="42", tool_call_id="tc1")
        result = agui_messages_to_langchain([msg])
        assert len(result) == 1
        assert isinstance(result[0], ToolMessage)
        assert result[0].content == "42"
        assert result[0].tool_call_id == "tc1"
        # A tool result with no error maps to LangChain's default "success" status.
        assert result[0].status == "success"

    def test_tool_message_error_maps_to_status(self):
        # A client-reported tool failure must reach the model as an error, not a
        # silent success -- AG-UI's ToolMessage.error becomes status="error".
        msg = AGUIToolMessage(
            id="t1",
            role="tool",
            content="Tool failed: invalid id",
            tool_call_id="tc1",
            error="invalid id",
        )
        result = agui_messages_to_langchain([msg])
        assert isinstance(result[0], ToolMessage)
        assert result[0].status == "error"

    def test_multimodal_with_url(self):
        msg = AGUIUserMessage.model_construct(
            id="m1",
            role="user",
            content=[
                TextPart(type="text", text="What is this?"),
                BinaryInputContent(type="binary", mime_type="image/png", url="https://example.com/img.png"),
            ],
        )
        result = agui_messages_to_langchain([msg])
        assert isinstance(result[0], HumanMessage)
        content = result[0].content
        assert isinstance(content, list)
        assert content[0] == {"type": "text", "text": "What is this?"}
        assert content[1]["type"] == "image_url"
        assert content[1]["image_url"]["url"] == "https://example.com/img.png"

    def test_multimodal_with_base64(self):
        msg = AGUIUserMessage.model_construct(
            id="m2",
            role="user",
            content=[
                BinaryInputContent(type="binary", mime_type="image/jpeg", data="abc123base64"),
            ],
        )
        result = agui_messages_to_langchain([msg])
        content = result[0].content
        assert isinstance(content, list)
        assert content[0]["image_url"]["url"] == "data:image/jpeg;base64,abc123base64"

    def test_unsupported_role_raises(self):
        # Create a message-like object with an unsupported role
        class FakeMsg:
            id = "x"
            role = "unknown"
            content = "test"
            name = None
        with pytest.raises(ValueError, match="Unsupported message role"):
            agui_messages_to_langchain([FakeMsg()])

    def test_multiple_messages_ordering(self):
        msgs = [
            AGUIUserMessage(id="1", role="user", content="Q"),
            AGUIAssistantMessage(id="2", role="assistant", content="A"),
            AGUIUserMessage(id="3", role="user", content="Q2"),
        ]
        result = agui_messages_to_langchain(msgs)
        assert len(result) == 3
        assert isinstance(result[0], HumanMessage)
        assert isinstance(result[1], AIMessage)
        assert isinstance(result[2], HumanMessage)

    def test_reasoning_messages_folded_into_assistant(self):
        # Reasoning belongs as a content block ON the assistant AIMessage at the
        # LangChain layer. It is not emitted as a standalone LangChain
        # message — that would duplicate context and can drive a tool-call loop —
        # but it must not be dropped either, or the model loses its
        # chain-of-thought on a stateless round-trip.
        msgs = [
            AGUIUserMessage(id="u1", role="user", content="Hi"),
            AGUIReasoningMessage(id="r1", role="reasoning", content="thinking..."),
            AGUIAssistantMessage(id="a1", role="assistant", content="Hello"),
        ]
        result = agui_messages_to_langchain(msgs)
        assert len(result) == 2
        assert isinstance(result[0], HumanMessage)
        assert isinstance(result[1], AIMessage)
        # Reasoning is folded onto the assistant, not dropped.
        reasoning_blocks = [
            b for b in result[1].content
            if isinstance(b, dict) and b.get("type") == "reasoning"
        ]
        assert len(reasoning_blocks) == 1
        assert reasoning_blocks[0]["id"] == "r1"

    def test_developer_messages_dropped(self):
        # Developer prompts are configured on the agent itself, not round-tripped.
        msgs = [
            AGUIDeveloperMessage(id="d1", role="developer", content="be concise"),
            AGUIUserMessage(id="u1", role="user", content="Hi"),
        ]
        result = agui_messages_to_langchain(msgs)
        assert len(result) == 1
        assert isinstance(result[0], HumanMessage)


class TestLangchainMessagesToAgui(unittest.TestCase):
    """Tests for langchain_messages_to_agui()."""

    def test_human_message(self):
        msg = HumanMessage(id="h1", content="Hello")
        result = langchain_messages_to_agui([msg])
        assert len(result) == 1
        assert result[0].role == "user"
        assert result[0].content == "Hello"
        assert result[0].id == "h1"

    def test_pinned_skill_human_message_is_skipped(self):
        # #3343: Deep Agents pins skills as a HumanMessage marked
        # additional_kwargs={"lc_source": "pinned_skill"}. It is internal
        # context for the model, not conversation, so the snapshot must
        # not surface it as an ordinary user message.
        msg = HumanMessage(
            id="skill-1",
            content='<skill name="x" path="/s/x">do x</skill>',
            additional_kwargs={"skill": "x", "lc_source": "pinned_skill"},
        )
        result = langchain_messages_to_agui([msg])
        assert result == []

    def test_pinned_skill_message_skipped_among_real_messages(self):
        pinned = HumanMessage(
            id="skill-1",
            content='<skill name="x" path="/s/x">do x</skill>',
            additional_kwargs={"lc_source": "pinned_skill"},
        )
        real = HumanMessage(id="h1", content="Hello")
        answer = AIMessage(id="a1", content="Response")
        result = langchain_messages_to_agui([pinned, real, answer])
        assert [m.id for m in result] == ["h1", "a1"]
        assert result[0].role == "user"
        assert result[1].role == "assistant"

    def test_human_message_with_other_lc_source_is_kept(self):
        msg = HumanMessage(
            id="h1",
            content="Hello",
            additional_kwargs={"lc_source": "something_else"},
        )
        result = langchain_messages_to_agui([msg])
        assert len(result) == 1
        assert result[0].role == "user"
        assert result[0].content == "Hello"

    def test_ai_message_plain(self):
        msg = AIMessage(id="a1", content="Response")
        result = langchain_messages_to_agui([msg])
        assert result[0].role == "assistant"
        assert result[0].content == "Response"

    def test_ai_message_with_tool_calls(self):
        msg = AIMessage(
            id="a2",
            content="",
            tool_calls=[
                {"id": "tc1", "name": "search", "args": {"q": "hello"}},
            ],
        )
        result = langchain_messages_to_agui([msg])
        assistant = result[0]
        assert assistant.role == "assistant"
        assert len(assistant.tool_calls) == 1
        tc = assistant.tool_calls[0]
        assert tc.id == "tc1"
        assert tc.function.name == "search"
        assert json.loads(tc.function.arguments) == {"q": "hello"}

    def test_system_message(self):
        msg = SystemMessage(id="s1", content="System prompt")
        result = langchain_messages_to_agui([msg])
        assert result[0].role == "system"
        assert result[0].content == "System prompt"

    def test_tool_message(self):
        msg = ToolMessage(id="t1", content="result", tool_call_id="tc1")
        result = langchain_messages_to_agui([msg])
        assert result[0].role == "tool"
        assert result[0].content == "result"
        assert result[0].tool_call_id == "tc1"
        # No error status carries no failure signal, so error stays unset.
        assert result[0].error is None

    def test_tool_message_error_status_maps_to_error(self):
        # The reverse of #2263: a LangChain tool result with status "error" must set
        # AG-UI's error so the failure survives the round trip. The value is a fixed
        # sentinel -- the original text is not recoverable from the flag alone (#2305).
        msg = ToolMessage(
            id="t1",
            content="Tool failed: invalid id",
            tool_call_id="tc1",
            status="error",
        )
        result = langchain_messages_to_agui([msg])
        assert result[0].role == "tool"
        assert result[0].error == "error"

    def test_tool_message_artifact_maps_to_metadata(self):
        msg = ToolMessage(
            id="t1",
            content="2 rows",
            tool_call_id="tc1",
            artifact={"rows": [1, 2]},
            additional_kwargs={"secret": "x"},
        )
        result = langchain_messages_to_agui([msg])
        assert result[0].metadata == {"langgraph": {"artifact": {"rows": [1, 2]}}}

    def test_tool_message_artifact_keeps_config_and_runtime_keys(self):
        # make_json_safe drops "config" and "runtime" keys at any depth (it strips
        # LangGraph-injected objects); an artifact is application data, so they stay.
        artifact = {
            "chart": {"type": "bar", "config": {"axis": "y"}},
            "runtime": {"ms": 12},
            "series": [{"config": {"color": "red"}}],
        }
        msg = ToolMessage(id="t1", content="chart", tool_call_id="tc1", artifact=artifact)
        result = langchain_messages_to_agui([msg])
        assert result[0].metadata == {"langgraph": {"artifact": artifact}}

    def test_tool_message_artifact_with_unserializable_values_still_converts(self):
        class Opaque:
            __slots__ = ()

            def __repr__(self):
                return "<opaque>"

        class BrokenRepr:
            __slots__ = ()

            def __repr__(self):
                raise RuntimeError("no repr")

        cyclic: dict = {"name": "loop"}
        cyclic["self"] = cyclic
        cases = [
            ({"when": datetime(2026, 1, 2, 3, 4, 5), "tags": {"a"}},
             {"when": "2026-01-02T03:04:05", "tags": ["a"]}),
            ({"raw": b"\xff\xfe", "config": {"k": 1}}, {"raw": "__4=", "config": {"k": 1}}),
            ({"handle": Opaque()}, {"handle": "<opaque>"}),
            ({"handle": BrokenRepr()}, {"handle": "<unserializable BrokenRepr>"}),
            (cyclic, {"name": "loop", "self": "<recursive>"}),
        ]
        for artifact, expected in cases:
            msg = ToolMessage(id="t1", content="x", tool_call_id="tc1", artifact=artifact)
            result = langchain_messages_to_agui([msg])
            assert result[0].metadata == {"langgraph": {"artifact": expected}}
            json.dumps(result[0].metadata)

    def test_tool_message_without_artifact_has_no_metadata(self):
        msg = ToolMessage(id="t1", content="result", tool_call_id="tc1")
        result = langchain_messages_to_agui([msg])
        assert "metadata" not in result[0].model_dump(by_alias=True, exclude_none=True)

    def test_multimodal_human_message(self):
        msg = HumanMessage(
            id="m1",
            content=[
                {"type": "text", "text": "Look at this"},
                {"type": "image_url", "image_url": {"url": "https://example.com/img.png"}},
            ],
        )
        result = langchain_messages_to_agui([msg])
        content = result[0].content
        assert isinstance(content, list)
        assert content[0].type == "text"
        assert content[0].text == "Look at this"
        assert content[1].type == "image"
        assert content[1].source.type == "url"
        assert content[1].source.value == "https://example.com/img.png"

    def test_multimodal_data_url_parsed(self):
        msg = HumanMessage(
            id="m2",
            content=[
                {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64,abc123"}},
            ],
        )
        result = langchain_messages_to_agui([msg])
        content = result[0].content
        assert isinstance(content, list)
        assert content[0].type == "image"
        assert content[0].source.type == "data"
        assert content[0].source.mime_type == "image/jpeg"
        assert content[0].source.value == "abc123"

    def test_multimodal_plain_string_entry_preserved(self):
        msg = HumanMessage(
            id="m3",
            content=["hello", {"type": "text", "text": " world"}],
        )
        result = langchain_messages_to_agui([msg])
        content = result[0].content
        assert isinstance(content, list)
        assert len(content) == 2
        assert content[0].type == "text"
        assert content[0].text == "hello"
        assert content[1].type == "text"
        assert content[1].text == " world"


class TestRoundTrip(unittest.TestCase):
    """Tests that messages survive conversion in both directions."""

    def test_human_round_trip(self):
        original = AGUIUserMessage(id="rt1", role="user", content="Test message")
        lc = agui_messages_to_langchain([original])
        back = langchain_messages_to_agui(lc)
        assert back[0].role == "user"
        assert back[0].content == "Test message"
        assert back[0].id == "rt1"

    def test_assistant_with_tools_round_trip(self):
        original = AGUIAssistantMessage(
            id="rt2",
            role="assistant",
            content="",
            tool_calls=[
                AGUIToolCall(
                    id="tc1",
                    type="function",
                    function=AGUIFunctionCall(name="calc", arguments='{"x": 1}'),
                )
            ],
        )
        lc = agui_messages_to_langchain([original])
        back = langchain_messages_to_agui(lc)
        assert back[0].role == "assistant"
        assert len(back[0].tool_calls) == 1
        assert back[0].tool_calls[0].function.name == "calc"
        assert json.loads(back[0].tool_calls[0].function.arguments) == {"x": 1}

    def test_tool_message_round_trip(self):
        original = AGUIToolMessage(id="rt3", role="tool", content="done", tool_call_id="tc1")
        lc = agui_messages_to_langchain([original])
        back = langchain_messages_to_agui(lc)
        assert back[0].role == "tool"
        assert back[0].content == "done"
        assert back[0].tool_call_id == "tc1"


class TestNormalizeToolContent(unittest.TestCase):
    """Tests for normalize_tool_content()."""

    def test_string_passthrough(self):
        assert normalize_tool_content("hello") == "hello"

    def test_list_of_strings(self):
        assert normalize_tool_content(["a", "b"]) == "ab"

    def test_list_of_text_blocks(self):
        blocks = [{"type": "text", "text": "hello "}, {"type": "text", "text": "world"}]
        assert normalize_tool_content(blocks) == "hello world"

    def test_dict_serialized(self):
        result = normalize_tool_content({"key": "value"})
        assert json.loads(result) == {"key": "value"}

    def test_mixed_list(self):
        blocks = ["prefix", {"type": "text", "text": "content"}, {"type": "other", "data": 1}]
        result = normalize_tool_content(blocks)
        assert "prefix" in result
        assert "content" in result

    def test_empty_string(self):
        assert normalize_tool_content("") == ""

    def test_none_serialized(self):
        result = normalize_tool_content(None)
        assert result == "null"


class TestEdgeCases(unittest.TestCase):
    """Edge cases for conversion functions."""

    def test_empty_message_list(self):
        """Empty input → empty output, no exception."""
        assert agui_messages_to_langchain([]) == []
        assert langchain_messages_to_agui([]) == []

    def test_ai_message_with_list_content(self):
        """AI message with list content (text blocks) → text is extracted."""
        msg = AIMessage(id="a1", content=[{"type": "text", "text": "extracted"}])
        result = langchain_messages_to_agui([msg])
        assert result[0].content == "extracted"

    def test_ai_message_with_empty_content_string(self):
        """AI message with empty string content → empty string preserved."""
        msg = AIMessage(id="a2", content="")
        result = langchain_messages_to_agui([msg])
        assert result[0].content == ""

    def test_tool_message_with_list_content(self):
        """Tool message with list content → normalize_tool_content applied."""
        msg = ToolMessage(id="t1", content=[{"type": "text", "text": "ok"}], tool_call_id="tc1")
        result = langchain_messages_to_agui([msg])
        assert result[0].content == "ok"

    def test_human_message_name_preserved(self):
        """HumanMessage name field should be preserved in the AG-UI message."""
        msg = HumanMessage(id="h1", content="hi", name="alice")
        result = langchain_messages_to_agui([msg])
        assert result[0].name == "alice"

    def test_agui_assistant_message_no_tool_calls_converts(self):
        """AG-UI assistant message without tool_calls should produce an AIMessage with empty tool_calls."""
        msg = AGUIAssistantMessage(id="a3", role="assistant", content="plain text")
        result = agui_messages_to_langchain([msg])
        assert isinstance(result[0], AIMessage)
        assert result[0].tool_calls == []


class TestReasoningRoundTrip(unittest.TestCase):
    """Reasoning must survive AG-UI <-> LangChain conversion losslessly.

    An OpenAI reasoning model (Responses API) emits reasoning as a
    content block on the assistant AIMessage. AG-UI carries it as a separate
    ``role:"reasoning"`` message. Without a lossless converter pair, a stateless
    round-trip (no checkpoint to retain the block) drops the reasoning, so the
    model loses its own chain-of-thought on the next turn.
    """

    def test_reasoning_message_reattached_to_adjacent_assistant(self):
        """AG-UI -> LangChain: a reasoning message is folded into the following
        assistant AIMessage as a content block (not dropped, not a standalone
        message)."""
        msgs = [
            AGUIUserMessage(id="u1", role="user", content="Hi"),
            AGUIReasoningMessage(
                id="rs_abc", role="reasoning", content="step 1; step 2",
                encrypted_value="ENC123",
            ),
            AGUIAssistantMessage(id="a1", role="assistant", content="Hello"),
        ]
        result = agui_messages_to_langchain(msgs)

        # No standalone reasoning message — it's folded into the assistant.
        assert len(result) == 2
        assert isinstance(result[0], HumanMessage)
        assert isinstance(result[1], AIMessage)

        content = result[1].content
        assert isinstance(content, list), "assistant content should be a block list"
        reasoning_blocks = [
            b for b in content if isinstance(b, dict) and b.get("type") == "reasoning"
        ]
        assert len(reasoning_blocks) == 1
        rb = reasoning_blocks[0]
        assert rb["id"] == "rs_abc"
        assert rb.get("encrypted_content") == "ENC123"
        summary_text = " ".join(
            s.get("text", "") for s in rb.get("summary", []) if isinstance(s, dict)
        )
        assert "step 1" in summary_text
        # The assistant's own text is preserved alongside the reasoning block.
        text_blocks = [
            b for b in content
            if isinstance(b, dict) and b.get("type") == "text" and b.get("text") == "Hello"
        ]
        assert len(text_blocks) == 1

    def test_ai_reasoning_block_emitted_as_reasoning_message(self):
        """LangChain -> AG-UI: a reasoning content block becomes a ReasoningMessage
        placed before the assistant message, carrying the block id + encrypted
        content so it is stable across snapshots."""
        msg = AIMessage(
            id="a1",
            content=[
                {
                    "type": "reasoning",
                    "id": "rs_abc",
                    "summary": [{"type": "summary_text", "text": "step 1; step 2"}],
                    "encrypted_content": "ENC123",
                },
                {"type": "text", "text": "Hello"},
            ],
        )
        result = langchain_messages_to_agui([msg])

        assert len(result) == 2
        reasoning, assistant = result[0], result[1]
        assert reasoning.role == "reasoning"
        assert reasoning.id == "rs_abc"
        assert reasoning.content == "step 1; step 2"
        assert reasoning.encrypted_value == "ENC123"
        assert assistant.role == "assistant"
        assert assistant.content == "Hello"

    def test_reasoning_block_with_only_id_is_preserved(self):
        """Real OpenAI Responses (store=True) persists the reasoning block as
        just an ``rs_`` id with empty summary/content. The id is the round-trip
        handle, so it must still be surfaced and re-attached."""
        msg = AIMessage(
            id="a1",
            content=[
                {"type": "reasoning", "id": "rs_only", "summary": [], "content": []},
                {"type": "text", "text": "Done."},
            ],
        )
        agui = langchain_messages_to_agui([msg])
        reasoning_msgs = [m for m in agui if m.role == "reasoning"]
        assert len(reasoning_msgs) == 1
        assert reasoning_msgs[0].id == "rs_only"

        back = agui_messages_to_langchain(agui)
        blocks = [
            b for b in back[0].content
            if isinstance(b, dict) and b.get("type") == "reasoning"
        ]
        assert len(blocks) == 1
        assert blocks[0]["id"] == "rs_only"

    def test_reasoning_round_trips_losslessly(self):
        """langchain -> agui -> langchain preserves the reasoning block id and
        encrypted content on the assistant AIMessage."""
        original = AIMessage(
            id="a1",
            content=[
                {
                    "type": "reasoning",
                    "id": "rs_abc",
                    "summary": [{"type": "summary_text", "text": "because X implies Y"}],
                    "encrypted_content": "ENC123",
                },
                {"type": "text", "text": "The answer is 42."},
            ],
        )
        agui = langchain_messages_to_agui([original])
        back = agui_messages_to_langchain(agui)

        assert len(back) == 1
        assert isinstance(back[0], AIMessage)
        reasoning_blocks = [
            b for b in back[0].content
            if isinstance(b, dict) and b.get("type") == "reasoning"
        ]
        assert len(reasoning_blocks) == 1
        assert reasoning_blocks[0]["id"] == "rs_abc"
        assert reasoning_blocks[0].get("encrypted_content") == "ENC123"
        # The summary text (the human-readable chain-of-thought) must survive too,
        # not just the id/encrypted handle.
        summary_text = "".join(
            s.get("text", "") for s in reasoning_blocks[0].get("summary", [])
            if isinstance(s, dict)
        )
        assert "because X implies Y" in summary_text
        # The assistant's own text block survives alongside the reasoning.
        assert any(
            isinstance(b, dict) and b.get("type") == "text"
            and b.get("text") == "The answer is 42."
            for b in back[0].content
        )

    def test_multipart_summary_text_survives_round_trip(self):
        """A reasoning block with multiple summary parts keeps every part's text
        on the round-trip (joined, not dropped)."""
        original = AIMessage(
            id="a1",
            content=[
                {
                    "type": "reasoning",
                    "id": "rs_multi",
                    "summary": [
                        {"type": "summary_text", "text": "first part"},
                        {"type": "summary_text", "text": "second part"},
                    ],
                },
                {"type": "text", "text": "Answer."},
            ],
        )
        back = agui_messages_to_langchain(langchain_messages_to_agui([original]))
        block = next(
            b for b in back[0].content
            if isinstance(b, dict) and b.get("type") == "reasoning"
        )
        text = "".join(
            s.get("text", "") for s in block.get("summary", []) if isinstance(s, dict)
        )
        assert "first part" in text
        assert "second part" in text

    def test_multiple_idless_reasoning_blocks_get_distinct_ids(self):
        """Two reasoning blocks on one message that lack a provider id must not
        collapse onto a single shared fallback id."""
        msg = AIMessage(
            id="a1",
            content=[
                {"type": "reasoning", "summary": [{"text": "alpha"}]},
                {"type": "reasoning", "summary": [{"text": "beta"}]},
                {"type": "text", "text": "Done."},
            ],
        )
        reasoning_msgs = [m for m in langchain_messages_to_agui([msg]) if m.role == "reasoning"]
        assert len(reasoning_msgs) == 2
        assert reasoning_msgs[0].id != reasoning_msgs[1].id

    def test_reasoning_blocks_sharing_an_id_become_one_message(self):
        msg = AIMessage(
            id="a1",
            content=[
                {"type": "reasoning", "id": "rs_same", "summary": [{"type": "summary_text", "text": "First"}]},
                {
                    "type": "reasoning",
                    "id": "rs_same",
                    "summary": [{"type": "summary_text", "text": "Second"}],
                    "encrypted_content": "ENC",
                },
                {"type": "text", "text": "Done."},
            ],
        )
        reasoning_msgs = [m for m in langchain_messages_to_agui([msg]) if m.role == "reasoning"]
        assert [(m.id, m.content, m.encrypted_value) for m in reasoning_msgs] == [
            ("rs_same", "First\nSecond", "ENC")
        ]

    def test_two_reasoning_blocks_fold_onto_one_assistant(self):
        """Two reasoning messages buffered before a single assistant both fold
        onto it (exercises multi-block accumulation, not just one)."""
        msgs = [
            AGUIReasoningMessage(id="rs_1", role="reasoning", content="first"),
            AGUIReasoningMessage(id="rs_2", role="reasoning", content="second"),
            AGUIAssistantMessage(id="a1", role="assistant", content="Hello"),
        ]
        result = agui_messages_to_langchain(msgs)
        assert len(result) == 1
        reasoning_ids = [
            b["id"] for b in result[0].content
            if isinstance(b, dict) and b.get("type") == "reasoning"
        ]
        assert reasoning_ids == ["rs_1", "rs_2"]

    def test_orphan_reasoning_without_following_assistant_is_dropped(self):
        """Reasoning not immediately followed by an assistant has no message to
        attach to; it is intentionally dropped rather than materialized as a
        standalone message (which would loop under add_messages). This locks in
        that deliberate behavior."""
        # Trailing reasoning (no following assistant).
        trailing = agui_messages_to_langchain([
            AGUIUserMessage(id="u1", role="user", content="Hi"),
            AGUIReasoningMessage(id="rs_x", role="reasoning", content="orphan"),
        ])
        assert [type(m).__name__ for m in trailing] == ["HumanMessage"]

        # Reasoning followed by a non-assistant message.
        followed_by_user = agui_messages_to_langchain([
            AGUIReasoningMessage(id="rs_y", role="reasoning", content="orphan"),
            AGUIUserMessage(id="u1", role="user", content="Hi"),
        ])
        assert [type(m).__name__ for m in followed_by_user] == ["HumanMessage"]
