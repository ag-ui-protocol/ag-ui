/**
 * Tests for messages-tuple stream mode support.
 *
 * When "events" stream mode doesn't produce on_chat_model_stream events
 * (e.g., LangGraph Platform with create_agent), the "messages-tuple" stream
 * mode provides streaming via [AIMessageChunk, metadata] tuples.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { AIMessageChunk, HumanMessage } from "@langchain/core/messages";
import { from, lastValueFrom, toArray } from "rxjs";
import { LangGraphAgent } from "./agent";
import { EventType, verifyEvents } from "@ag-ui/client";
import recordedReplies from "./__fixtures__/tool-call-replies.json";

// The wire vocabulary. The two runtimes spell an assistant chunk differently
// and a graph served by either one reaches this handler, so both spellings are
// exercised below. JavaScript is read off a real message; Python is the
// `Literal` declared by `langchain_core.messages.ai.AIMessageChunk`, written
// out because Python does not run in this suite.
const AI_CHUNK_TYPE = new AIMessageChunk({ content: "" }).type;
const HUMAN_MESSAGE_TYPE = new HumanMessage({ content: "" }).type;
const PY_CHUNK_TYPE = "AIMessageChunk";

// What the LangGraph API puts on the wire for a streamed chunk: a plain object
// carrying the message type and the streamed fields, not a serialized class.
function toWireChunk(chunk: AIMessageChunk) {
  return {
    id: chunk.id,
    type: chunk.type,
    content: chunk.content,
    tool_call_chunks: chunk.tool_call_chunks,
    response_metadata: chunk.response_metadata,
  };
}

// Minimal config to construct the agent
function createAgent() {
  const agent = new LangGraphAgent({
    graphId: "test-graph",
    deploymentUrl: "http://localhost:8000",
  });

  // Wire up a mock subscriber and activeRun so dispatchEvent works
  const events: any[] = [];
  (agent as any).subscriber = { next: (e: any) => events.push(e) };
  (agent as any).activeRun = {
    id: "run-1",
    threadId: "thread-1",
    hasFunctionStreaming: false,
  };
  (agent as any).messagesInProcess = {};

  return { agent, events };
}

describe("messages-tuple stream mode", () => {
  describe("handleSingleEvent routing", () => {
    it("routes array events to handleMessagesTupleEvent when events mode is inactive", () => {
      const { agent, events } = createAgent();

      const chunk = [
        {
          type: AI_CHUNK_TYPE,
          id: "msg-1",
          content: "Hello",
          tool_call_chunks: [],
          response_metadata: {},
        },
        {},
      ];

      agent.handleSingleEvent(chunk);

      expect(events.length).toBeGreaterThan(0);
      expect(events[0].type).toBe(EventType.TEXT_MESSAGE_START);
    });

    it("skips array events when events mode is active", () => {
      const { agent, events } = createAgent();

      // Simulate events mode producing data
      agent.handleSingleEvent({
        event: "on_chat_model_stream",
        metadata: { "emit-messages": true, "emit-tool-calls": true },
        data: {
          chunk: {
            id: "msg-0",
            content: "test",
            response_metadata: { finish_reason: null },
          },
        },
      });
      const eventCountAfterEventsMode = events.length;

      // Now a messages-tuple array should be skipped
      agent.handleSingleEvent([
        {
          type: AI_CHUNK_TYPE,
          id: "msg-1",
          content: "Hello",
          tool_call_chunks: [],
          response_metadata: {},
        },
        {},
      ]);

      expect(events.length).toBe(eventCountAfterEventsMode);
    });

    it("passes non-array events through to parent handler", () => {
      const { agent, events } = createAgent();

      // A regular events-mode event should work normally
      agent.handleSingleEvent({
        event: "on_chat_model_stream",
        metadata: { "emit-messages": true, "emit-tool-calls": true },
        data: {
          chunk: {
            id: "msg-1",
            content: "Hello",
            response_metadata: {},
          },
        },
      });

      expect(events.some((e) => e.type === EventType.TEXT_MESSAGE_START)).toBe(
        true,
      );
    });
  });

  describe("handleMessagesTupleEvent text streaming", () => {
    it("emits TEXT_MESSAGE_START + CONTENT for first text chunk", () => {
      const { agent, events } = createAgent();

      agent.handleSingleEvent([
        {
          type: AI_CHUNK_TYPE,
          id: "msg-1",
          content: "Hello",
          tool_call_chunks: [],
          response_metadata: {},
        },
        {},
      ]);

      expect(events).toHaveLength(2);
      expect(events[0]).toMatchObject({
        type: EventType.TEXT_MESSAGE_START,
        role: "assistant",
        messageId: "msg-1",
      });
      expect(events[1]).toMatchObject({
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: "msg-1",
        delta: "Hello",
      });
    });

    it("emits only CONTENT for subsequent text chunks", () => {
      const { agent, events } = createAgent();

      // First chunk starts the message
      agent.handleSingleEvent([
        {
          type: AI_CHUNK_TYPE,
          id: "msg-1",
          content: "Hello",
          tool_call_chunks: [],
          response_metadata: {},
        },
        {},
      ]);
      // Second chunk continues
      agent.handleSingleEvent([
        {
          type: AI_CHUNK_TYPE,
          id: "msg-1",
          content: " world",
          tool_call_chunks: [],
          response_metadata: {},
        },
        {},
      ]);

      expect(events).toHaveLength(3);
      expect(events[2]).toMatchObject({
        type: EventType.TEXT_MESSAGE_CONTENT,
        delta: " world",
      });
    });

    it("emits TEXT_MESSAGE_END on finish", () => {
      const { agent, events } = createAgent();

      agent.handleSingleEvent([
        {
          type: AI_CHUNK_TYPE,
          id: "msg-1",
          content: "Hello",
          tool_call_chunks: [],
          response_metadata: {},
        },
        {},
      ]);
      expect(events.map((e) => e.type)).not.toContain(
        EventType.TEXT_MESSAGE_END,
      );
      agent.handleSingleEvent([
        {
          type: AI_CHUNK_TYPE,
          id: "msg-1",
          content: "",
          response_metadata: { finish_reason: "stop" },
        },
        {},
      ]);

      const endEvents = events.filter(
        (e) => e.type === EventType.TEXT_MESSAGE_END,
      );
      expect(endEvents).toHaveLength(1);
      expect(endEvents[0].messageId).toBe("msg-1");
    });

    // An AIMessage that a node built itself reaches this handler once, whole.
    // Both LangGraph runtimes put it on the wire as below: type "ai", no
    // tool_call_chunks, and no finish reason, so nothing later ends it.
    it("starts and ends a message that arrives whole", () => {
      const { agent, events } = createAgent();

      agent.handleSingleEvent([
        {
          type: "ai",
          id: "msg-1",
          content: "Ticket triaged",
          additional_kwargs: {},
          response_metadata: {},
          tool_calls: [],
          invalid_tool_calls: [],
        },
        {},
      ]);

      expect(events.map((e) => e.type)).toEqual([
        EventType.TEXT_MESSAGE_START,
        EventType.TEXT_MESSAGE_CONTENT,
        EventType.TEXT_MESSAGE_END,
      ]);
      expect(events[2].messageId).toBe("msg-1");
      expect((agent as any).messagesInProcess["run-1"]).toBeNull();
    });
  });

  describe("handleMessagesTupleEvent tool call streaming", () => {
    it("emits TOOL_CALL_START + ARGS for tool call chunks", () => {
      const { agent, events } = createAgent();

      // Tool call start
      agent.handleSingleEvent([
        {
          type: AI_CHUNK_TYPE,
          id: "msg-1",
          content: "",
          tool_call_chunks: [{ id: "tc-1", name: "search", args: "" }],
          response_metadata: {},
        },
        {},
      ]);

      expect(events[0]).toMatchObject({
        type: EventType.TOOL_CALL_START,
        toolCallId: "tc-1",
        toolCallName: "search",
      });

      // Tool call args
      agent.handleSingleEvent([
        {
          type: AI_CHUNK_TYPE,
          id: "msg-1",
          content: "",
          tool_call_chunks: [{ args: '{"query":' }],
          response_metadata: {},
        },
        {},
      ]);

      expect(events[1]).toMatchObject({
        type: EventType.TOOL_CALL_ARGS,
        toolCallId: "tc-1",
        delta: '{"query":',
      });
    });

    describe("several calls and args in the opening chunk", () => {
      /** Sends the chunks of one reply, each a list of tool_call_chunks. */
      const reply = (chunks: object[][], finish = true) => {
        const { agent, events } = createAgent();
        const send = (chunk: object, id = "msg-1") =>
          agent.handleSingleEvent([
            { type: AI_CHUNK_TYPE, id, content: "", ...chunk },
            {},
          ]);
        for (const tool_call_chunks of chunks) send({ tool_call_chunks });
        if (finish) {
          send({
            tool_call_chunks: [],
            response_metadata: { finish_reason: "tool_calls" },
          });
        }
        return { agent, events, send };
      };
      const count = (events: any[], type: EventType) =>
        events.filter((e) => e.type === type).map((e) => e.toolCallId);
      const argsOf = (events: any[], toolCallId: string) =>
        events
          .filter(
            (e) =>
              e.type === EventType.TOOL_CALL_ARGS &&
              e.toolCallId === toolCallId,
          )
          .map((e) => e.delta)
          .join("");
      const expectClientAccepts = async (events: any[]) => {
        const ids = { threadId: "thread-1", runId: "run-1" };
        const run = from([
          { type: EventType.RUN_STARTED, ...ids },
          ...events.filter((e) => e.type !== EventType.RAW),
          { type: EventType.RUN_FINISHED, ...ids },
        ] as any[]).pipe(verifyEvents(false), toArray());
        await expect(lastValueFrom(run)).resolves.toBeDefined();
      };
      const call = (index: number | undefined, args: string) => ({
        id: `tc-${index ?? args.length}`,
        name: "search",
        args,
        index,
      });

      it.each([
        ["the whole call", ['{"query":"cats"}']],
        ["the first piece of the call", ['{"query":', '"cats"}']],
      ])("keeps args when the opening chunk carries %s", (_label, args) => {
        const { events } = reply([
          [call(0, args[0])],
          ...args.slice(1).map((piece) => [{ args: piece, index: 0 }]),
        ]);
        expect(argsOf(events, "tc-0")).toBe('{"query":"cats"}');
      });

      it.each([
        [
          "one after the other",
          [
            [call(0, "")],
            [{ args: '{"query":"cats"}', index: 0 }],
            [call(1, "")],
            [{ args: '{"query":"dogs"}', index: 1 }],
          ],
        ],
        [
          "with their args interleaved",
          [
            [call(0, "")],
            [call(1, "")],
            [{ args: '{"query":', index: 0 }],
            [{ args: '{"query":', index: 1 }],
            [{ args: '"cats"}', index: 0 }],
            [{ args: '"dogs"}', index: 1 }],
          ],
        ],
        [
          "in one chunk",
          [[call(0, '{"query":"cats"}'), call(1, '{"query":"dogs"}')]],
        ],
        [
          "with args that name their call by id",
          [
            [call(0, "")],
            [call(1, "")],
            [{ id: "tc-0", args: '{"query":"cats"}' }],
            [{ id: "tc-1", args: '{"query":"dogs"}' }],
          ],
        ],
      ])("streams two calls %s and ends both", (_label, chunks) => {
        const { events } = reply(chunks);
        expect(count(events, EventType.TOOL_CALL_START)).toEqual([
          "tc-0",
          "tc-1",
        ]);
        expect(argsOf(events, "tc-0")).toBe('{"query":"cats"}');
        expect(argsOf(events, "tc-1")).toBe('{"query":"dogs"}');
        expect(count(events, EventType.TOOL_CALL_END)).toEqual([
          "tc-0",
          "tc-1",
        ]);
      });

      // Replies recorded from live models through LangChain, cut down to the
      // fields the handler reads. `calls` is what LangChain merged them into.
      it.each(Object.entries(recordedReplies))(
        "streams the recorded reply: %s",
        async (_model, { calls, chunks }) => {
          const { events, send } = reply([], false);
          for (const chunk of chunks) send(chunk);

          const started = events.filter(
            (e) => e.type === EventType.TOOL_CALL_START,
          );
          expect(
            started.map((e) => ({
              name: e.toolCallName,
              args: JSON.parse(argsOf(events, e.toolCallId)),
            })),
          ).toEqual(calls);

          await expectClientAccepts(events);
        },
      );

      it("ends the earlier call when the chunks have no index", () => {
        const { events } = reply([
          [{ id: "a", name: "search", args: "" }],
          [{ args: '{"query":"cats"}' }],
          [{ id: "b", name: "search", args: "" }],
          [{ args: '{"query":"dogs"}' }],
        ]);
        expect(events.map((e) => [e.type, e.toolCallId])).toEqual([
          [EventType.TOOL_CALL_START, "a"],
          [EventType.TOOL_CALL_ARGS, "a"],
          [EventType.TOOL_CALL_END, "a"],
          [EventType.TOOL_CALL_START, "b"],
          [EventType.TOOL_CALL_ARGS, "b"],
          [EventType.TOOL_CALL_END, "b"],
        ]);
      });

      it("starts a call once when every chunk repeats its id and name", () => {
        const { events } = reply([
          [call(0, '{"query":')],
          [{ ...call(0, '"cats"}') }],
        ]);
        expect(count(events, EventType.TOOL_CALL_START)).toEqual(["tc-0"]);
        expect(argsOf(events, "tc-0")).toBe('{"query":"cats"}');
      });

      it("ends the calls of a reply that fits in one chunk", () => {
        const { events, send } = reply([], false);
        send({
          tool_call_chunks: [call(0, "{}"), call(1, "{}")],
          response_metadata: { finish_reason: "STOP" },
        });
        expect(count(events, EventType.TOOL_CALL_END)).toEqual([
          "tc-0",
          "tc-1",
        ]);
      });

      it("keeps two replies that stream at the same time apart", () => {
        const { events, send } = reply([], false);
        const finish = { response_metadata: { finish_reason: "tool_calls" } };
        const [a, b] = ["tc-a", "tc-b"].map((id) => ({ ...call(0, ""), id }));
        send({ tool_call_chunks: [a] }, "msg-a");
        send({ tool_call_chunks: [b] }, "msg-b");
        send(
          { tool_call_chunks: [{ args: '{"query":"cats"}', index: 0 }] },
          "msg-a",
        );
        send(finish, "msg-a");
        expect(count(events, EventType.TOOL_CALL_END)).toEqual(["tc-a"]);
        send(
          { tool_call_chunks: [{ args: '{"query":"dogs"}', index: 0 }] },
          "msg-b",
        );
        send(finish, "msg-b");
        expect(argsOf(events, "tc-a")).toBe('{"query":"cats"}');
        expect(argsOf(events, "tc-b")).toBe('{"query":"dogs"}');
        expect(count(events, EventType.TOOL_CALL_END)).toEqual([
          "tc-a",
          "tc-b",
        ]);
      });

      it("ends a call without a finish chunk once, when its result arrives", () => {
        const { agent, events, send } = reply(
          [[call(0, '{"query":"cats"}')]],
          false,
        );
        send({ type: "tool", tool_call_id: "tc-0", content: "found" }, "msg-2");
        expect(count(events, EventType.TOOL_CALL_END)).toEqual(["tc-0"]);
        (agent as any).closeOpenSpans();
        expect(count(events, EventType.TOOL_CALL_END)).toEqual(["tc-0"]);
      });

      it("ends every open call when the run is closed early", () => {
        const { agent, events } = reply([[call(0, "")], [call(1, "")]], false);
        (agent as any).closeOpenSpans();
        expect(count(events, EventType.TOOL_CALL_END)).toEqual([
          "tc-0",
          "tc-1",
        ]);
      });

      it("ends text that is open beside a call when the run is closed", async () => {
        const { agent, events, send } = reply(
          [[call(0, "{}")], [call(1, "{}")]],
          false,
        );
        send({ type: "tool", tool_call_id: "tc-1", content: "found" }, "msg-2");
        send({ content: "Hello", tool_call_chunks: [] }, "msg-3");
        (agent as any).closeOpenSpans();
        expect(count(events, EventType.TOOL_CALL_END)).toEqual([
          "tc-1",
          "tc-0",
        ]);
        await expectClientAccepts(events);
      });

      it.each([
        ["with an index", [0, 1]],
        ["without an index", [undefined, undefined]],
      ])("tells calls without an id apart, %s", async (_label, indexes) => {
        const { events } = reply([
          [{ ...call(indexes[0], '{"query":"cats"}'), id: undefined }],
          [{ ...call(indexes[1], '{"query":"dogs"}'), id: undefined }],
        ]);
        const ids = count(events, EventType.TOOL_CALL_START);
        expect(ids.map((id) => argsOf(events, id))).toEqual([
          '{"query":"cats"}',
          '{"query":"dogs"}',
        ]);
        await expectClientAccepts(events);
      });

      describe("when events mode ends the calls", () => {
        const modelEnd = (id: string) => ({
          event: "on_chat_model_end",
          metadata: {},
          data: { output: { id } },
        });
        const modelStream = (id: string, tool_call_chunks: object[]) => ({
          event: "on_chat_model_stream",
          metadata: {},
          data: {
            chunk: { id, content: "", tool_call_chunks, response_metadata: {} },
          },
        });
        const finish = { response_metadata: { finish_reason: "tool_calls" } };
        const two = [[call(0, "{}"), call(1, "{}")]];

        it.each([["msg-1"], ["another-id"]])(
          "ends both once on on_chat_model_end for %s, with a finish chunk after it",
          async (outputId) => {
            const { agent, events, send } = reply(two, false);
            agent.handleSingleEvent(modelEnd(outputId));
            expect((agent as any).hasOpenSpans()).toBe(false);
            send(finish);
            (agent as any).closeOpenSpans();
            expect(count(events, EventType.TOOL_CALL_END)).toEqual([
              "tc-0",
              "tc-1",
            ]);
            await expectClientAccepts(events);
          },
        );

        it("leaves the calls of a reply that is still streaming", async () => {
          const { agent, events, send } = reply([], false);
          const [a, b] = ["tc-a", "tc-b"].map((id) => ({ ...call(0, ""), id }));
          send({ tool_call_chunks: [a] }, "msg-a");
          send({ tool_call_chunks: [b] }, "msg-b");
          agent.handleSingleEvent(modelEnd("msg-a"));
          expect(count(events, EventType.TOOL_CALL_END)).toEqual(["tc-a"]);
          send({ tool_call_chunks: [{ args: "{}", index: 0 }] }, "msg-b");
          send(finish, "msg-b");
          expect(argsOf(events, "tc-b")).toBe("{}");
          expect(count(events, EventType.TOOL_CALL_END)).toEqual([
            "tc-a",
            "tc-b",
          ]);
          await expectClientAccepts(events);
        });

        it.each([
          ["the same reply", "msg-1", [{ args: "", index: 1 }]],
          ["the next reply", "msg-2", [{ ...call(0, "{}"), id: "tc-2" }]],
        ])(
          "ends both once when on_chat_model_stream takes over in %s",
          async (_label, id, chunks) => {
            const { agent, events } = reply(two, false);
            agent.handleSingleEvent(modelStream(id, chunks));
            agent.handleSingleEvent(modelEnd(id));
            expect((agent as any).hasOpenSpans()).toBe(false);
            (agent as any).closeOpenSpans();
            expect(
              count(events, EventType.TOOL_CALL_END).filter(
                (ended) => ended !== "tc-2",
              ),
            ).toEqual(["tc-0", "tc-1"]);
            await expectClientAccepts(events);
          },
        );
      });
    });

    it("emits TOOL_CALL_END on finish after tool call", () => {
      const { agent, events } = createAgent();

      agent.handleSingleEvent([
        {
          type: AI_CHUNK_TYPE,
          id: "msg-1",
          content: "",
          tool_call_chunks: [{ id: "tc-1", name: "search", args: "" }],
          response_metadata: {},
        },
        {},
      ]);
      agent.handleSingleEvent([
        {
          type: AI_CHUNK_TYPE,
          id: "msg-1",
          content: "",
          response_metadata: { finish_reason: "stop" },
        },
        {},
      ]);

      const endEvents = events.filter(
        (e) => e.type === EventType.TOOL_CALL_END,
      );
      expect(endEvents).toHaveLength(1);
      expect(endEvents[0].toolCallId).toBe("tc-1");
    });
  });

  describe("handleMessagesTupleEvent edge cases", () => {
    it("skips non-AI chunks", () => {
      const { agent, events } = createAgent();

      agent.handleSingleEvent([
        { type: HUMAN_MESSAGE_TYPE, id: "msg-1", content: "Hello" },
        {},
      ]);

      expect(events).toHaveLength(0);
    });

    it("skips empty initialization chunks", () => {
      const { agent, events } = createAgent();

      agent.handleSingleEvent([
        {
          type: AI_CHUNK_TYPE,
          id: "msg-1",
          content: "",
          response_metadata: {},
        },
        {},
      ]);

      expect(events).toHaveLength(0);
    });

    it("handles content as array with text block", () => {
      const { agent, events } = createAgent();

      agent.handleSingleEvent([
        {
          type: AI_CHUNK_TYPE,
          id: "msg-1",
          content: [{ type: "text", text: "Hello from array" }],
          tool_call_chunks: [],
          response_metadata: {},
        },
        {},
      ]);

      expect(events[1]).toMatchObject({
        type: EventType.TEXT_MESSAGE_CONTENT,
        delta: "Hello from array",
      });
    });

    it("joins visible text blocks in order and skips a leading thought", () => {
      const { agent, events } = createAgent();

      agent.handleSingleEvent([
        {
          type: "ai",
          id: "msg-1",
          content: [
            { type: "text", text: "private", thought: true },
            { type: "text", text: "Let me look. " },
            { type: "text", text: "The status is OK." },
          ],
        },
        {},
      ]);

      expect(
        events
          .filter((event) => event.type === EventType.TEXT_MESSAGE_CONTENT)
          .map((event) => event.delta),
      ).toEqual(["Let me look. The status is OK."]);
    });

    it("ends text message when tool call starts mid-stream", () => {
      const { agent, events } = createAgent();

      // Start text
      agent.handleSingleEvent([
        {
          type: AI_CHUNK_TYPE,
          id: "msg-1",
          content: "Let me search",
          tool_call_chunks: [],
          response_metadata: {},
        },
        {},
      ]);

      expect(events.map((e) => e.type)).not.toContain(
        EventType.TEXT_MESSAGE_END,
      );

      // Tool call starts — should end the text message first
      agent.handleSingleEvent([
        {
          type: AI_CHUNK_TYPE,
          id: "msg-1",
          content: "",
          tool_call_chunks: [{ id: "tc-1", name: "search", args: "" }],
          response_metadata: {},
        },
        {},
      ]);

      const textEnd = events.find((e) => e.type === EventType.TEXT_MESSAGE_END);
      const toolStart = events.find(
        (e) => e.type === EventType.TOOL_CALL_START,
      );
      expect(textEnd).toBeDefined();
      expect(toolStart).toBeDefined();

      // Text end should come before tool start
      const textEndIdx = events.indexOf(textEnd);
      const toolStartIdx = events.indexOf(toolStart);
      expect(textEndIdx).toBeLessThan(toolStartIdx);
    });

    it("reuses the same messageId for text that resumes after a tool call", () => {
      const { agent, events } = createAgent();

      // First text segment before tool call
      agent.handleSingleEvent([
        {
          type: AI_CHUNK_TYPE,
          id: "msg-1",
          content: "Let me search",
          tool_call_chunks: [],
          response_metadata: {},
        },
        {},
      ]);

      // Tool call starts — ends the text message
      agent.handleSingleEvent([
        {
          type: AI_CHUNK_TYPE,
          id: "msg-1",
          content: "",
          tool_call_chunks: [{ id: "tc-1", name: "search", args: "" }],
          response_metadata: {},
        },
        {},
      ]);

      // Tool call finishes
      agent.handleSingleEvent([
        {
          type: AI_CHUNK_TYPE,
          id: "msg-1",
          content: "",
          response_metadata: { finish_reason: "stop" },
        },
        {},
      ]);

      // Second text segment after tool call — chunk.id is different (new model invocation)
      agent.handleSingleEvent([
        {
          type: AI_CHUNK_TYPE,
          id: "msg-2",
          content: "The result is 42",
          tool_call_chunks: [],
          response_metadata: {},
        },
        {},
      ]);

      const textStarts = events.filter(
        (e) => e.type === EventType.TEXT_MESSAGE_START,
      );
      expect(textStarts.length).toBeGreaterThanOrEqual(1);
      // All text message start events must share the same messageId
      const firstId = textStarts[0].messageId;
      for (const start of textStarts) {
        expect(start.messageId).toBe(firstId);
      }

      // The content events after the tool call must also use the same messageId
      const contentAfterTool = events.filter(
        (e) =>
          e.type === EventType.TEXT_MESSAGE_CONTENT &&
          e.delta === "The result is 42",
      );
      expect(contentAfterTool).toHaveLength(1);
      expect(contentAfterTool[0].messageId).toBe(firstId);
    });
  });

  describe("handleMessagesTupleEvent events mode - stable messageId", () => {
    it("reuses the same messageId for text that resumes after a tool call (events mode)", () => {
      const { agent, events } = createAgent();

      // First text segment
      agent.handleSingleEvent({
        event: "on_chat_model_stream",
        metadata: { "emit-messages": true, "emit-tool-calls": true },
        data: {
          chunk: {
            id: "msg-abc",
            content: "Let me search",
            tool_call_chunks: [],
            response_metadata: {},
          },
        },
      });

      // Tool call arrives — triggers TEXT_MESSAGE_END + TOOL_CALL_START
      agent.handleSingleEvent({
        event: "on_chat_model_stream",
        metadata: { "emit-messages": true, "emit-tool-calls": true },
        data: {
          chunk: {
            id: "msg-abc",
            content: "",
            tool_call_chunks: [{ id: "tc-1", name: "search", args: "" }],
            response_metadata: {},
          },
        },
      });

      // Tool call ends
      agent.handleSingleEvent({
        event: "on_chat_model_end",
        metadata: { "emit-messages": true, "emit-tool-calls": true },
        data: {},
      });

      // Second text segment — different chunk.id from new model invocation
      agent.handleSingleEvent({
        event: "on_chat_model_stream",
        metadata: { "emit-messages": true, "emit-tool-calls": true },
        data: {
          chunk: {
            id: "msg-xyz",
            content: "The result is 42",
            tool_call_chunks: [],
            response_metadata: {},
          },
        },
      });

      const textStarts = events.filter(
        (e) => e.type === EventType.TEXT_MESSAGE_START,
      );
      expect(textStarts.length).toBeGreaterThanOrEqual(1);
      const firstId = textStarts[0].messageId;
      for (const start of textStarts) {
        expect(start.messageId).toBe(firstId);
      }

      const contentAfterTool = events.filter(
        (e) =>
          e.type === EventType.TEXT_MESSAGE_CONTENT &&
          e.delta === "The result is 42",
      );
      expect(contentAfterTool).toHaveLength(1);
      expect(contentAfterTool[0].messageId).toBe(firstId);
    });

    it("mints a fresh messageId when the graph transitions to a different node (events mode)", () => {
      // Multi-node scenario covering the events-mode read site
      // (on_chat_model_stream routed through handleSingleEvent's switch case,
      // not through handleMessagesTupleEvent). Pairs with the messages-tuple
      // multi-node test below.
      const { agent, events } = createAgent();
      (agent as any).activeRun.nodeName = "supervisor";

      // 1. Supervisor emits its routing message.
      agent.handleSingleEvent({
        event: "on_chat_model_stream",
        metadata: { "emit-messages": true, "emit-tool-calls": true },
        data: {
          chunk: {
            id: "msg-sup",
            content: "Routing to billing",
            tool_call_chunks: [],
            response_metadata: {},
          },
        },
      });

      // 2. Supervisor's LLM call ends, clearing messagesInProcess.
      agent.handleSingleEvent({
        event: "on_chat_model_end",
        metadata: { "emit-messages": true, "emit-tool-calls": true },
        data: {},
      });

      // 3. Graph transitions to billing. handleNodeChange clears the pinned
      //    text message id, so the next text chunk mints fresh.
      agent.handleNodeChange("billing");

      // 4. Billing emits its response from a new LLM invocation.
      agent.handleSingleEvent({
        event: "on_chat_model_stream",
        metadata: { "emit-messages": true, "emit-tool-calls": true },
        data: {
          chunk: {
            id: "msg-bil",
            content: "Here's your invoice",
            tool_call_chunks: [],
            response_metadata: {},
          },
        },
      });

      const textStarts = events.filter(
        (e) => e.type === EventType.TEXT_MESSAGE_START,
      );
      expect(textStarts).toHaveLength(2);
      expect(textStarts[0].messageId).toBe("msg-sup");
      expect(textStarts[1].messageId).toBe("msg-bil");
      expect(textStarts[0].messageId).not.toBe(textStarts[1].messageId);
    });

    it("reuses the same messageId across multiple text/tool cycles in one run", () => {
      // Three text segments separated by two tool calls all share one
      // messageId. Pins the invariant against any future "reset on tool end".
      const { agent, events } = createAgent();

      // Cycle 1: text → tool → finish
      agent.handleSingleEvent([
        {
          type: AI_CHUNK_TYPE,
          id: "msg-a",
          content: "First",
          tool_call_chunks: [],
          response_metadata: {},
        },
        {},
      ]);
      agent.handleSingleEvent([
        {
          type: AI_CHUNK_TYPE,
          id: "msg-a",
          content: "",
          tool_call_chunks: [{ id: "tc-1", name: "search", args: "" }],
          response_metadata: {},
        },
        {},
      ]);
      agent.handleSingleEvent([
        {
          type: AI_CHUNK_TYPE,
          id: "msg-a",
          content: "",
          response_metadata: { finish_reason: "stop" },
        },
        {},
      ]);

      // Cycle 2: text (new chunk id) → tool → finish
      agent.handleSingleEvent([
        {
          type: AI_CHUNK_TYPE,
          id: "msg-b",
          content: "Second",
          tool_call_chunks: [],
          response_metadata: {},
        },
        {},
      ]);
      agent.handleSingleEvent([
        {
          type: AI_CHUNK_TYPE,
          id: "msg-b",
          content: "",
          tool_call_chunks: [{ id: "tc-2", name: "search", args: "" }],
          response_metadata: {},
        },
        {},
      ]);
      agent.handleSingleEvent([
        {
          type: AI_CHUNK_TYPE,
          id: "msg-b",
          content: "",
          response_metadata: { finish_reason: "stop" },
        },
        {},
      ]);

      // Cycle 3: final text segment with a third chunk id
      agent.handleSingleEvent([
        {
          type: AI_CHUNK_TYPE,
          id: "msg-c",
          content: "Third",
          tool_call_chunks: [],
          response_metadata: {},
        },
        {},
      ]);

      const textStarts = events.filter(
        (e) => e.type === EventType.TEXT_MESSAGE_START,
      );
      expect(textStarts.length).toBeGreaterThanOrEqual(3);
      const firstId = textStarts[0].messageId;
      for (const start of textStarts) {
        expect(start.messageId).toBe(firstId);
      }

      const deltasToId = new Map<string, string>();
      for (const e of events) {
        if (e.type === EventType.TEXT_MESSAGE_CONTENT) {
          deltasToId.set(e.delta, e.messageId);
        }
      }
      expect(deltasToId.get("First")).toBe(firstId);
      expect(deltasToId.get("Second")).toBe(firstId);
      expect(deltasToId.get("Third")).toBe(firstId);
    });

    it("does not reuse a prior run's messageId on a new run", () => {
      // Mimic the run-boundary reset that runAgentStream performs at the
      // start of each run by replacing activeRun wholesale.
      const { agent, events } = createAgent();

      agent.handleSingleEvent([
        {
          type: AI_CHUNK_TYPE,
          id: "run1-chunk",
          content: "Hello",
          tool_call_chunks: [],
          response_metadata: {},
        },
        {},
      ]);
      const run1Starts = events.filter(
        (e) => e.type === EventType.TEXT_MESSAGE_START,
      );
      expect(run1Starts).toHaveLength(1);
      const run1Id = run1Starts[0].messageId;

      // Run boundary: runAgentStream replaces activeRun with a fresh object
      (agent as any).activeRun = {
        id: "run-2",
        threadId: "thread-1",
        hasFunctionStreaming: false,
      };
      (agent as any).messagesInProcess = {};
      events.length = 0;

      agent.handleSingleEvent([
        {
          type: AI_CHUNK_TYPE,
          id: "run2-chunk",
          content: "World",
          tool_call_chunks: [],
          response_metadata: {},
        },
        {},
      ]);

      const run2Starts = events.filter(
        (e) => e.type === EventType.TEXT_MESSAGE_START,
      );
      expect(run2Starts).toHaveLength(1);
      expect(run2Starts[0].messageId).not.toBe(run1Id);
      expect(run2Starts[0].messageId).toBe("run2-chunk");
    });

    it("mints a fresh messageId when the graph transitions to a different node", () => {
      // Different nodes within one run produce separate message bubbles.
      // Mimics a supervisor → specialist agent flow. Drives the test through
      // handleNodeChange (the same code path the outer event loop uses to
      // update activeRun.nodeName) so the test covers the loop+handler
      // interaction, not just the handler in isolation.
      const { agent, events } = createAgent();
      (agent as any).activeRun.nodeName = "supervisor";

      // 1. Supervisor emits its routing message.
      agent.handleSingleEvent([
        {
          type: AI_CHUNK_TYPE,
          id: "msg-sup",
          content: "Routing to billing",
          tool_call_chunks: [],
          response_metadata: {},
        },
        {},
      ]);

      // 2. Supervisor's stream finishes. Clears messagesInProcess so the next
      //    text chunk enters the "new stream" branch.
      agent.handleSingleEvent([
        {
          type: AI_CHUNK_TYPE,
          id: "msg-sup",
          content: "",
          response_metadata: { finish_reason: "stop" },
        },
        {},
      ]);

      // 3. Graph transitions to the billing node. This is what the outer
      //    loop does when it sees a different langgraph_node in event
      //    metadata; we drive it directly to mimic that side effect.
      agent.handleNodeChange("billing");

      // 4. Billing emits its response. Different node, so fresh id.
      agent.handleSingleEvent([
        {
          type: AI_CHUNK_TYPE,
          id: "msg-bil",
          content: "Here's your invoice",
          tool_call_chunks: [],
          response_metadata: {},
        },
        {},
      ]);

      const textStarts = events.filter(
        (e) => e.type === EventType.TEXT_MESSAGE_START,
      );
      expect(textStarts).toHaveLength(2);
      expect(textStarts[0].messageId).toBe("msg-sup");
      expect(textStarts[1].messageId).toBe("msg-bil");
      expect(textStarts[0].messageId).not.toBe(textStarts[1].messageId);
    });

    it("reuses the same messageId across LLM invocations within a single node", () => {
      // The canonical bug case from #1317: text → tool → text within one
      // node, where the second text comes from a fresh LLM invocation with
      // a different chunk.id. Confirms node-boundary scoping doesn't break
      // the original fix.
      const { agent, events } = createAgent();
      (agent as any).activeRun.nodeName = "agent";

      agent.handleSingleEvent([
        {
          type: AI_CHUNK_TYPE,
          id: "chunk-1",
          content: "Let me search",
          tool_call_chunks: [],
          response_metadata: {},
        },
        {},
      ]);
      agent.handleSingleEvent([
        {
          type: AI_CHUNK_TYPE,
          id: "chunk-1",
          content: "",
          tool_call_chunks: [{ id: "tc-1", name: "search", args: "" }],
          response_metadata: {},
        },
        {},
      ]);
      agent.handleSingleEvent([
        {
          type: AI_CHUNK_TYPE,
          id: "chunk-1",
          content: "",
          response_metadata: { finish_reason: "stop" },
        },
        {},
      ]);
      // No node change. Fresh LLM invocation, different chunk.id.
      agent.handleSingleEvent([
        {
          type: AI_CHUNK_TYPE,
          id: "chunk-2",
          content: "The answer is 42",
          tool_call_chunks: [],
          response_metadata: {},
        },
        {},
      ]);

      const textStarts = events.filter(
        (e) => e.type === EventType.TEXT_MESSAGE_START,
      );
      expect(textStarts.length).toBeGreaterThanOrEqual(2);
      const firstId = textStarts[0].messageId;
      for (const start of textStarts) {
        expect(start.messageId).toBe(firstId);
      }
      expect(firstId).toBe("chunk-1");
    });

    it("ManuallyEmitMessage uses its own messageId and does not mutate currentTextMessageId", () => {
      const { agent, events } = createAgent();
      (agent as any).activeRun.currentTextMessageId = "stable-stream-id";

      agent.handleSingleEvent({
        event: "on_custom_event",
        name: "manually_emit_message",
        metadata: { "emit-messages": true, "emit-tool-calls": true },
        data: { message_id: "user-supplied-id", message: "Hello" },
      });

      const textStarts = events.filter(
        (e) => e.type === EventType.TEXT_MESSAGE_START,
      );
      expect(textStarts).toHaveLength(1);
      expect(textStarts[0].messageId).toBe("user-supplied-id");
      expect((agent as any).activeRun.currentTextMessageId).toBe(
        "stable-stream-id",
      );
    });
  });
  it("streams text from a chunk LangChain built", () => {
    const { agent, events } = createAgent();
    const chunk = new AIMessageChunk({ id: "msg-1", content: "Hello" });

    // The JavaScript half of the premise, pinned to the library rather than
    // asserted from memory: over there the chunk class keeps the parent's type.
    expect(chunk.type).toBe("ai");

    agent.handleSingleEvent([toWireChunk(chunk), {}]);

    const start = events.find((e) => e.type === EventType.TEXT_MESSAGE_START);
    const content = events.find(
      (e) => e.type === EventType.TEXT_MESSAGE_CONTENT,
    );
    expect(start).toBeDefined();
    expect(content?.delta).toBe("Hello");
    expect(events.map((e) => e.type)).not.toContain(EventType.TEXT_MESSAGE_END);
  });

  describe.each([
    ["JavaScript", AI_CHUNK_TYPE],
    ["Python", PY_CHUNK_TYPE],
  ])("an assistant chunk serialized by %s", (_runtime, chunkType) => {
    it("streams start, content and end", () => {
      const { agent, events } = createAgent();

      agent.handleSingleEvent([
        {
          id: "msg-1",
          type: chunkType,
          content: "Hello",
          tool_call_chunks: [],
          response_metadata: {},
        },
        {},
      ]);
      agent.handleSingleEvent([
        {
          id: "msg-1",
          type: chunkType,
          content: "",
          response_metadata: { finish_reason: "stop" },
        },
        {},
      ]);

      const types = events.map((e) => e.type);
      expect(types).toContain(EventType.TEXT_MESSAGE_START);
      expect(types).toContain(EventType.TEXT_MESSAGE_END);
      expect(
        events.find((e) => e.type === EventType.TEXT_MESSAGE_CONTENT)?.delta,
      ).toBe("Hello");
    });

    it("is still told apart from a chunk that is not an assistant message", () => {
      const { agent, events } = createAgent();

      agent.handleSingleEvent([
        { id: "msg-1", type: HUMAN_MESSAGE_TYPE, content: "Hello" },
        {},
      ]);
      expect(events).toHaveLength(0);

      agent.handleSingleEvent([
        {
          id: "msg-2",
          type: chunkType,
          content: "Hello",
          tool_call_chunks: [],
          response_metadata: {},
        },
        {},
      ]);
      expect(events.map((e) => e.type)).toContain(EventType.TEXT_MESSAGE_START);
    });
  });

  describe.each([
    ["OpenAI", { response_metadata: { finish_reason: "tool_calls" } }],
    [
      "Anthropic through Python",
      { response_metadata: { stop_reason: "tool_use" } },
    ],
    [
      "Anthropic through JavaScript",
      { additional_kwargs: { stop_reason: "tool_use" } },
    ],
  ])("a tool call turn ended by %s", (_provider, terminal) => {
    it("ends the call and starts the text of the turn that follows", () => {
      const { agent, events } = createAgent();

      agent.handleSingleEvent([
        {
          id: "msg-1",
          type: AI_CHUNK_TYPE,
          content: "",
          tool_call_chunks: [
            {
              id: "tc-1",
              name: "search",
              args: "",
              index: 0,
              type: "tool_call_chunk",
            },
          ],
          response_metadata: {},
        },
        {},
      ]);
      // The terminal chunk in the shape that provider actually produces.
      agent.handleSingleEvent([
        {
          id: "msg-1",
          type: AI_CHUNK_TYPE,
          content: "",
          response_metadata: {},
          ...terminal,
        },
        {},
      ]);
      agent.handleSingleEvent([
        {
          id: "msg-2",
          type: AI_CHUNK_TYPE,
          content: "The result is 42",
          tool_call_chunks: [],
          response_metadata: {},
        },
        {},
      ]);

      const types = events.map((e) => e.type);
      const toolEnd = types.indexOf(EventType.TOOL_CALL_END);
      expect(toolEnd).toBeGreaterThan(-1);

      // The reported failure was TEXT_MESSAGE_CONTENT for a message that was
      // never started, so the order of the two after the call is the assertion.
      const textStart = types.indexOf(EventType.TEXT_MESSAGE_START, toolEnd);
      const textContent = types.indexOf(
        EventType.TEXT_MESSAGE_CONTENT,
        toolEnd,
      );
      expect(textStart).toBeGreaterThan(-1);
      expect(textContent).toBeGreaterThan(textStart);

      expect(
        events.find(
          (e) =>
            e.type === EventType.TEXT_MESSAGE_CONTENT &&
            e.delta === "The result is 42",
        ),
      ).toBeDefined();
    });
  });
});
