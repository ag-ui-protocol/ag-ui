"""Content carried on the ``finish_reason`` chunk must still stream (#3428).

Some providers put trailing text, the last tool-call argument fragment, or
reasoning on the same chunk that carries ``finish_reason``. The stream
handler used to return on sight of ``finish_reason`` — after recording token
usage, before looking at the chunk — so that content never reached the
client as streamed events. A bookkeeping-only final chunk (usage and
``finish_reason``, nothing else) keeps the old behaviour: it emits nothing
and leaves the open message for ``OnChatModelEnd`` to close.
"""
import unittest
from unittest.mock import MagicMock

from ag_ui.core import EventType
from ag_ui_langgraph.agent import LangGraphAgent
from ag_ui_langgraph.types import LangGraphEventTypes


def _fresh_active_run(run_id: str = "run-1") -> dict:
    return {
        "id": run_id,
        "thread_id": "t1",
        "mode": "start",
        "reasoning_process": None,
        "node_name": "agent",
        "has_function_streaming": False,
        "streamed_tool_call_ids": set(),
        "model_made_tool_call": False,
        "state_reliable": True,
        "manually_emitted_state": None,
        "schema_keys": {
            "input": ["messages", "tools"],
            "output": ["messages", "tools"],
            "config": [],
            "context": [],
        },
    }


def _make_agent():
    agent = LangGraphAgent(name="test", graph=MagicMock())
    agent.active_run = _fresh_active_run()
    dispatched = []

    def _dispatch(event):
        dispatched.append(event)
        return event

    agent._dispatch_event = _dispatch
    agent.dispatched = dispatched
    return agent


def _chunk(chunk_id, content="", tool_call_chunks=None, finish_reason=None):
    return {
        "event": LangGraphEventTypes.OnChatModelStream,
        "metadata": {"emit-messages": True, "emit-tool-calls": True},
        "data": {
            "chunk": {
                "id": chunk_id,
                "content": content,
                "tool_call_chunks": tool_call_chunks or [],
                "response_metadata": (
                    {"finish_reason": finish_reason} if finish_reason else {}
                ),
            }
        },
    }


def _model_end():
    return {
        "event": LangGraphEventTypes.OnChatModelEnd,
        "metadata": {"emit-messages": True, "emit-tool-calls": True},
        "data": {},
    }


async def _feed(agent, *events):
    for event in events:
        async for _ in agent._handle_single_event(event, {}):
            pass


def _types(agent):
    return [event.type for event in agent.dispatched]


def _deltas(agent, event_type):
    return "".join(
        event.delta for event in agent.dispatched if event.type == event_type
    )


class TestFinishReasonChunkContent(unittest.IsolatedAsyncioTestCase):
    async def test_trailing_text_on_the_finish_reason_chunk_streams(self):
        agent = _make_agent()
        await _feed(
            agent,
            _chunk("m1", content="Hello "),
            _chunk("m1", content="world", finish_reason="stop"),
            _model_end(),
        )
        self.assertEqual(_deltas(agent, EventType.TEXT_MESSAGE_CONTENT), "Hello world")
        self.assertEqual(
            _types(agent),
            [
                EventType.TEXT_MESSAGE_START,
                EventType.TEXT_MESSAGE_CONTENT,
                EventType.TEXT_MESSAGE_CONTENT,
                EventType.TEXT_MESSAGE_END,
            ],
        )

    async def test_all_text_on_a_single_finish_reason_chunk_streams(self):
        agent = _make_agent()
        await _feed(
            agent,
            _chunk("m1", content="only chunk", finish_reason="length"),
            _model_end(),
        )
        self.assertEqual(_deltas(agent, EventType.TEXT_MESSAGE_CONTENT), "only chunk")
        self.assertEqual(_types(agent)[0], EventType.TEXT_MESSAGE_START)
        self.assertEqual(_types(agent)[-1], EventType.TEXT_MESSAGE_END)

    async def test_final_tool_call_args_on_the_finish_reason_chunk_stream(self):
        agent = _make_agent()
        await _feed(
            agent,
            _chunk(
                "m1",
                tool_call_chunks=[
                    {"name": "lookup", "args": "", "id": "call-1", "index": 0}
                ],
            ),
            _chunk(
                "m1",
                tool_call_chunks=[
                    {"name": None, "args": '{"q": 1}', "id": None, "index": 0}
                ],
                finish_reason="tool_calls",
            ),
            _model_end(),
        )
        self.assertEqual(_deltas(agent, EventType.TOOL_CALL_ARGS), '{"q": 1}')
        self.assertEqual(
            _types(agent),
            [
                EventType.TOOL_CALL_START,
                EventType.TOOL_CALL_ARGS,
                EventType.TOOL_CALL_END,
            ],
        )

    async def test_reasoning_on_the_finish_reason_chunk_streams(self):
        agent = _make_agent()
        await _feed(
            agent,
            _chunk(
                "m1",
                content=[{"type": "reasoning", "reasoning": "thinking", "index": 0}],
                finish_reason="stop",
            ),
        )
        self.assertIn(EventType.REASONING_MESSAGE_CONTENT, _types(agent))
        self.assertEqual(
            _deltas(agent, EventType.REASONING_MESSAGE_CONTENT), "thinking"
        )

    async def test_encrypted_reasoning_on_the_finish_reason_chunk_streams(self):
        agent = _make_agent()
        await _feed(
            agent,
            _chunk(
                "m1",
                content=[{"type": "thinking", "thinking": "hmm", "index": 0}],
            ),
            _chunk(
                "m1",
                content=[{"type": "redacted_thinking", "data": "secret"}],
                finish_reason="stop",
            ),
        )
        encrypted = [
            event
            for event in agent.dispatched
            if event.type == EventType.REASONING_ENCRYPTED_VALUE
        ]
        self.assertEqual([event.encrypted_value for event in encrypted], ["secret"])

    async def test_encrypted_reasoning_without_a_process_stays_bookkeeping(self):
        # No reasoning process is open, so the encrypted block has nowhere to
        # attach; the final chunk must not close the open text message early.
        agent = _make_agent()
        await _feed(
            agent,
            _chunk("m1", content="Hi"),
            _chunk(
                "m1",
                content=[{"type": "redacted_thinking", "data": "secret"}],
                finish_reason="stop",
            ),
        )
        self.assertEqual(
            _types(agent),
            [EventType.TEXT_MESSAGE_START, EventType.TEXT_MESSAGE_CONTENT],
        )

    async def test_bookkeeping_only_finish_reason_chunk_emits_nothing(self):
        agent = _make_agent()
        await _feed(
            agent,
            _chunk("m1", content="Hi"),
            _chunk("m1", content="", finish_reason="stop"),
        )
        # The empty final chunk must not close the message early; that stays
        # OnChatModelEnd's job, as before.
        self.assertEqual(
            _types(agent),
            [EventType.TEXT_MESSAGE_START, EventType.TEXT_MESSAGE_CONTENT],
        )
        await _feed(agent, _model_end())
        self.assertEqual(_types(agent)[-1], EventType.TEXT_MESSAGE_END)


if __name__ == "__main__":
    unittest.main()
