"""A tool result's media reach the client as AG-UI parts, not as JSON text.

AG-UI 1.0 carries a tool result as a string or as a list of parts, media
included (``ToolMessage.content``, ``ToolCallResultEvent.content``). The adapter
flattened every tool result to one string: ``TOOL_CALL_RESULT`` carried an image
block as its JSON (the base64 shown as text), and ``MESSAGES_SNAPSHOT`` kept only
the first text block, so the image was gone after a reload. A result with media
now goes through the converter user messages use, live and in the snapshot; a
text-only result stays a string.

The tests run a real, fully offline graph through the adapter (the fake chat
model and graph of test_tool_error_result).
"""
import unittest
from unittest.mock import patch

from langchain_core.messages import ToolMessage
from langchain_core.tools import tool
from langgraph.prebuilt import ToolNode

from ag_ui.core import (
    EventType,
    ImageInputContent,
    InputContentDataSource,
    TextInputContent,
    ToolMessage as AGUIToolMessage,
    UserMessage,
)
from ag_ui_langgraph import utils
from ag_ui_langgraph.utils import agui_messages_to_langchain, langchain_messages_to_agui
from tests.test_tool_error_result import _make_agent, _run

PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="


@tool("get_weather")
def weather_chart(city: str) -> list:
    """Get weather as a chart."""
    return [
        {"type": "text", "text": f"Chart for {city}"},
        {"type": "image", "base64": PNG, "mime_type": "image/png"},
    ]


@tool("get_weather")
def weather_text_blocks(city: str) -> list:
    """Get weather as two text blocks."""
    return [{"type": "text", "text": "Sunny "}, {"type": "text", "text": f"in {city}"}]


@tool("get_weather")
def weather_chart_with_data(city: str) -> list:
    """Get weather as a chart and a block of another kind."""
    return [
        {"type": "image", "base64": PNG, "mime_type": "image/png"},
        {"type": "json", "json": {"city": city}},
    ]


def _result_and_snapshot(events):
    result = next(e for e in events if e.type == EventType.TOOL_CALL_RESULT)
    snapshot = [e for e in events if e.type == EventType.MESSAGES_SNAPSHOT][-1]
    stored = next(m for m in snapshot.messages
                  if m.role == "tool" and m.tool_call_id == result.tool_call_id)
    return result, stored


class TestToolResultMediaParts(unittest.IsolatedAsyncioTestCase):

    async def test_an_image_result_streams_and_reloads_as_parts(self):
        result, stored = _result_and_snapshot(await _run(_make_agent(ToolNode([weather_chart]))))
        expected = [
            TextInputContent(type="text", text="Chart for Paris"),
            ImageInputContent(type="image", source=InputContentDataSource(
                type="data", value=PNG, mime_type="image/png")),
        ]
        self.assertEqual(result.content, expected)
        self.assertEqual(stored.content, expected)

    async def test_a_text_only_result_stays_a_string(self):
        result, _ = _result_and_snapshot(await _run(_make_agent(ToolNode([weather_text_blocks]))))
        self.assertEqual(result.content, "Sunny in Paris")

    async def test_a_block_of_another_kind_beside_an_image_stays_json_text(self):
        result, _ = _result_and_snapshot(
            await _run(_make_agent(ToolNode([weather_chart_with_data]))))
        self.assertIsInstance(result.content[0], ImageInputContent)
        self.assertEqual(result.content[1],
                         TextInputContent(type="text", text='{"type": "json", "json": {"city": "Paris"}}'))


    async def test_an_image_result_the_client_sends_back_is_not_stored_twice(self):
        # ToolNode's message has no id: the client holds it under its tool_call_id while the
        # checkpoint holds a uuid, so only its content says the client's copy is an echo. The
        # client's copy carries the image as an image_url, the stored one as an image block.
        agent = _make_agent(ToolNode([weather_chart]))
        first = await _run(agent)
        result, _ = _result_and_snapshot(first)
        snapshot = [e for e in first if e.type == EventType.MESSAGES_SNAPSHOT][-1]
        resent = [*snapshot.messages, UserMessage(id="user-2", role="user", content="And Rome?")]
        second = await _run(agent, messages=resent, run_id="run-2")
        final = [e for e in second if e.type == EventType.MESSAGES_SNAPSHOT][-1]
        answers = [m for m in final.messages
                   if m.role == "tool" and m.tool_call_id == result.tool_call_id]
        self.assertEqual(len(answers), 1)

    async def test_an_sdk_without_parts_in_tool_results_gets_the_text(self):
        # ag-ui-protocol before 1.0 types a tool result's content as a string.
        with patch.object(utils, "TOOL_RESULT_PARTS_SUPPORTED", False):
            result, stored = _result_and_snapshot(
                await _run(_make_agent(ToolNode([weather_chart]))))
        self.assertIsInstance(result.content, str)
        self.assertIn("Chart for Paris", result.content)
        self.assertEqual(stored.content, "Chart for Paris")


class TestToolResultPartsRoundTrip(unittest.TestCase):

    def test_an_image_filename_survives_the_client_sending_the_result_back(self):
        stored = ToolMessage(id="tool-1", tool_call_id="call_1", content=[
            {"type": "image", "base64": PNG, "mime_type": "image/png", "filename": "chart.png"},
        ])
        [shown] = langchain_messages_to_agui([stored])
        self.assertEqual(shown.content[0].metadata, {"filename": "chart.png"})
        [back] = agui_messages_to_langchain([shown])
        self.assertEqual(langchain_messages_to_agui([back])[0].content, shown.content)

    def test_a_client_resent_tool_result_with_parts_becomes_langchain_blocks(self):
        sent = AGUIToolMessage(id="tool-1", role="tool", tool_call_id="call_1", content=[
            TextInputContent(type="text", text="Chart"),
            ImageInputContent(type="image", source=InputContentDataSource(
                type="data", value=PNG, mime_type="image/png")),
        ])
        [message] = agui_messages_to_langchain([sent])
        self.assertIsInstance(message, ToolMessage)
        self.assertEqual(message.content[0], {"type": "text", "text": "Chart"})
        # The image as the converter gives a user message's image: an inline image_url.
        self.assertEqual(message.content[1],
                         {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{PNG}"}})
        self.assertEqual(langchain_messages_to_agui([message])[0].content, sent.content)


if __name__ == "__main__":
    unittest.main()
