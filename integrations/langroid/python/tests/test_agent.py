"""Tests for the LangroidAgent adapter."""

import asyncio
import json
import unittest
from unittest.mock import MagicMock

from ag_ui.core import (
    PROTOCOL_VERSION,
    EventType,
    ImagePart,
    RunAgentInput,
    TextPart,
    UrlSource,
    UserMessage,
    ToolMessage as AgUiToolMessage,
    Tool,
)
from ag_ui.encoder import EventEncoder

from ag_ui_langroid.agent import LangroidAgent
from ag_ui_langroid.types import LangroidAgentConfig, ToolBehavior


def _collect_events(agent, input_data):
    """Helper to collect all events from an async iterator."""
    async def _run():
        events = []
        async for event in agent.run(input_data):
            events.append(event)
        return events
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(_run())
    finally:
        loop.close()


def _make_input(messages=None, thread_id="test-thread", run_id="test-run", state=None, tools=None):
    """Create a RunAgentInput with sensible defaults."""
    return RunAgentInput(
        thread_id=thread_id,
        run_id=run_id,
        messages=messages or [],
        state=state,
        tools=tools or [],
        context=[],
        forwarded_props={},
    )


def _make_user_message(content="Hello", msg_id="msg-1"):
    """Create a real UserMessage."""
    return UserMessage(id=msg_id, role="user", content=content)


class FakeLLMResponse:
    """A fake LLM response that only has 'content' (no tool attributes)."""
    def __init__(self, content):
        self.content = content


class FakeToolResponse:
    """A fake LLM response that looks like a Langroid ToolMessage."""
    def __init__(self, request, purpose="", **kwargs):
        self.request = request
        self.purpose = purpose
        for k, v in kwargs.items():
            setattr(self, k, v)


class FakeLangroidAgent:
    """A minimal fake Langroid ChatAgent for testing."""
    def __init__(self, response):
        self._response = response
        self.message_history = []

    def llm_response(self, msg):
        return self._response


class TestLangroidAgentInit(unittest.TestCase):
    """Test LangroidAgent initialization."""

    def test_basic_init(self):
        agent = LangroidAgent(agent=FakeLangroidAgent(None), name="test-agent")
        self.assertEqual(agent.name, "test-agent")
        self.assertEqual(agent.description, "")
        self.assertIsNotNone(agent.config)

    def test_init_with_description(self):
        agent = LangroidAgent(
            agent=FakeLangroidAgent(None),
            name="test-agent",
            description="A test agent",
        )
        self.assertEqual(agent.description, "A test agent")

    def test_init_with_config(self):
        config = LangroidAgentConfig(
            tool_behaviors={"tool1": ToolBehavior()},
        )
        agent = LangroidAgent(
            agent=FakeLangroidAgent(None),
            name="test-agent",
            config=config,
        )
        self.assertEqual(agent.config, config)


class TestLangroidAgentExtractUserMessage(unittest.TestCase):
    """Test _extract_user_message method."""

    def setUp(self):
        self.agent = LangroidAgent(agent=FakeLangroidAgent(None), name="test")

    def test_no_messages_returns_default(self):
        result = self.agent._extract_user_message(None)
        self.assertEqual(result, "Hello")

    def test_empty_list_returns_default(self):
        result = self.agent._extract_user_message([])
        self.assertEqual(result, "Hello")

    def test_extracts_latest_user_message(self):
        msg1 = _make_user_message("First message", "m1")
        msg2 = _make_user_message("Second message", "m2")
        result = self.agent._extract_user_message([msg1, msg2])
        self.assertEqual(result, "Second message")

    def test_skips_non_user_messages(self):
        assistant_msg = MagicMock()
        assistant_msg.role = "assistant"
        assistant_msg.content = "I am assistant"

        user_msg = _make_user_message("User says hi")
        result = self.agent._extract_user_message([user_msg, assistant_msg])
        self.assertEqual(result, "User says hi")

    def test_multimodal_content_list(self):
        msg = MagicMock()
        msg.role = "user"
        msg.content = [
            {"text": "Part 1"},
            {"text": "Part 2"},
        ]
        result = self.agent._extract_user_message([msg])
        self.assertEqual(result, "Part 1 Part 2")

    def test_multimodal_content_string_list(self):
        msg = MagicMock()
        msg.role = "user"
        msg.content = ["Hello", "World"]
        result = self.agent._extract_user_message([msg])
        self.assertEqual(result, "Hello World")

    def test_text_part_models_from_parsed_input(self):
        # Regression: parsed 1.0 input carries TextPart models, not dicts, and
        # used to collapse to the literal prompt "Hello".
        input_data = RunAgentInput.model_validate({
            "threadId": "t",
            "runId": "r",
            "messages": [{
                "id": "m1",
                "role": "user",
                "content": [
                    {"type": "text", "text": "What is"},
                    {"type": "text", "text": "the weather?"},
                ],
            }],
            "tools": [],
            "context": [],
            "forwardedProps": {},
        })
        self.assertIsInstance(input_data.messages[0].content[0], TextPart)
        result = self.agent._extract_user_message(input_data.messages)
        self.assertEqual(result, "What is the weather?")

    def test_media_parts_are_dropped_with_warning(self):
        msg = _make_user_message([
            TextPart(text="Describe this"),
            ImagePart(source=UrlSource(value="https://example.com/cat.png")),
        ])
        with self.assertLogs("ag_ui_langroid.agent", level="WARNING") as logs:
            result = self.agent._extract_user_message([msg])
        self.assertEqual(result, "Describe this")
        self.assertTrue(any("image" in line for line in logs.output))

    def test_run_forwards_text_part_content_to_llm(self):
        received = []

        class TrackingAgent:
            message_history = []

            def llm_response(self, msg):
                received.append(msg)
                return FakeLLMResponse("ok")

        agent = LangroidAgent(agent=TrackingAgent(), name="test")
        msg = _make_user_message([TextPart(text="Hi"), TextPart(text="there")])
        _collect_events(agent, _make_input(messages=[msg]))
        self.assertEqual(received, ["Hi there"])


class TestLangroidAgentRunLifecycle(unittest.TestCase):
    """Test the run method event lifecycle."""

    def test_emits_run_started_and_finished(self):
        fake = FakeLangroidAgent(FakeLLMResponse("Hello there!"))
        agent = LangroidAgent(agent=fake, name="test")
        input_data = _make_input(messages=[_make_user_message("Hi")])
        events = _collect_events(agent, input_data)

        event_types = [e.type for e in events]
        self.assertEqual(event_types[0], EventType.RUN_STARTED)
        self.assertEqual(event_types[-1], EventType.RUN_FINISHED)

    def test_run_started_declares_protocol_version(self):
        fake = FakeLangroidAgent(FakeLLMResponse("Hello there!"))
        agent = LangroidAgent(agent=fake, name="test")
        events = _collect_events(agent, _make_input(messages=[_make_user_message("Hi")]))

        run_started = events[0]
        self.assertEqual(run_started.type, EventType.RUN_STARTED)
        self.assertEqual(run_started.protocol_version, PROTOCOL_VERSION)
        self.assertEqual(run_started.protocol_version, "1.0")
        wire = json.loads(EventEncoder().encode(run_started).removeprefix("data: ").strip())
        self.assertEqual(wire["protocolVersion"], "1.0")

    def test_emits_text_message_events(self):
        fake = FakeLangroidAgent(FakeLLMResponse("Hello there!"))
        agent = LangroidAgent(agent=fake, name="test")
        input_data = _make_input(messages=[_make_user_message("Hi")])
        events = _collect_events(agent, input_data)

        event_types = [e.type for e in events]
        self.assertIn(EventType.TEXT_MESSAGE_START, event_types)
        self.assertIn(EventType.TEXT_MESSAGE_CONTENT, event_types)
        self.assertIn(EventType.TEXT_MESSAGE_END, event_types)

        content_events = [e for e in events if e.type == EventType.TEXT_MESSAGE_CONTENT]
        full_content = "".join(e.delta for e in content_events)
        self.assertEqual(full_content, "Hello there!")

    def test_emits_state_snapshot_from_input_state(self):
        fake = FakeLangroidAgent(FakeLLMResponse("Ok"))
        agent = LangroidAgent(agent=fake, name="test")
        input_data = _make_input(
            messages=[_make_user_message("Hi")],
            state={"count": 5, "items": ["a", "b"]},
        )
        events = _collect_events(agent, input_data)

        snapshot_events = [e for e in events if e.type == EventType.STATE_SNAPSHOT]
        self.assertEqual(len(snapshot_events), 1)
        self.assertEqual(snapshot_events[0].snapshot, {"count": 5, "items": ["a", "b"]})

    def test_state_snapshot_excludes_messages_key(self):
        fake = FakeLangroidAgent(FakeLLMResponse("Ok"))
        agent = LangroidAgent(agent=fake, name="test")
        input_data = _make_input(
            messages=[_make_user_message("Hi")],
            state={"count": 5, "messages": ["should be excluded"]},
        )
        events = _collect_events(agent, input_data)

        snapshot_events = [e for e in events if e.type == EventType.STATE_SNAPSHOT]
        self.assertEqual(len(snapshot_events), 1)
        self.assertNotIn("messages", snapshot_events[0].snapshot)

    def test_no_state_snapshot_when_state_is_none(self):
        fake = FakeLangroidAgent(FakeLLMResponse("Ok"))
        agent = LangroidAgent(agent=fake, name="test")
        input_data = _make_input(messages=[_make_user_message("Hi")])
        events = _collect_events(agent, input_data)

        snapshot_events = [e for e in events if e.type == EventType.STATE_SNAPSHOT]
        self.assertEqual(len(snapshot_events), 0)

    def test_emits_error_when_llm_returns_none(self):
        fake = FakeLangroidAgent(None)
        agent = LangroidAgent(agent=fake, name="test")
        input_data = _make_input(messages=[_make_user_message("Hi")])
        events = _collect_events(agent, input_data)

        event_types = [e.type for e in events]
        self.assertIn(EventType.RUN_STARTED, event_types)
        self.assertIn(EventType.RUN_ERROR, event_types)

    def test_emits_error_when_agent_has_no_llm_response(self):
        class BareAgent:
            pass
        agent = LangroidAgent(agent=BareAgent(), name="test")
        input_data = _make_input(messages=[_make_user_message("Hi")])
        events = _collect_events(agent, input_data)

        event_types = [e.type for e in events]
        self.assertIn(EventType.RUN_STARTED, event_types)
        self.assertIn(EventType.RUN_ERROR, event_types)


class TestLangroidAgentFrontendTools(unittest.TestCase):
    """Test frontend tool call event emission."""

    def test_frontend_tool_emits_tool_events(self):
        tool_response = FakeToolResponse(
            request="change_background",
            purpose="Change the chat background color",
            color="blue",
        )
        fake = FakeLangroidAgent(tool_response)

        tools = [
            Tool(name="change_background", description="Change bg", parameters={}),
        ]

        agent = LangroidAgent(agent=fake, name="test")
        input_data = _make_input(
            messages=[_make_user_message("Change background to blue")],
            tools=tools,
        )
        events = _collect_events(agent, input_data)

        event_types = [e.type for e in events]
        self.assertIn(EventType.TOOL_CALL_START, event_types)
        self.assertIn(EventType.TOOL_CALL_ARGS, event_types)
        self.assertIn(EventType.TOOL_CALL_END, event_types)
        self.assertIn(EventType.RUN_FINISHED, event_types)

        start_event = next(e for e in events if e.type == EventType.TOOL_CALL_START)
        self.assertEqual(start_event.tool_call_name, "change_background")

        args_event = next(e for e in events if e.type == EventType.TOOL_CALL_ARGS)
        args = json.loads(args_event.delta)
        self.assertEqual(args["color"], "blue")


class TestLangroidAgentStateContextBuilder(unittest.TestCase):
    """Test state context builder integration."""

    def test_state_context_builder_is_applied(self):
        class TrackingAgent:
            """Agent that records what message was passed to llm_response."""
            def __init__(self):
                self.message_history = []
                self.last_input = None

            def llm_response(self, msg):
                self.last_input = msg
                return FakeLLMResponse("Got it")

        tracking_agent = TrackingAgent()

        def builder(input_data, msg):
            return f"[STATE: count=5] {msg}"

        config = LangroidAgentConfig(state_context_builder=builder)
        agent = LangroidAgent(agent=tracking_agent, name="test", config=config)
        input_data = _make_input(messages=[_make_user_message("Hi")])
        _collect_events(agent, input_data)

        self.assertIn("[STATE: count=5]", tracking_agent.last_input)


class TestLangroidAgentThreading(unittest.TestCase):
    """Test thread-based agent instance management."""

    def test_same_thread_reuses_agent(self):
        fake = FakeLangroidAgent(FakeLLMResponse("Ok"))
        agent = LangroidAgent(agent=fake, name="test")

        input1 = _make_input(thread_id="thread-1", messages=[_make_user_message("Hi")])
        _collect_events(agent, input1)

        input2 = _make_input(thread_id="thread-1", messages=[_make_user_message("Hello again", "m2")])
        _collect_events(agent, input2)

        self.assertEqual(len(agent._agents_by_thread), 1)
        self.assertIn("thread-1", agent._agents_by_thread)

    def test_different_threads_get_separate_agents(self):
        fake = FakeLangroidAgent(FakeLLMResponse("Ok"))
        agent = LangroidAgent(agent=fake, name="test")

        input1 = _make_input(thread_id="thread-1", messages=[_make_user_message("Hi")])
        _collect_events(agent, input1)

        input2 = _make_input(thread_id="thread-2", messages=[_make_user_message("Hello", "m2")])
        _collect_events(agent, input2)

        self.assertEqual(len(agent._agents_by_thread), 2)


class TestLangroidAgentPendingToolResult(unittest.TestCase):
    """Test handling of pending tool results."""

    def test_tool_result_message_sends_empty_to_llm(self):
        class TrackingAgent:
            def __init__(self):
                self.message_history = []
                self.last_input = None

            def llm_response(self, msg):
                self.last_input = msg
                return FakeLLMResponse("Based on the weather data...")

        tracking_agent = TrackingAgent()
        agent = LangroidAgent(agent=tracking_agent, name="test")

        user_msg = _make_user_message("What's the weather?")
        tool_msg = AgUiToolMessage(
            id="tool-msg-1",
            role="tool",
            content='{"temperature": 72}',
            tool_call_id="tc-123",
        )

        input_data = _make_input(messages=[user_msg, tool_msg])
        _collect_events(agent, input_data)

        self.assertEqual(tracking_agent.last_input, "")


class TestLangroidAgentBackendToolDemoCoupling(unittest.TestCase):
    """Characterization tests pinning the hardcoded Dojo-demo backend tool
    response generation in ``LangroidAgent.run``.

    The ``run`` method contains tool-name-specific natural-language response
    synthesis (``get_weather``, ``render_chart``, ``generate_recipe``) that is
    coupled to the AG-UI Dojo demo tools. These tests guard the current
    behavior so any future decoupling/generalization can be done safely with a
    regression net rather than by guesswork. See PR description for the flagged
    follow-up and the exact agent.py line ranges involved.
    """

    def _run_backend_tool(self, request, handler_result, **tool_kwargs):
        tool_response = FakeToolResponse(request=request, **tool_kwargs)

        class BackendAgent:
            def __init__(self, response, result):
                self._response = response
                self._result = result
                self.message_history = []

            def llm_response(self, msg):
                return self._response

        agent_impl = BackendAgent(tool_response, handler_result)
        # Attach the named backend handler dynamically so it is treated as a
        # backend (not frontend) tool.
        setattr(agent_impl, request, lambda msg: handler_result)

        agui_agent = LangroidAgent(agent=agent_impl, name="test")
        input_data = _make_input(
            messages=[_make_user_message(f"call {request}")],
            tools=[],  # no frontend tools -> backend path
        )
        events = _collect_events(agui_agent, input_data)
        text = "".join(
            e.delta for e in events if e.type == EventType.TEXT_MESSAGE_CONTENT
        )
        return events, text

    def test_get_weather_produces_demo_specific_response(self):
        weather = {
            "location": "NYC",
            "temperature": 72,
            "conditions": "sunny",
            "humidity": 40,
            "wind_speed": 5,
            "feels_like": 70,
        }
        events, text = self._run_backend_tool(
            "get_weather", weather, location="NYC"
        )

        event_types = [e.type for e in events]
        self.assertIn(EventType.TOOL_CALL_START, event_types)
        self.assertIn(EventType.TOOL_CALL_RESULT, event_types)
        # Hardcoded demo template (agent.py get_weather branch).
        self.assertEqual(
            text,
            "The current weather in NYC is 72°F with sunny conditions. "
            "The wind speed is 5 mph, and the humidity level is at 40%. "
            "It feels like 70°F.",
        )

    def test_render_chart_produces_demo_specific_response(self):
        # Use a ``message`` that differs from the ``chart_type``-derived
        # fallback (``f"{chart_type} chart has been rendered"``) so this test
        # proves the ``message`` key takes precedence rather than the code
        # falling through to the default. With chart_type="pie", the fallback
        # would be "pie chart has been rendered" -- the assertion below would
        # fail if message were ignored.
        chart = {
            "chart_type": "pie",
            "status": "completed",
            "message": "bar chart has been rendered",
        }
        events, text = self._run_backend_tool("render_chart", chart)

        event_types = [e.type for e in events]
        self.assertIn(EventType.TOOL_CALL_RESULT, event_types)
        # Hardcoded demo template (agent.py render_chart branch): the provided
        # ``message`` is honored verbatim, not the chart_type fallback.
        self.assertEqual(text, "bar chart has been rendered.")

    def test_generate_recipe_produces_demo_specific_response(self):
        # The generate_recipe branch (agent.py ~642-659) reads the recipe from
        # the *tool args* (tool_args.get("recipe")), not the handler result,
        # and selects one of four sub-templates based on whether ingredients
        # and/or instructions are present. This pins the both-present branch.
        recipe = {
            "title": "Pancakes",
            "ingredients": ["flour", "eggs"],
            "instructions": ["mix", "cook"],
        }
        events, text = self._run_backend_tool(
            "generate_recipe", {"status": "completed"}, recipe=recipe
        )

        event_types = [e.type for e in events]
        self.assertIn(EventType.TOOL_CALL_RESULT, event_types)
        # Hardcoded demo template (agent.py generate_recipe branch): title is
        # lowercased and the ingredients-and-instructions sub-template is used.
        self.assertEqual(
            text,
            "I created a complete pancakes recipe based on the existing "
            "ingredients and instructions.",
        )


class TestLangroidAgentPatchPendingToolCall(unittest.TestCase):
    """Regression tests for _patch_pending_tool_call (#3706)."""

    @staticmethod
    def _fake_langroid_modules():
        import enum
        import types
        from dataclasses import dataclass
        from typing import Any

        class Role(str, enum.Enum):
            SYSTEM = "system"
            USER = "user"
            ASSISTANT = "assistant"
            TOOL = "tool"

        @dataclass
        class LLMMessage:
            role: Any = Role.USER
            content: str = ""
            tool_call_id: str = ""
            tool_calls: Any = None
            oai_tool_calls: Any = None

        base_mod = types.ModuleType("langroid.language_models.base")
        base_mod.LLMMessage = LLMMessage
        base_mod.Role = Role

        lm_mod = types.ModuleType("langroid.language_models")
        lm_mod.base = base_mod

        root_mod = types.ModuleType("langroid")
        root_mod.language_models = lm_mod

        modules = {
            "langroid": root_mod,
            "langroid.language_models": lm_mod,
            "langroid.language_models.base": base_mod,
        }
        return modules, Role, LLMMessage

    @staticmethod
    def _make_oai_call(call_id, name="show_a", arguments="{}"):
        from types import SimpleNamespace

        return SimpleNamespace(
            id=call_id,
            function=SimpleNamespace(name=name, arguments=arguments),
        )

    @staticmethod
    def _tool_result_ids(history):
        ids = []
        for msg in history:
            role = getattr(msg, "role", None)
            if getattr(role, "value", role) == "tool":
                ids.append(getattr(msg, "tool_call_id", None))
        return ids

    def test_json_turn_after_answered_native_call_does_not_duplicate_result(self):
        import sys
        from types import SimpleNamespace
        from unittest.mock import patch

        modules, Role, LLMMessage = self._fake_langroid_modules()
        call_a = self._make_oai_call("A", name="show_a")

        class ScriptedAgent:
            def __init__(self):
                self.message_history = []
                self.oai_tool_calls = []
                self.turn = 0

            def llm_response(self, msg):
                self.turn += 1
                self.message_history.append(LLMMessage(role=Role.USER, content=msg))
                if self.turn == 1:
                    self.message_history.append(
                        LLMMessage(role=Role.ASSISTANT, content="", oai_tool_calls=[call_a])
                    )
                    self.oai_tool_calls = [call_a]
                    return SimpleNamespace(content="", oai_tool_calls=[call_a])
                payload = '{"request":"show_b"}'
                self.message_history.append(LLMMessage(role=Role.ASSISTANT, content=payload))
                return FakeLLMResponse(payload)

        tools = [
            Tool(name="show_a", description="Show A", parameters={}),
            Tool(name="show_b", description="Show B", parameters={}),
        ]

        with patch.dict(sys.modules, modules):
            backend = ScriptedAgent()
            agent = LangroidAgent(agent=backend, name="test")

            events1 = _collect_events(
                agent,
                _make_input(messages=[_make_user_message("first", "u1")], tools=tools),
            )
            self.assertEqual(
                next(e for e in events1 if e.type == EventType.TOOL_CALL_START).tool_call_name,
                "show_a",
            )
            self.assertEqual(self._tool_result_ids(backend.message_history), ["A"])
            self.assertEqual(backend.oai_tool_calls, [])

            events2 = _collect_events(
                agent,
                _make_input(messages=[_make_user_message("second", "u2")], tools=tools),
            )
            self.assertEqual(
                next(e for e in events2 if e.type == EventType.TOOL_CALL_START).tool_call_name,
                "show_b",
            )
            self.assertEqual(self._tool_result_ids(backend.message_history), ["A"])

            events3 = _collect_events(
                agent,
                _make_input(messages=[_make_user_message("third", "u3")], tools=tools),
            )
            self.assertEqual(
                next(e for e in events3 if e.type == EventType.TOOL_CALL_START).tool_call_name,
                "show_b",
            )
            self.assertEqual(self._tool_result_ids(backend.message_history), ["A"])

    def test_native_call_on_later_turn_patches_only_new_call(self):
        import sys
        from types import SimpleNamespace
        from unittest.mock import patch

        modules, Role, LLMMessage = self._fake_langroid_modules()
        call_a = self._make_oai_call("A", name="show_a")
        call_b = self._make_oai_call("B", name="show_b")

        with patch.dict(sys.modules, modules):
            backend = SimpleNamespace(
                message_history=[
                    LLMMessage(role=Role.USER, content="one"),
                    LLMMessage(role=Role.ASSISTANT, oai_tool_calls=[call_a]),
                    LLMMessage(role=Role.TOOL, content="Done", tool_call_id="A"),
                    LLMMessage(role=Role.USER, content="two"),
                    LLMMessage(role=Role.ASSISTANT, oai_tool_calls=[call_b]),
                ],
                oai_tool_calls=[call_b],
            )
            LangroidAgent._patch_pending_tool_call(backend, "show_b")
            self.assertEqual(self._tool_result_ids(backend.message_history), ["A", "B"])
            self.assertEqual(backend.oai_tool_calls, [])

    def test_already_answered_call_is_skipped_for_enum_and_string_tool_roles(self):
        import enum
        import sys
        from types import SimpleNamespace
        from unittest.mock import patch

        class PlainToolRole(enum.Enum):
            TOOL = "tool"

        modules, Role, LLMMessage = self._fake_langroid_modules()
        call_a = self._make_oai_call("A", name="show_a")

        for label, tool_role in [
            ("str_enum", Role.TOOL),
            ("literal_str", "tool"),
            ("plain_enum", PlainToolRole.TOOL),
        ]:
            with self.subTest(role=label), patch.dict(sys.modules, modules):
                backend = SimpleNamespace(
                    message_history=[
                        LLMMessage(role=Role.USER, content="one"),
                        LLMMessage(role=Role.ASSISTANT, oai_tool_calls=[call_a]),
                        LLMMessage(role=tool_role, content="real result", tool_call_id="A"),
                    ],
                    oai_tool_calls=[call_a],
                )
                LangroidAgent._patch_pending_tool_call(backend, "show_b")
                self.assertEqual(self._tool_result_ids(backend.message_history), ["A"])
                self.assertEqual(backend.oai_tool_calls, [call_a])

        with self.subTest(case="roleless_followup_message"), patch.dict(sys.modules, modules):
            backend = SimpleNamespace(
                message_history=[
                    SimpleNamespace(oai_tool_calls=[call_a]),
                    SimpleNamespace(role=Role.TOOL, content="real result", tool_call_id="A"),
                    SimpleNamespace(content='{"request":"show_b"}'),
                ],
                oai_tool_calls=[call_a],
            )
            LangroidAgent._patch_pending_tool_call(backend, "show_b")
            self.assertEqual(self._tool_result_ids(backend.message_history), ["A"])
            self.assertEqual(backend.oai_tool_calls, [call_a])

    def test_tool_calls_attr_and_oai_tool_calls_fallback(self):
        import sys
        from types import SimpleNamespace
        from unittest.mock import patch

        modules, Role, LLMMessage = self._fake_langroid_modules()
        call_a = self._make_oai_call("A", name="show_a")

        cases = [
            ("tool_calls_answered", [call_a], None, True, ["A"]),
            ("tool_calls_unanswered", [call_a], None, False, ["A"]),
            ("empty_tool_calls_oai_answered", [], [call_a], True, ["A"]),
            ("empty_tool_calls_oai_unanswered", [], [call_a], False, ["A"]),
        ]
        for label, tc, oai_tc, answered, expected_ids in cases:
            with self.subTest(case=label), patch.dict(sys.modules, modules):
                history = [
                    LLMMessage(role=Role.USER, content="one"),
                    LLMMessage(role=Role.ASSISTANT, tool_calls=tc, oai_tool_calls=oai_tc),
                ]
                if answered:
                    history.append(
                        LLMMessage(role=Role.TOOL, content="Done", tool_call_id="A")
                    )
                backend = SimpleNamespace(message_history=history, oai_tool_calls=[call_a])
                LangroidAgent._patch_pending_tool_call(backend, "show_a")
                self.assertEqual(self._tool_result_ids(backend.message_history), expected_ids)

    def test_unanswered_earlier_call_not_patched_on_json_assistant_turn(self):
        import sys
        from types import SimpleNamespace
        from unittest.mock import patch

        modules, Role, LLMMessage = self._fake_langroid_modules()
        call_a = self._make_oai_call("A", name="show_a")

        with patch.dict(sys.modules, modules):
            backend = SimpleNamespace(
                message_history=[
                    LLMMessage(role=Role.USER, content="one"),
                    LLMMessage(role=Role.ASSISTANT, oai_tool_calls=[call_a]),
                    LLMMessage(role=Role.USER, content="two"),
                    LLMMessage(role=Role.ASSISTANT, content='{"request":"show_b"}'),
                ],
                oai_tool_calls=[call_a],
            )
            LangroidAgent._patch_pending_tool_call(backend, "show_b")
            self.assertEqual(self._tool_result_ids(backend.message_history), [])
            self.assertEqual(backend.oai_tool_calls, [call_a])

    def test_multi_tool_call_message_keeps_first_call_only_semantics(self):
        import sys
        from types import SimpleNamespace
        from unittest.mock import patch

        modules, Role, LLMMessage = self._fake_langroid_modules()
        call_a = self._make_oai_call("A", name="show_a")
        call_b = self._make_oai_call("B", name="show_b")

        with self.subTest(case="both_unanswered"), patch.dict(sys.modules, modules):
            backend = SimpleNamespace(
                message_history=[
                    LLMMessage(role=Role.USER, content="one"),
                    LLMMessage(role=Role.ASSISTANT, oai_tool_calls=[call_a, call_b]),
                ],
                oai_tool_calls=[call_a, call_b],
            )
            LangroidAgent._patch_pending_tool_call(backend, "show_a")
            self.assertEqual(self._tool_result_ids(backend.message_history), ["A"])
            self.assertEqual([t.id for t in backend.oai_tool_calls], ["B"])

        with self.subTest(case="first_answered_no_later_assistant"), patch.dict(sys.modules, modules):
            backend = SimpleNamespace(
                message_history=[
                    LLMMessage(role=Role.USER, content="one"),
                    LLMMessage(role=Role.ASSISTANT, oai_tool_calls=[call_a, call_b]),
                    LLMMessage(role=Role.TOOL, content="Done", tool_call_id="A"),
                ],
                oai_tool_calls=[call_b],
            )
            LangroidAgent._patch_pending_tool_call(backend, "show_c")
            self.assertEqual(self._tool_result_ids(backend.message_history), ["A"])
            self.assertEqual([t.id for t in backend.oai_tool_calls], ["B"])

        with self.subTest(case="first_answered_then_json_turn"), patch.dict(sys.modules, modules):
            backend = SimpleNamespace(
                message_history=[
                    LLMMessage(role=Role.USER, content="one"),
                    LLMMessage(role=Role.ASSISTANT, oai_tool_calls=[call_a, call_b]),
                    LLMMessage(role=Role.TOOL, content="Done", tool_call_id="A"),
                    LLMMessage(role=Role.USER, content="two"),
                    LLMMessage(role=Role.ASSISTANT, content='{"request":"show_c"}'),
                ],
                oai_tool_calls=[call_b],
            )
            LangroidAgent._patch_pending_tool_call(backend, "show_c")
            self.assertEqual(self._tool_result_ids(backend.message_history), ["A"])
            self.assertEqual([t.id for t in backend.oai_tool_calls], ["B"])

        with self.subTest(case="both_answered"), patch.dict(sys.modules, modules):
            backend = SimpleNamespace(
                message_history=[
                    LLMMessage(role=Role.USER, content="one"),
                    LLMMessage(role=Role.ASSISTANT, oai_tool_calls=[call_a, call_b]),
                    LLMMessage(role=Role.TOOL, content="Done", tool_call_id="A"),
                    LLMMessage(role=Role.TOOL, content="Done", tool_call_id="B"),
                    LLMMessage(role=Role.USER, content="two"),
                    LLMMessage(role=Role.ASSISTANT, content='{"request":"show_c"}'),
                ],
                oai_tool_calls=[],
            )
            LangroidAgent._patch_pending_tool_call(backend, "show_c")
            self.assertEqual(self._tool_result_ids(backend.message_history), ["A", "B"])

    def test_empty_or_missing_tool_call_id_is_not_wildcard_answered(self):
        import sys
        from types import SimpleNamespace
        from unittest.mock import patch

        modules, Role, LLMMessage = self._fake_langroid_modules()

        cases = [
            ("real_id_with_empty_result", "A", "", ["", "A"]),
            ("real_id_with_none_result", "A", None, [None, "A"]),
            ("real_id_with_other_result", "A", "OTHER", ["OTHER", "A"]),
            ("empty_id_with_empty_result", "", "", ["", ""]),
            ("empty_id_with_other_result", "", "X", ["X", ""]),
            ("none_id_with_none_result", None, None, [None, ""]),
        ]
        for label, call_id, existing_id, expected_ids in cases:
            with self.subTest(case=label), patch.dict(sys.modules, modules):
                call = self._make_oai_call(call_id, name="show_a")
                backend = SimpleNamespace(
                    message_history=[
                        LLMMessage(role=Role.USER, content="one"),
                        LLMMessage(role=Role.ASSISTANT, oai_tool_calls=[call]),
                        LLMMessage(role=Role.TOOL, content="other", tool_call_id=existing_id),
                    ],
                    oai_tool_calls=[call],
                )
                LangroidAgent._patch_pending_tool_call(backend, "show_a")
                self.assertEqual(self._tool_result_ids(backend.message_history), expected_ids)

        with self.subTest(case="none_id_does_not_clear_idless_pending_call"), patch.dict(sys.modules, modules):
            call_none = self._make_oai_call(None, name="show_a")
            call_other_none = self._make_oai_call(None, name="show_b")
            backend = SimpleNamespace(
                message_history=[
                    LLMMessage(role=Role.USER, content="one"),
                    LLMMessage(role=Role.ASSISTANT, oai_tool_calls=[call_none]),
                ],
                oai_tool_calls=[call_none, call_other_none],
            )
            LangroidAgent._patch_pending_tool_call(backend, "show_a")
            self.assertEqual(self._tool_result_ids(backend.message_history), [""])
            self.assertEqual(len(backend.oai_tool_calls), 2)

        with self.subTest(case="empty_id_not_repatched_on_json_assistant_turn"), patch.dict(sys.modules, modules):
            call_empty = self._make_oai_call("", name="show_a")
            backend = SimpleNamespace(
                message_history=[
                    LLMMessage(role=Role.USER, content="one"),
                    LLMMessage(role=Role.ASSISTANT, oai_tool_calls=[call_empty]),
                    LLMMessage(role=Role.TOOL, content="Done", tool_call_id=""),
                    LLMMessage(role=Role.USER, content="two"),
                    LLMMessage(role=Role.ASSISTANT, content='{"request":"show_b"}'),
                ],
                oai_tool_calls=[],
            )
            LangroidAgent._patch_pending_tool_call(backend, "show_b")
            self.assertEqual(self._tool_result_ids(backend.message_history), [""])

    def test_fresh_json_only_turn_adds_no_tool_result(self):
        import sys
        from types import SimpleNamespace
        from unittest.mock import patch

        modules, Role, LLMMessage = self._fake_langroid_modules()

        with patch.dict(sys.modules, modules):
            backend = SimpleNamespace(
                message_history=[
                    LLMMessage(role=Role.USER, content="one"),
                    LLMMessage(role=Role.ASSISTANT, content='{"request":"show_a"}'),
                ],
                oai_tool_calls=[],
            )
            LangroidAgent._patch_pending_tool_call(backend, "show_a")
            self.assertEqual(self._tool_result_ids(backend.message_history), [])


if __name__ == "__main__":
    unittest.main()
