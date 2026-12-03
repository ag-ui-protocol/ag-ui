import { describe, it, expect, vi } from "vitest";
import { Observable } from "rxjs";
import {
  AbstractAgent,
  BaseEvent,
  EventType,
  ReasoningEncryptedValueEvent,
  RunAgentInput,
  Message,
  ToolCallStartEvent,
} from "@ag-ui/client";
import { A2AMiddlewareAgent } from "./index";

class StubOrchestrationAgent extends AbstractAgent {
  constructor(private readonly events: BaseEvent[]) {
    super();
  }

  run(_input: RunAgentInput): Observable<BaseEvent> {
    return new Observable<BaseEvent>((observer) => {
      for (const event of this.events) {
        observer.next(event);
      }
      observer.complete();
    });
  }

  clone(): StubOrchestrationAgent {
    return new StubOrchestrationAgent(this.events);
  }
}

const TOOL_CALL_ID = "call-1";
const TOOL_NAME = "send_message_to_a2a_agent";

const orchestrationEvents = (): BaseEvent[] => [
  { type: EventType.RUN_STARTED, threadId: "t1", runId: "r1" } as BaseEvent,
  {
    type: EventType.TOOL_CALL_START,
    toolCallId: TOOL_CALL_ID,
    toolCallName: TOOL_NAME,
  } as BaseEvent,
  { type: EventType.TOOL_CALL_END, toolCallId: TOOL_CALL_ID } as BaseEvent,
  { type: EventType.RUN_FINISHED, threadId: "t1", runId: "r1" } as BaseEvent,
];

const assistantMessageWithArgs = (args: string): Message =>
  ({
    id: "msg-1",
    role: "assistant",
    content: "",
    toolCalls: [
      {
        id: TOOL_CALL_ID,
        type: "function",
        function: { name: TOOL_NAME, arguments: args },
      },
    ],
  }) as Message;

const makeInput = (): RunAgentInput =>
  ({
    threadId: "t1",
    runId: "r1",
    messages: [],
    tools: [],
    context: [],
    state: {},
    forwardedProps: {},
  }) as RunAgentInput;

/**
 * Collects the events emitted by the middleware, resolving on terminal
 * completion or error. Rejects if the stream neither completes nor errors,
 * which is the "hang" symptom of issue #2444.
 */
const collect = (agent: A2AMiddlewareAgent, input = makeInput()) =>
  new Promise<{ events: BaseEvent[]; error?: unknown; completed: boolean }>(
    (resolve, reject) => {
      const events: BaseEvent[] = [];
      const timer = setTimeout(
        () => reject(new Error("stream neither completed nor errored (hang)")),
        2000,
      );
      agent.run(input).subscribe({
        next: (event) => events.push(event),
        error: (error) => {
          clearTimeout(timer);
          resolve({ events, error, completed: false });
        },
        complete: () => {
          clearTimeout(timer);
          resolve({ events, completed: true });
        },
      });
    },
  );

describe("A2AMiddlewareAgent error handling (issue #2444)", () => {
  it("unsubscribes upstream during synchronous validation failure", async () => {
    const orchestrationAgent = new StubOrchestrationAgent([]);
    const teardown = vi.fn();
    let closedAfterStart = false;
    vi.spyOn(orchestrationAgent, "run").mockReturnValue(
      new Observable<BaseEvent>((observer) => {
        const [runStart, callStart] = orchestrationEvents();
        observer.next(runStart);
        observer.next(callStart);
        closedAfterStart = observer.closed;
        return teardown;
      }),
    );
    const agent = new A2AMiddlewareAgent({ agentUrls: [], orchestrationAgent });
    const input = makeInput();
    input.messages.push(assistantMessageWithArgs("{}"), {
      id: "completed-result",
      role: "tool",
      toolCallId: TOOL_CALL_ID,
      content: "Previous result",
    });

    const result = await collect(agent, input);

    expect(result.error).toMatchObject({
      message: expect.stringMatching(/already completed/),
    });
    expect(closedAfterStart).toBe(true);
    expect(teardown).toHaveBeenCalledOnce();
  });

  it("surfaces a RUN_ERROR when the pending tool call arguments are malformed JSON", async () => {
    const agent = new A2AMiddlewareAgent({
      agentUrls: [],
      orchestrationAgent: new StubOrchestrationAgent(orchestrationEvents()),
    });
    agent.messages = [assistantMessageWithArgs('{"agentName": "some-agent"')];

    const result = await collect(agent);

    const runError = result.events.find((e) => e.type === EventType.RUN_ERROR);
    expect(runError, "expected a RUN_ERROR event on the stream").toBeDefined();
    expect((runError as any).message).toMatch(new RegExp(TOOL_CALL_ID));
  });

  // Valid JSON is not the same thing as usable arguments. `JSON.parse("null")` succeeds, so the
  // parse guard lets it through and reading a field off the result throws where nothing is
  // catching yet: inside the synchronous `.map` callback, before `Promise.all` and its
  // `.catch(failRun)` exist. The stream then hangs rather than erroring.
  it.each([
    ["null", "null"],
    ["a bare number", "42"],
    ["a string", '"just a string"'],
    ["an array", "[]"],
  ])(
    "surfaces a RUN_ERROR when the tool call arguments parse to %s",
    async (_label, args) => {
      const agent = new A2AMiddlewareAgent({
        agentUrls: [],
        orchestrationAgent: new StubOrchestrationAgent(orchestrationEvents()),
      });
      agent.messages = [assistantMessageWithArgs(args)];

      const result = await collect(agent);

      const runError = result.events.find(
        (e) => e.type === EventType.RUN_ERROR,
      );
      expect(
        runError,
        "expected a RUN_ERROR event on the stream",
      ).toBeDefined();
      expect((runError as any).message).toMatch(new RegExp(TOOL_CALL_ID));
    },
  );

  // An object that parses cleanly can still be unusable. Without the agentName check these reach
  // the agent lookup as `undefined`, which fails with a message naming the wrong problem.
  it.each([
    ["is absent", "{}"],
    ["is not a string", '{"agentName": 123}'],
    ["is empty", '{"agentName": ""}'],
  ])("surfaces a RUN_ERROR when agentName %s", async (_label, args) => {
    const agent = new A2AMiddlewareAgent({
      agentUrls: [],
      orchestrationAgent: new StubOrchestrationAgent(orchestrationEvents()),
    });
    agent.messages = [assistantMessageWithArgs(args)];

    const result = await collect(agent);

    const runError = result.events.find((e) => e.type === EventType.RUN_ERROR);
    expect(runError, "expected a RUN_ERROR event on the stream").toBeDefined();
    expect((runError as any).message).toMatch(/agentName/);
  });

  // The task becomes the message body and the sender takes a string. Reachable before this change
  // only because the parsed value was `any`.
  it.each([
    ["is absent", '{"agentName": "some-agent"}'],
    ["is not a string", '{"agentName": "some-agent", "task": {"a": 1}}'],
  ])("surfaces a RUN_ERROR when task %s", async (_label, args) => {
    const agent = new A2AMiddlewareAgent({
      agentUrls: [],
      orchestrationAgent: new StubOrchestrationAgent(orchestrationEvents()),
    });
    agent.messages = [assistantMessageWithArgs(args)];

    const result = await collect(agent);

    const runError = result.events.find((e) => e.type === EventType.RUN_ERROR);
    expect(runError, "expected a RUN_ERROR event on the stream").toBeDefined();
    expect((runError as any).message).toMatch(/task/);
  });

  it("surfaces a RUN_ERROR when the A2A call rejects", async () => {
    const agent = new A2AMiddlewareAgent({
      agentUrls: [],
      orchestrationAgent: new StubOrchestrationAgent(orchestrationEvents()),
    });
    agent.messages = [
      assistantMessageWithArgs(
        JSON.stringify({ agentName: "missing-agent", task: "hi" }),
      ),
    ];

    const result = await collect(agent);

    const runError = result.events.find((e) => e.type === EventType.RUN_ERROR);
    expect(runError, "expected a RUN_ERROR event on the stream").toBeDefined();
    expect((runError as any).message).toMatch(/missing-agent/);
  });
});

describe("delegated call arguments (PNI-549)", () => {
  /** An orchestrator whose stream counts its subscriptions. */
  class CountingOrchestrationAgent extends StubOrchestrationAgent {
    subscriptions = 0;
    run(input: RunAgentInput): Observable<BaseEvent> {
      return new Observable<BaseEvent>((observer) => {
        this.subscriptions += 1;
        return super.run(input).subscribe(observer);
      });
    }
  }

  const streamedArgsEvents = (args: string): BaseEvent[] => [
    { type: EventType.RUN_STARTED, threadId: "t1", runId: "r1" } as BaseEvent,
    {
      type: EventType.TOOL_CALL_START,
      toolCallId: TOOL_CALL_ID,
      toolCallName: TOOL_NAME,
    } as BaseEvent,
    // Split across two deltas, as streaming models send them.
    { type: EventType.TOOL_CALL_ARGS, toolCallId: TOOL_CALL_ID, delta: args.slice(0, 10) } as BaseEvent,
    { type: EventType.TOOL_CALL_ARGS, toolCallId: TOOL_CALL_ID, delta: args.slice(10) } as BaseEvent,
    { type: EventType.TOOL_CALL_END, toolCallId: TOOL_CALL_ID } as BaseEvent,
    { type: EventType.RUN_FINISHED, threadId: "t1", runId: "r1" } as BaseEvent,
  ];

  it("reads the arguments from the stream and runs the orchestrator once", async () => {
    const orchestrationAgent = new CountingOrchestrationAgent(
      streamedArgsEvents(JSON.stringify({ agentName: "missing-agent", task: "hi" })),
    );
    const agent = new A2AMiddlewareAgent({ agentUrls: [], orchestrationAgent });
    // No seeded messages: the arguments exist only in TOOL_CALL_ARGS.

    const result = await collect(agent);

    // Reaching the agent lookup means the streamed arguments were parsed.
    const runError = result.events.find((e) => e.type === EventType.RUN_ERROR);
    expect((runError as any)?.message).toMatch(/missing-agent/);
    expect(orchestrationAgent.subscriptions).toBe(1);
  });

  it.each([
    ["an unfinished call", false],
    ["an unfinished call and an existing reply", true],
  ])(
    "places a replayed delegation result before newer messages for %s",
    async (_label, withExistingReply) => {
      const financeCallId = "call-finance";
      const answeredCallId = "call-finance-answered";
      const itCallId = "call-it";
      const financeParent = "assistant-finance";
      const itParent = "assistant-it";
      const financeArgs = JSON.stringify({
        agentName: "Finance Agent",
        task: "Look up the reference for invoice 42.",
      });
      const itArgs = JSON.stringify({
        agentName: "IT Agent",
        task: "Look up the reference for ticket 73.",
      });
      const delegation = (
        toolCallId: string,
        parentMessageId: string,
        args: string,
      ) =>
        streamedArgsEvents(args)
          .slice(1, -1)
          .map((event) => ({
            ...event,
            toolCallId,
            ...(event.type === EventType.TOOL_CALL_START && {
              parentMessageId,
            }),
          }));
      const start = {
        type: EventType.RUN_STARTED,
        threadId: "t1",
        runId: "r1",
      };
      const finish = {
        type: EventType.RUN_FINISHED,
        threadId: "t1",
        runId: "r1",
      };
      const orchestrationAgent = new StubOrchestrationAgent([
        start,
        ...delegation(itCallId, itParent, itArgs),
        ...delegation(financeCallId, financeParent, financeArgs),
        finish,
      ]);
      const nextRun = new StubOrchestrationAgent([start, finish]);
      const continuation = vi.fn((input: RunAgentInput) => nextRun.run(input));
      const firstRun = orchestrationAgent.run.bind(orchestrationAgent);
      vi.spyOn(orchestrationAgent, "run")
        .mockImplementationOnce(firstRun)
        .mockImplementation(continuation);

      vi.stubGlobal(
        "fetch",
        vi.fn((url: string, init?: RequestInit) => {
          const { origin, hostname } = new URL(url);
          const finance = hostname === "finance.example";
          return init?.method === "POST"
            ? Response.json({
                jsonrpc: "2.0",
                id: JSON.parse(String(init.body)).id,
                result: {
                  kind: "message",
                  messageId: finance ? "finance-result" : "it-result",
                  role: "agent",
                  parts: [{ kind: "text", text: finance ? "FIN-42" : "IT-73" }],
                },
              })
            : Response.json({
                name: finance ? "Finance Agent" : "IT Agent",
                description: finance ? "Invoice lookups" : "IT ticket lookups",
                url: origin,
                version: "1.0.0",
                capabilities: {},
                defaultInputModes: ["text"],
                defaultOutputModes: ["text"],
                skills: [],
              });
        }),
      );

      try {
        const agent = new A2AMiddlewareAgent({
          agentUrls: ["https://finance.example", "https://it.example"],
          orchestrationAgent,
        });
        const input = makeInput();
        const answeredCall = {
          id: answeredCallId,
          type: "function" as const,
          function: { name: TOOL_NAME, arguments: financeArgs },
        };
        const existingReply = {
          id: "answered-finance-result",
          role: "tool" as const,
          toolCallId: answeredCallId,
          content: "FIN-41",
        };
        const laterUserMessage = {
          id: "later-request",
          role: "user" as const,
          content: "Please include the IT ticket too.",
        };
        input.messages.push(
          {
            id: "request",
            role: "user",
            content: "Find the invoice and ticket references.",
          },
          {
            id: financeParent,
            role: "assistant",
            toolCalls: [
              ...(withExistingReply ? [answeredCall] : []),
              {
                id: financeCallId,
                type: "function",
                function: { name: TOOL_NAME, arguments: financeArgs },
              },
            ],
          },
        );
        if (withExistingReply) {
          input.messages.push(existingReply, laterUserMessage);
        }
        const result = await collect(agent, input);
        expect(result.completed).toBe(true);
        expect(continuation).toHaveBeenCalledTimes(1);
        const messages = continuation.mock.calls[0][0].messages.slice(2);
        expect(messages).toMatchObject([
          {
            id: financeParent,
            role: "assistant",
            toolCalls: [
              ...(withExistingReply ? [{ id: answeredCallId }] : []),
              { id: financeCallId },
            ],
          },
          ...(withExistingReply ? [existingReply] : []),
          { role: "tool", toolCallId: financeCallId, content: "FIN-42" },
          ...(withExistingReply ? [laterUserMessage] : []),
          { id: itParent, role: "assistant", toolCalls: [{ id: itCallId }] },
          { role: "tool", toolCallId: itCallId, content: "IT-73" },
        ]);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it.each([
    ["a single call", ["finance-request"]],
    [
      "parallel calls in the same assistant message",
      ["finance-request", "finance-request"],
    ],
    [
      "calls in separate assistant messages",
      ["finance-request", "second-request"],
    ],
    ["two calls without parent message IDs", [undefined, undefined]],
    ["a parent ID that belongs to a user message", ["user-request"]],
    [
      "an explicit parent and fallback that both match the user message ID",
      [TOOL_CALL_ID],
      true,
      undefined,
      { occupiedFallback: "user" as const },
    ],
    [
      "a parentless call whose fallback matches the user message ID",
      [undefined],
      false,
      undefined,
      { occupiedFallback: "user" as const },
    ],
    [
      "a parentless call whose fallback matches an earlier assistant message ID",
      [undefined],
      false,
      undefined,
      { occupiedFallback: "assistant" as const },
    ],
    [
      "an explicit parent and fallback that match a streamed user message ID",
      [TOOL_CALL_ID],
      false,
      undefined,
      { occupiedFallback: "streamed user" as const },
    ],
    ["metadata on a streamed call", ["finance-request"], true],
    [
      "streamed text metadata on only one of two assistant parents",
      ["finance-request", "second-request"],
      true,
      undefined,
      { withParentMetadata: true },
    ],
    [
      "streamed text metadata on a seeded assistant with an unfinished call",
      ["earlier-reply"],
      false,
      "",
      { withParentMetadata: true },
    ],
    [
      "an encrypted value streamed before a new call starts",
      ["finance-request"],
      false,
      undefined,
      { encryptedBeforeStart: true },
    ],
    ["a seeded call with empty arguments", ["earlier-reply"], false, ""],
    [
      "a seeded call with stale arguments and streamed metadata",
      ["earlier-reply"],
      true,
      '{"agentName":"Finance Agent","task":"Old request"}',
    ],
    [
      "a seeded call with an encrypted value streamed after the call ends",
      ["earlier-reply"],
      false,
      "",
      { encryptedAfterEnd: true },
    ],
    ["a parentless replay of an unfinished call", [undefined], false, ""],
    [
      "a reused ID from a completed call",
      ["finance-request"],
      false,
      '{"agentName":"Finance Agent","task":"Old request"}',
      { completed: true, rejected: /already completed/ },
    ],
    [
      "a reused ID under a different assistant message",
      ["finance-request"],
      false,
      '{"agentName":"Finance Agent","task":"Old request"}',
      { rejected: /already belongs to assistant message/ },
    ],
  ])(
    "keeps the assistant calls and A2A results together for %s",
    async (
      _,
      parentIds,
      withMetadata = false,
      seededArguments?: string,
      {
        encryptedBeforeStart,
        encryptedAfterEnd,
        completed,
        occupiedFallback,
        rejected,
        withParentMetadata,
      }: {
        encryptedBeforeStart?: boolean;
        encryptedAfterEnd?: boolean;
        completed?: boolean;
        occupiedFallback?: "user" | "assistant" | "streamed user";
        rejected?: RegExp;
        withParentMetadata?: boolean;
      } = {},
    ) => {
      const args = JSON.stringify({
        agentName: "Finance Agent",
        task: "Find the reference",
      });
      const events = streamedArgsEvents(args);
      const eventMetadata = [
        { traceId: "finance-1", phase: "start", detail: { initial: true } },
        { phase: "args", detail: { latest: true } },
        { chunkCount: 2 },
        { phase: "end", finishReason: "stop" },
      ];
      const expectedMetadata = withMetadata
        ? {
            traceId: "finance-1",
            phase: "end",
            detail: { latest: true },
            chunkCount: 2,
            finishReason: "stop",
          }
        : undefined;
      const callEvents = parentIds.flatMap((parentMessageId, index) =>
        events.slice(1, -1).map((event, eventIndex) => ({
          ...event,
          toolCallId: `call-${index + 1}`,
          ...(withMetadata ? { metadata: eventMetadata[eventIndex] } : {}),
          ...(event.type === EventType.TOOL_CALL_START
            ? { parentMessageId }
            : {}),
        })),
      );
      const encryptedEvent: ReasoningEncryptedValueEvent = {
        type: EventType.REASONING_ENCRYPTED_VALUE,
        subtype: "tool-call",
        entityId: TOOL_CALL_ID,
        encryptedValue: "streamed-opaque-value",
      };
      const streamedEncryption = encryptedBeforeStart || encryptedAfterEnd;
      const precedingEvents: BaseEvent[] = [];
      const parentMetadata = {
        traceId: "parent-trace",
        usage: { inputTokens: 5 },
        phase: "end",
      };
      if (withParentMetadata) {
        const messageId = parentIds[0];
        precedingEvents.push(
          {
            type: EventType.TEXT_MESSAGE_START,
            messageId,
            metadata: { traceId: "parent-trace", phase: "start" },
          } as BaseEvent,
          {
            type: EventType.TEXT_MESSAGE_CONTENT,
            messageId,
            delta: "I'll ask Finance.",
            metadata: { usage: { inputTokens: 5 }, phase: "content" },
          } as BaseEvent,
          {
            type: EventType.TEXT_MESSAGE_END,
            messageId,
            metadata: { phase: "end" },
          } as BaseEvent,
        );
      }
      if (occupiedFallback === "streamed user") {
        precedingEvents.push(
          {
            type: EventType.TEXT_MESSAGE_START,
            messageId: TOOL_CALL_ID,
            role: "user",
          } as BaseEvent,
          {
            type: EventType.TEXT_MESSAGE_END,
            messageId: TOOL_CALL_ID,
          } as BaseEvent,
        );
      }
      const orchestrationAgent = new StubOrchestrationAgent([
        events[0],
        ...(encryptedBeforeStart ? [encryptedEvent] : []),
        ...precedingEvents,
        ...callEvents,
        ...(encryptedAfterEnd ? [encryptedEvent] : []),
        events[events.length - 1],
      ]);
      const finish = new StubOrchestrationAgent([
        { type: EventType.RUN_STARTED, threadId: "t1", runId: "r1" },
        { type: EventType.RUN_FINISHED, threadId: "t1", runId: "r1" },
      ]);
      const continuation = vi.fn((input: RunAgentInput) => finish.run(input));
      const firstRun = orchestrationAgent.run.bind(orchestrationAgent);
      vi.spyOn(orchestrationAgent, "run")
        .mockImplementationOnce(firstRun)
        .mockImplementation(continuation);
      const card = {
        name: "Finance Agent",
        description: "Finance",
        url: "https://finance.example",
        version: "1.0.0",
        capabilities: {},
        defaultInputModes: ["text"],
        defaultOutputModes: ["text"],
        skills: [],
      };
      const reply = {
        jsonrpc: "2.0",
        result: {
          kind: "message",
          messageId: "finance-reply",
          role: "agent",
          parts: [{ kind: "text", text: "FIN-4242" }],
        },
      };
      const send = vi.fn((body: string) =>
        Response.json({ ...reply, id: JSON.parse(body).id }),
      );
      vi.stubGlobal(
        "fetch",
        vi.fn((_url, init) =>
          init?.method === "POST" ? send(init.body) : Response.json(card),
        ),
      );

      try {
        const agent = new A2AMiddlewareAgent({
          agentUrls: ["https://finance.example"],
          orchestrationAgent,
        });
        const input = makeInput();
        const userRequest = {
          id: occupiedFallback === "user" ? TOOL_CALL_ID : "user-request",
          role: "user" as const,
          content: "Ask Finance for the reference.",
        };
        const earlierReply = {
          id: occupiedFallback === "assistant" ? TOOL_CALL_ID : "earlier-reply",
          role: "assistant" as const,
          content: "I'll ask Finance.",
          ...(withParentMetadata &&
            seededArguments !== undefined && {
              metadata: { seeded: true, phase: "earlier" },
            }),
        };
        const seededCall =
          seededArguments === undefined
            ? undefined
            : {
                id: TOOL_CALL_ID,
                type: "function" as const,
                function: {
                  name: `${TOOL_NAME}_old`,
                  arguments: seededArguments,
                },
                encryptedValue: "seeded-opaque-value",
                metadata: { seeded: true },
              };
        input.messages.push(
          { ...userRequest },
          {
            ...earlierReply,
            ...(seededCall && { toolCalls: [{ ...seededCall }] }),
          },
        );
        if (completed) {
          input.messages.push({
            id: "earlier-result",
            role: "tool",
            toolCallId: TOOL_CALL_ID,
            content: "Earlier result",
          });
        }
        const originalMessages = structuredClone(input.messages);
        const result = await collect(agent, input);

        if (rejected) {
          expect(result.completed).toBe(false);
          expect(result.error).toBeInstanceOf(Error);
          expect(result.events).toContainEqual(
            expect.objectContaining({
              type: EventType.RUN_ERROR,
              message: expect.stringMatching(rejected),
            }),
          );
          expect(result.events.map((event) => event.type)).not.toContain(
            EventType.TOOL_CALL_START,
          );
          expect(send).not.toHaveBeenCalled();
          expect(continuation).not.toHaveBeenCalled();
          expect(input.messages.slice(1)).toEqual(originalMessages);
          return;
        }
        expect(result.completed).toBe(true);
        if (streamedEncryption) {
          expect(result.events).toContainEqual(encryptedEvent);
        }
        expect(send).toHaveBeenCalledTimes(parentIds.length);
        expect(continuation).toHaveBeenCalledTimes(1);
        const continuedMessages =
          continuation.mock.calls[0][0].messages.slice(1);
        if (seededCall) {
          expect(
            JSON.parse(send.mock.calls[0][0]).params.message.parts,
          ).toEqual([{ kind: "text", text: "Find the reference" }]);
          expect(continuedMessages).toEqual([
            userRequest,
            {
              ...earlierReply,
              ...(withParentMetadata && {
                metadata: { ...earlierReply.metadata, ...parentMetadata },
              }),
              toolCalls: [
                {
                  ...seededCall,
                  function: { name: TOOL_NAME, arguments: args },
                  ...(streamedEncryption && {
                    encryptedValue: encryptedEvent.encryptedValue,
                  }),
                  metadata: { seeded: true, ...expectedMetadata },
                },
              ],
            },
            {
              id: expect.any(String),
              role: "tool",
              toolCallId: TOOL_CALL_ID,
              content: "FIN-4242",
            },
          ]);
          return;
        }
        const forwardedStarts = result.events.filter(
          (event): event is ToolCallStartEvent =>
            event.type === EventType.TOOL_CALL_START,
        );
        const assistantIds = parentIds.map((parentId, index) => {
          if (occupiedFallback && index === 0) {
            const forwarded = forwardedStarts[index];
            expect(forwarded.toolCallId).toBe(TOOL_CALL_ID);
            expect(forwarded.parentMessageId).toEqual(expect.any(String));
            expect(forwarded.parentMessageId).not.toBe(TOOL_CALL_ID);
            expect(forwarded.metadata).toEqual(
              withMetadata ? eventMetadata[0] : undefined,
            );
            return forwarded.parentMessageId!;
          }
          return parentId && parentId !== userRequest.id
            ? parentId
            : `call-${index + 1}`;
        });
        const expected = [...new Set(assistantIds)].flatMap((parentId) => {
          const callIds = assistantIds.flatMap((id, index) =>
            id === parentId ? [`call-${index + 1}`] : [],
          );
          return [
            {
              id: parentId,
              role: "assistant",
              ...(withParentMetadata &&
                parentId === parentIds[0] && {
                  metadata: parentMetadata,
                }),
              toolCalls: callIds.map((id) => ({
                id,
                type: "function",
                function: { name: TOOL_NAME, arguments: args },
                ...(expectedMetadata && { metadata: expectedMetadata }),
                ...(streamedEncryption &&
                  id === encryptedEvent.entityId && {
                    encryptedValue: encryptedEvent.encryptedValue,
                  }),
              })),
            },
            ...callIds.map((toolCallId) => ({
              id: expect.any(String),
              role: "tool",
              toolCallId,
              content: "FIN-4242",
            })),
          ];
        });
        expect(continuedMessages).toEqual([
          userRequest,
          earlierReply,
          ...expected,
        ]);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );
});

describe("debug logging", () => {
  // agent.debug is a resolved config object, so a bare `if (this.debug)` was
  // always true and every delegated task and reply was logged.
  const runDelegation = async (debug?: boolean) => {
    const agent = new A2AMiddlewareAgent({
      agentUrls: [],
      orchestrationAgent: new StubOrchestrationAgent(orchestrationEvents()),
      debug,
    });
    agent.messages = [
      assistantMessageWithArgs(JSON.stringify({ agentName: "missing-agent", task: "hi" })),
    ];
    const spy = vi.spyOn(console, "debug").mockImplementation(() => {});
    try {
      await collect(agent);
      return spy.mock.calls.some(([message]) => message === "sending message to a2a agent");
    } finally {
      spy.mockRestore();
    }
  };

  it("stays quiet unless debug is enabled", async () => {
    expect(await runDelegation()).toBe(false);
  });

  it("logs delegations when debug is enabled", async () => {
    expect(await runDelegation(true)).toBe(true);
  });
});

describe("A2AMiddlewareAgent.clone", () => {
  // CopilotKit runs a clone per request; AbstractAgent.clone() alone drops the
  // middleware's own fields, and the clone's first run then fails reading the
  // agent cards.
  it("keeps the agent cards, instructions and orchestrator, so a clone runs", async () => {
    const orchestrationAgent = new StubOrchestrationAgent(orchestrationEvents());
    const agent = new A2AMiddlewareAgent({
      agentUrls: [],
      instructions: "Delegate to the departments.",
      orchestrationAgent,
    });

    const cloned = agent.clone();
    expect(cloned.instructions).toBe("Delegate to the departments.");
    expect(cloned.agentCards).toBe(agent.agentCards);
    expect(cloned.orchestrationAgent).not.toBe(orchestrationAgent);

    cloned.messages = [
      assistantMessageWithArgs(JSON.stringify({ agentName: "missing-agent", task: "hi" })),
    ];
    const result = await collect(cloned);

    // The run gets as far as resolving the delegated agent, which only
    // happens with the cards and the orchestrator in place.
    const runError = result.events.find((e) => e.type === EventType.RUN_ERROR);
    expect((runError as any)?.message).toMatch(/missing-agent/);
  });
});
