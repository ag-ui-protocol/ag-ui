"""Payload on the chunk that carries ``finish_reason`` must be streamed (#3428).

Some providers put the last text or tool-call args on the same chunk as
``finish_reason``. The adapter used to skip that chunk, so the client saw the
missing part only in the final MESSAGES_SNAPSHOT.

The tests run a real, fully offline graph through the adapter, with a chat
model that replays scripted chunks.
"""
import unittest
from typing import Any, Iterator, List

from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessageChunk
from langchain_core.messages.tool import tool_call_chunk
from langchain_core.outputs import ChatGenerationChunk, ChatResult
from langgraph.checkpoint.memory import MemorySaver
from langgraph.graph import START, MessagesState, StateGraph
from langgraph.prebuilt import ToolNode, tools_condition

from ag_ui.core import EventType, RunAgentInput, UserMessage
from ag_ui_langgraph import LangGraphAgent
from tests.test_tool_result_snapshot_id import get_weather

ARGS = '{"city": "Paris"}'
USAGE = {"input_tokens": 7, "output_tokens": 3, "total_tokens": 10}

TEXT = [EventType.TEXT_MESSAGE_START, EventType.TEXT_MESSAGE_CONTENT, EventType.TEXT_MESSAGE_END]
REASONING = [
    EventType.REASONING_START,
    EventType.REASONING_MESSAGE_START,
    EventType.REASONING_MESSAGE_CONTENT,
    EventType.REASONING_MESSAGE_END,
    EventType.REASONING_END,
]
CALL = [EventType.TOOL_CALL_START, EventType.TOOL_CALL_ARGS, EventType.TOOL_CALL_END]


class _ScriptedModel(BaseChatModel):
    """Replays one list of chunks per model call."""

    turns: List[List[Any]]
    calls: int = 0

    @property
    def _llm_type(self) -> str:
        return "scripted"

    def _generate(self, messages, stop=None, run_manager=None, **kwargs) -> ChatResult:
        raise NotImplementedError("streaming only")

    def _stream(self, messages, stop=None, run_manager=None, **kwargs) -> Iterator[ChatGenerationChunk]:
        chunks = self.turns[self.calls]
        self.calls += 1
        for chunk in chunks:
            generation = ChatGenerationChunk(message=chunk.model_copy())
            if run_manager:
                run_manager.on_llm_new_token("", chunk=generation)
            yield generation


def _chunk(content: Any = "", finish: str = "", **kwargs) -> AIMessageChunk:
    if finish:
        # "last" keeps langchain-core from adding an empty chunk of its own,
        # so nothing after the finish_reason chunk can close what it opened.
        kwargs.update(response_metadata={"finish_reason": finish}, chunk_position="last")
    return AIMessageChunk(content=content, **kwargs)


def _tool_chunk(name=None, args="", call_id=None, content="", finish="") -> AIMessageChunk:
    return _chunk(content, finish, tool_call_chunks=[
        tool_call_chunk(name=name, args=args, id=call_id, index=0)])


async def _run(*turns: List[AIMessageChunk]) -> List[Any]:
    model = _ScriptedModel(turns=list(turns))

    async def agent_node(state: MessagesState):
        return {"messages": [await model.ainvoke(state["messages"])]}

    graph = StateGraph(MessagesState)
    graph.add_node("agent", agent_node)
    graph.add_node("tools", ToolNode([get_weather]))
    graph.add_edge(START, "agent")
    graph.add_conditional_edges("agent", tools_condition)
    graph.add_edge("tools", "agent")
    agent = LangGraphAgent(name="final-chunk", graph=graph.compile(checkpointer=MemorySaver()))
    run_input = RunAgentInput(
        thread_id="thread-1", run_id="run-1", state={},
        messages=[UserMessage(id="user-1", role="user", content="Weather in Paris?")],
        tools=[], context=[], forwarded_props={},
    )
    return [event async for event in agent.run(run_input)]


def _streamed(events: List[Any]) -> List[EventType]:
    prefixes = ("TEXT_MESSAGE", "TOOL_CALL", "REASONING")
    return [e.type for e in events if e.type.value.startswith(prefixes)]


def _delta(events: List[Any], event_type: EventType) -> str:
    return "".join(e.delta for e in events if e.type == event_type)


class TestFinalChunkPayload(unittest.IsolatedAsyncioTestCase):
    async def test_trailing_text_is_streamed_and_usage_counted_once(self):
        events = await _run([_chunk("Hello"), _chunk(" world", "stop", usage_metadata=USAGE)])

        self.assertEqual(_delta(events, EventType.TEXT_MESSAGE_CONTENT), "Hello world")
        self.assertEqual(_streamed(events), [TEXT[0], TEXT[1], TEXT[1], TEXT[2]])
        self.assertEqual([u.input_tokens for u in events[-1].usage], [7])

    async def test_text_arriving_only_on_the_final_chunk_is_streamed(self):
        for finish in ("stop", "length"):
            with self.subTest(finish=finish):
                events = await _run([_chunk("Hello", finish)])

                self.assertEqual(_streamed(events), TEXT)
                self.assertEqual(_delta(events, EventType.TEXT_MESSAGE_CONTENT), "Hello")

    async def test_trailing_tool_args_are_streamed_before_the_call_ends(self):
        events = await _run(
            [
                _tool_chunk("get_weather", call_id="call_1"),
                _tool_chunk(args=ARGS[:8]),
                _tool_chunk(args=ARGS[8:], finish="tool_calls"),
            ],
            [_chunk("Sunny."), _chunk(finish="stop")],
        )

        self.assertEqual(_delta(events, EventType.TOOL_CALL_ARGS), ARGS)
        self.assertEqual(
            _streamed(events),
            [CALL[0], CALL[1], CALL[1], CALL[2], EventType.TOOL_CALL_RESULT, *TEXT])

    async def test_a_call_opening_on_the_final_chunk_is_still_emitted_whole(self):
        """Streaming only its START would mark the call as streamed, and
        on_tool_end would then leave its args out."""
        for content, expected_text in (("", []), ("Let me check.", TEXT)):
            with self.subTest(content=content):
                events = await _run(
                    [_tool_chunk("get_weather", ARGS, "call_1", content, "tool_calls")],
                    [_chunk("Sunny."), _chunk(finish="stop")],
                )

                self.assertEqual(
                    _streamed(events), [*expected_text, *CALL, EventType.TOOL_CALL_RESULT, *TEXT])
                self.assertEqual(_delta(events, EventType.TOOL_CALL_ARGS), ARGS)

    async def test_final_args_go_only_to_the_call_they_belong_to(self):
        """The adapter streams only the call it has open. Any other call of the
        same turn is emitted whole when its tool ends."""
        def part(name=None, args="", id=None, index=None):
            return tool_call_chunk(name=name, args=args, id=id, index=index)

        rome = '{"city": "Rome"}'
        head, tail = ARGS[:8], ARGS[8:]
        both = {"call_1": ARGS, "call_2": rome}
        opens = part("get_weather", id="call_1", index=0)
        opens_other = part("get_weather", rome, "call_2", 1)
        for case, chunks, expected in (
            ("other call by index",
             [[opens, part("get_weather", id="call_2", index=1)],
              [part(args=ARGS, index=0)], [part(args=rome, index=1)]], both),
            ("other call by id, open call without an index",
             # The args sent with call_1's name are not streamed: see #2464.
             [[part("get_weather", ARGS, "call_1"), part("get_weather", id="call_2", index=1)],
              [part(args=rome, id="call_2", index=1)]], {"call_2": rome}),
            ("open call second in the chunk",
             [[part("get_weather", id="call_1", index=1), part("get_weather", rome, "call_2", 0)],
              [part(args=head, index=1)], [part(index=0), part(args=tail, index=1)]], both),
            ("new call after the open one",
             [[opens], [part(args=head, index=0)], [part(args=tail, index=0), opens_other]], both),
            ("new call before the open one",
             [[opens], [part(args=head, index=0)], [opens_other, part(args=tail, index=0)]], both),
        ):
            with self.subTest(case):
                *first, last = chunks
                events = await _run(
                    [*(_chunk(tool_call_chunks=parts) for parts in first),
                     _chunk(finish="tool_calls", tool_call_chunks=last)],
                    [_chunk("Sunny."), _chunk(finish="stop")],
                )

                self.assertEqual(events[-1].type, EventType.RUN_FINISHED)
                args = {}
                started = [e.tool_call_id for e in events if e.type == EventType.TOOL_CALL_START]
                ended = []
                for event in events:
                    if event.type == EventType.TOOL_CALL_ARGS:
                        self.assertNotIn(event.tool_call_id, ended)
                        args[event.tool_call_id] = args.get(event.tool_call_id, "") + event.delta
                    elif event.type == EventType.TOOL_CALL_END:
                        ended.append(event.tool_call_id)
                self.assertEqual(args, expected)
                self.assertEqual(ended, started)

    async def test_final_text_is_streamed_after_the_open_call_ends(self):
        for case, before, last_args, deltas in (
            ("text only", ARGS, None, 1),
            ("text next to the last args", ARGS[:8], ARGS[8:], 2),
        ):
            with self.subTest(case):
                final = (_chunk("Checking.", "tool_calls") if last_args is None
                         else _tool_chunk(args=last_args, content="Checking.", finish="tool_calls"))
                events = await _run(
                    [_tool_chunk("get_weather", call_id="call_1"), _tool_chunk(args=before), final],
                    [_chunk("Sunny."), _chunk(finish="stop")],
                )

                self.assertEqual(
                    _streamed(events),
                    [CALL[0], *[CALL[1]] * deltas, CALL[2], *TEXT, EventType.TOOL_CALL_RESULT, *TEXT])
                self.assertEqual(_delta(events, EventType.TOOL_CALL_ARGS), ARGS)
                self.assertEqual(
                    _delta(events, EventType.TEXT_MESSAGE_CONTENT), "Checking.Sunny.")

    async def test_reasoning_on_the_final_chunk_is_streamed_and_closed(self):
        thinking = {"type": "thinking", "thinking": "Hmm", "index": 0}
        for content, kwargs, expected in (
            ([thinking], {}, REASONING),
            ([thinking, {"type": "text", "text": "Hi"}], {}, REASONING + TEXT),
            ("Hi", {"reasoning_content": "Hmm"}, REASONING + TEXT),
        ):
            with self.subTest(content=content):
                events = await _run([_chunk(content, "stop", additional_kwargs=kwargs)])

                self.assertEqual(_streamed(events), expected)
                self.assertEqual(_delta(events, EventType.REASONING_MESSAGE_CONTENT), "Hmm")

    async def test_redacted_thinking_on_the_final_chunk_closes_the_reasoning(self):
        events = await _run([
            _chunk([{"type": "thinking", "thinking": "Hmm", "index": 0}]),
            _chunk([{"type": "redacted_thinking", "data": "ENC"}], "stop"),
        ])

        self.assertEqual(
            _streamed(events),
            [*REASONING[:3], EventType.REASONING_ENCRYPTED_VALUE, *REASONING[3:]])

    async def test_a_final_chunk_without_payload_emits_nothing(self):
        """The open message or call is closed by the end of the model call, not
        by the finish_reason chunk."""
        call = [_tool_chunk("get_weather", call_id="call_1"), _tool_chunk(args=ARGS)]
        after_call = [EventType.TOOL_CALL_RESULT, *TEXT]
        for opening, final, expected in (
            ([_chunk("Hello")], _chunk(finish="stop"), TEXT),
            ([_chunk("Hello")], _chunk([], "stop"), TEXT),
            (call, _chunk(finish="tool_calls"), CALL + after_call),
            (call, _tool_chunk(finish="tool_calls"), CALL + after_call),
        ):
            with self.subTest(final=final):
                events = await _run([*opening, final], [_chunk("Sunny."), _chunk(finish="stop")])

                self.assertEqual(_streamed(events), expected)
                end = next(e for e in events if e.type in (TEXT[2], CALL[2]))
                self.assertEqual(end.raw_event["event"], "on_chat_model_end")


if __name__ == "__main__":
    unittest.main()
