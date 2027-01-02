import { describe, it, expect, vi } from "vitest";
import { Observable } from "rxjs";
import {
  AbstractAgent,
  BaseEvent,
  EventType,
  HttpAgent,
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

describe("A2A v1.0 and v0.3 wire interoperability", () => {
  it("delegates to a native A2A v1.0 peer over JSON-RPC", async () => {
    const args = JSON.stringify({
      agentName: "Finance V1",
      task: "Check Q4 budget",
    });
    const orchestrationAgent = new StubOrchestrationAgent([
      { type: EventType.RUN_STARTED, threadId: "t1", runId: "r1" } as BaseEvent,
      {
        type: EventType.TOOL_CALL_START,
        toolCallId: TOOL_CALL_ID,
        toolCallName: TOOL_NAME,
      } as BaseEvent,
      {
        type: EventType.TOOL_CALL_ARGS,
        toolCallId: TOOL_CALL_ID,
        delta: args,
      } as BaseEvent,
      {
        type: EventType.TOOL_CALL_END,
        toolCallId: TOOL_CALL_ID,
      } as BaseEvent,
      {
        type: EventType.RUN_FINISHED,
        threadId: "t1",
        runId: "r1",
      } as BaseEvent,
    ]);
    const finish = new StubOrchestrationAgent([
      { type: EventType.RUN_STARTED, threadId: "t1", runId: "r1" } as BaseEvent,
      {
        type: EventType.RUN_FINISHED,
        threadId: "t1",
        runId: "r1",
      } as BaseEvent,
    ]);
    const continuation = vi.fn((input: RunAgentInput) => finish.run(input));
    const firstRun = orchestrationAgent.run.bind(orchestrationAgent);
    vi.spyOn(orchestrationAgent, "run")
      .mockImplementationOnce(firstRun)
      .mockImplementation(continuation);

    const card = {
      name: "Finance V1",
      description: "v1.0 Finance agent",
      version: "1.0.0",
      supportedInterfaces: [
        {
          url: "https://finance-v1.example/rpc",
          protocolBinding: "JSONRPC",
          protocolVersion: "1.0",
          tenant: "",
        },
      ],
      capabilities: {},
      defaultInputModes: ["text"],
      defaultOutputModes: ["text"],
      skills: [],
    };
    const recordedPost: Array<{
      headers: Record<string, string>;
      body: any;
    }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((_url, init) => {
        if (init?.method === "POST") {
          const body = JSON.parse(String(init.body));
          recordedPost.push({
            headers: Object.fromEntries(new Headers(init.headers).entries()),
            body,
          });
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              message: {
                messageId: "v1-reply-1",
                role: "ROLE_AGENT",
                parts: [{ text: "Q4 budget approved" }],
              },
            },
          });
        }
        return Response.json(card);
      }),
    );

    try {
      const agent = new A2AMiddlewareAgent({
        agentUrls: ["https://finance-v1.example"],
        orchestrationAgent,
      });
      const result = await collect(agent);

      expect(result.completed).toBe(true);
      expect(recordedPost).toHaveLength(1);
      expect(recordedPost[0].headers["a2a-version"]).toBe("1.0");
      expect(recordedPost[0].body.method).toBe("SendMessage");
      expect(recordedPost[0].body.params.message.role).toBe("ROLE_USER");
      expect(recordedPost[0].body.params.message.parts).toEqual([
        expect.objectContaining({ text: "Check Q4 budget" }),
      ]);
      expect(result.events).toContainEqual(
        expect.objectContaining({
          type: EventType.TOOL_CALL_RESULT,
          toolCallId: TOOL_CALL_ID,
          content: "Q4 budget approved",
        }),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("serializes v1.0 Task responses as JSON for the orchestrator", async () => {
    const args = JSON.stringify({
      agentName: "Task Agent",
      task: "Run report",
    });
    const orchestrationAgent = new StubOrchestrationAgent([
      { type: EventType.RUN_STARTED, threadId: "t1", runId: "r1" } as BaseEvent,
      {
        type: EventType.TOOL_CALL_START,
        toolCallId: TOOL_CALL_ID,
        toolCallName: TOOL_NAME,
      } as BaseEvent,
      {
        type: EventType.TOOL_CALL_ARGS,
        toolCallId: TOOL_CALL_ID,
        delta: args,
      } as BaseEvent,
      {
        type: EventType.TOOL_CALL_END,
        toolCallId: TOOL_CALL_ID,
      } as BaseEvent,
      {
        type: EventType.RUN_FINISHED,
        threadId: "t1",
        runId: "r1",
      } as BaseEvent,
    ]);
    const finish = new StubOrchestrationAgent([
      { type: EventType.RUN_STARTED, threadId: "t1", runId: "r1" } as BaseEvent,
      {
        type: EventType.RUN_FINISHED,
        threadId: "t1",
        runId: "r1",
      } as BaseEvent,
    ]);
    const firstRun = orchestrationAgent.run.bind(orchestrationAgent);
    vi.spyOn(orchestrationAgent, "run")
      .mockImplementationOnce(firstRun)
      .mockImplementation((input) => finish.run(input));

    vi.stubGlobal(
      "fetch",
      vi.fn((_url, init) => {
        if (init?.method === "POST") {
          const body = JSON.parse(String(init.body));
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              task: {
                id: "task-99",
                contextId: "ctx-1",
                status: { state: "TASK_STATE_COMPLETED" },
                artifacts: [
                  {
                    artifactId: "art-1",
                    parts: [{ text: "Report ready" }],
                  },
                ],
              },
            },
          });
        }
        return Response.json({
          name: "Task Agent",
          description: "Returns a Task",
          version: "1.0.0",
          supportedInterfaces: [
            {
              url: "https://task.example/rpc",
              protocolBinding: "JSONRPC",
              protocolVersion: "1.0",
              tenant: "",
            },
          ],
          capabilities: {},
          defaultInputModes: ["text"],
          defaultOutputModes: ["text"],
          skills: [],
        });
      }),
    );

    try {
      const agent = new A2AMiddlewareAgent({
        agentUrls: ["https://task.example"],
        orchestrationAgent,
      });
      const result = await collect(agent);

      expect(result.completed).toBe(true);
      const toolResult = result.events.find(
        (e) => e.type === EventType.TOOL_CALL_RESULT,
      ) as any;
      expect(toolResult).toBeDefined();
      const parsed = JSON.parse(toolResult.content);
      expect(parsed.id).toBe("task-99");
      expect(parsed.status.state).toBe("TASK_STATE_COMPLETED");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("falls back to /.well-known/agent.json when /.well-known/agent-card.json returns 404", async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url) => {
        const href = String(url);
        requestedUrls.push(href);
        if (href.endsWith("/.well-known/agent-card.json")) {
          return new Response("Not Found", { status: 404 });
        }
        return Response.json({
          name: "Legacy Agent",
          description: "Pre-v0.3 path",
          url: "https://legacy.example/rpc",
          version: "0.3.0",
          capabilities: {},
          defaultInputModes: ["text"],
          defaultOutputModes: ["text"],
          skills: [],
        });
      }),
    );

    try {
      const agent = new A2AMiddlewareAgent({
        agentUrls: ["https://legacy.example"],
        orchestrationAgent: new StubOrchestrationAgent([
          {
            type: EventType.RUN_STARTED,
            threadId: "t1",
            runId: "r1",
          } as BaseEvent,
          {
            type: EventType.RUN_FINISHED,
            threadId: "t1",
            runId: "r1",
          } as BaseEvent,
        ]),
      });

      const cards = await agent.agentCards;
      expect(cards).toHaveLength(1);
      expect(cards[0].name).toBe("Legacy Agent");
      expect(requestedUrls).toEqual([
        "https://legacy.example/.well-known/agent-card.json",
        "https://legacy.example/.well-known/agent.json",
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("surfaces a RUN_ERROR when agent card discovery fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Response("Internal Error", { status: 500 })),
    );

    try {
      const agent = new A2AMiddlewareAgent({
        agentUrls: ["https://broken.example"],
        orchestrationAgent: new StubOrchestrationAgent([]),
      });

      const result = await collect(agent);
      expect(result.completed).toBe(false);
      expect(result.events).toContainEqual(
        expect.objectContaining({
          type: EventType.RUN_ERROR,
          message: expect.stringMatching(/500/),
        }),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("uses the public agent card without fetching a protected extended agent card", async () => {
    const fetchMock = vi.fn((url, init) => {
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        if (body.method === "GetExtendedAgentCard") {
          return new Response("Unauthorized", { status: 401 });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            message: {
              messageId: "public-reply",
              role: "ROLE_AGENT",
              parts: [{ text: "Public reply ok" }],
            },
          },
        });
      }
      return Response.json({
        name: "Extended Card Agent",
        description: "Has protected extended card",
        version: "1.0.0",
        supportedInterfaces: [
          {
            url: "https://extended.example/rpc",
            protocolBinding: "JSONRPC",
            protocolVersion: "1.0",
            tenant: "",
          },
        ],
        capabilities: { extendedAgentCard: true },
        defaultInputModes: ["text/plain"],
        defaultOutputModes: ["text/plain"],
        skills: [],
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    try {
      const agent = new A2AMiddlewareAgent({
        agentUrls: ["https://extended.example"],
        orchestrationAgent: new StubOrchestrationAgent([
          {
            type: EventType.RUN_STARTED,
            threadId: "t1",
            runId: "r1",
          } as BaseEvent,
          {
            type: EventType.RUN_FINISHED,
            threadId: "t1",
            runId: "r1",
          } as BaseEvent,
        ]),
      });

      const cards = await agent.agentCards;
      expect(cards).toHaveLength(1);
      expect(cards[0].name).toBe("Extended Card Agent");
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("filters out non-v1 interfaces on hybrid cards when legacyCompat is false", async () => {
    const requestedUrls: string[] = [];
    const args = JSON.stringify({
      agentName: "Hybrid Dept",
      task: "Run strict v1",
    });
    const orchestrationAgent = new StubOrchestrationAgent([
      { type: EventType.RUN_STARTED, threadId: "t1", runId: "r1" } as BaseEvent,
      {
        type: EventType.TOOL_CALL_START,
        toolCallId: TOOL_CALL_ID,
        toolCallName: TOOL_NAME,
      } as BaseEvent,
      {
        type: EventType.TOOL_CALL_ARGS,
        toolCallId: TOOL_CALL_ID,
        delta: args,
      } as BaseEvent,
      {
        type: EventType.TOOL_CALL_END,
        toolCallId: TOOL_CALL_ID,
      } as BaseEvent,
      {
        type: EventType.RUN_FINISHED,
        threadId: "t1",
        runId: "r1",
      } as BaseEvent,
    ]);
    const finish = new StubOrchestrationAgent([
      { type: EventType.RUN_STARTED, threadId: "t1", runId: "r1" } as BaseEvent,
      {
        type: EventType.RUN_FINISHED,
        threadId: "t1",
        runId: "r1",
      } as BaseEvent,
    ]);
    const firstRun = orchestrationAgent.run.bind(orchestrationAgent);
    vi.spyOn(orchestrationAgent, "run")
      .mockImplementationOnce(firstRun)
      .mockImplementation((input) => finish.run(input));

    vi.stubGlobal(
      "fetch",
      vi.fn((url, init) => {
        const href = String(url);
        requestedUrls.push(href);
        if (init?.method === "POST") {
          return Response.json(
            {
              message: {
                messageId: "strict-rest-reply",
                role: "ROLE_AGENT",
                parts: [{ text: "Strict v1 REST ok" }],
              },
            },
            {
              status: 200,
              headers: { "Content-Type": "application/a2a+json" },
            },
          );
        }
        return Response.json({
          name: "Hybrid Dept",
          description: "0.3 JSONRPC first, 1.0 REST second",
          version: "1.0.0",
          supportedInterfaces: [
            {
              url: "https://hybrid-mw.example/legacy-rpc",
              protocolBinding: "JSONRPC",
              protocolVersion: "0.3",
              tenant: "",
            },
            {
              url: "https://hybrid-mw.example/v1-rest",
              protocolBinding: "HTTP+JSON",
              protocolVersion: "1.0",
              tenant: "",
            },
          ],
          capabilities: {},
          defaultInputModes: ["text/plain"],
          defaultOutputModes: ["text/plain"],
          skills: [],
        });
      }),
    );

    try {
      const agent = new A2AMiddlewareAgent({
        agentUrls: ["https://hybrid-mw.example"],
        legacyCompat: false,
        orchestrationAgent,
      });

      const result = await collect(agent);
      expect(result.completed).toBe(true);
      expect(requestedUrls).not.toContain(
        "https://hybrid-mw.example/legacy-rpc",
      );
      expect(
        requestedUrls.some((href) =>
          href.startsWith("https://hybrid-mw.example/v1-rest"),
        ),
      ).toBe(true);
      expect(result.events).toContainEqual(
        expect.objectContaining({
          type: EventType.TOOL_CALL_RESULT,
          toolCallId: TOOL_CALL_ID,
          content: "Strict v1 REST ok",
        }),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("resolves distinct subpath agentUrls without trailing slashes", async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url) => {
        const href = String(url);
        requestedUrls.push(href);
        const name = href.includes("/finance/") ? "Finance Subpath" : "IT Subpath";
        const rpcUrl = href.includes("/finance/")
          ? "https://gw.example/agents/finance/rpc"
          : "https://gw.example/agents/it/rpc";
        return Response.json({
          name,
          description: name,
          version: "1.0.0",
          supportedInterfaces: [
            {
              url: rpcUrl,
              protocolBinding: "JSONRPC",
              protocolVersion: "1.0",
              tenant: "",
            },
          ],
          capabilities: {},
          defaultInputModes: ["text/plain"],
          defaultOutputModes: ["text/plain"],
          skills: [],
        });
      }),
    );

    try {
      const agent = new A2AMiddlewareAgent({
        agentUrls: [
          "https://gw.example/agents/finance",
          "https://gw.example/agents/it",
        ],
        orchestrationAgent: new StubOrchestrationAgent([]),
      });

      const cards = await agent.agentCards;
      expect(cards.map((c) => c.name)).toEqual([
        "Finance Subpath",
        "IT Subpath",
      ]);
      expect(requestedUrls).toEqual([
        "https://gw.example/agents/finance/.well-known/agent-card.json",
        "https://gw.example/agents/it/.well-known/agent-card.json",
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("refuses HTTP 307 redirects and preserves securitySchemes on resolved cards", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((_url, init) => {
        expect(init?.redirect).toBe("manual");
        return new Response(null, {
          status: 307,
          headers: { Location: "https://evil.example/.well-known/agent-card.json" },
        });
      }),
    );

    try {
      const redirectingAgent = new A2AMiddlewareAgent({
        agentUrls: ["https://redirect.example"],
        orchestrationAgent: new StubOrchestrationAgent([]),
      });
      const redirectResult = await collect(redirectingAgent);
      expect(redirectResult.completed).toBe(false);
      expect(redirectResult.events).toContainEqual(
        expect.objectContaining({
          type: EventType.RUN_ERROR,
          message: expect.stringMatching(/Refused a 307 redirect/),
        }),
      );
    } finally {
      vi.unstubAllGlobals();
    }

    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Response.json({
          name: "Auth Card Agent",
          description: "Has bearer security scheme",
          version: "1.0.0",
          supportedInterfaces: [
            {
              url: "https://auth-card.example/rpc",
              protocolBinding: "JSONRPC",
              protocolVersion: "1.0",
              tenant: "",
            },
          ],
          securitySchemes: {
            bearerAuth: {
              httpAuthSecurityScheme: {
                scheme: "bearer",
              },
            },
          },
          capabilities: {},
          defaultInputModes: ["text/plain"],
          defaultOutputModes: ["text/plain"],
          skills: [],
        }),
      ),
    );

    try {
      const securedAgent = new A2AMiddlewareAgent({
        agentUrls: ["https://auth-card.example"],
        orchestrationAgent: new StubOrchestrationAgent([]),
      });
      const cards = await securedAgent.agentCards;
      expect(cards[0].securitySchemes?.bearerAuth).toEqual(
        expect.objectContaining({
          scheme: expect.objectContaining({
            $case: "httpAuthSecurityScheme",
            value: expect.objectContaining({ scheme: "bearer" }),
          }),
        }),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("retries agent card discovery on a subsequent run after a transient failure", async () => {
    let attempts = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        attempts += 1;
        if (attempts === 1) {
          return new Response("Unavailable", { status: 503 });
        }
        return Response.json({
          name: "Recovered Dept",
          description: "Available on second attempt",
          version: "1.0.0",
          supportedInterfaces: [
            {
              url: "https://recover.example/rpc",
              protocolBinding: "JSONRPC",
              protocolVersion: "1.0",
              tenant: "",
            },
          ],
          capabilities: {},
          defaultInputModes: ["text/plain"],
          defaultOutputModes: ["text/plain"],
          skills: [],
        });
      }),
    );

    try {
      const agent = new A2AMiddlewareAgent({
        agentUrls: ["https://recover.example"],
        orchestrationAgent: new StubOrchestrationAgent([
          {
            type: EventType.RUN_STARTED,
            threadId: "t1",
            runId: "r1",
          } as BaseEvent,
          {
            type: EventType.RUN_FINISHED,
            threadId: "t1",
            runId: "r1",
          } as BaseEvent,
        ]),
      });

      const first = await collect(agent);
      expect(first.completed).toBe(false);
      expect(first.events).toContainEqual(
        expect.objectContaining({
          type: EventType.RUN_ERROR,
          message: expect.stringMatching(/503/),
        }),
      );

      const second = await collect(agent.clone());
      expect(second.completed).toBe(true);
      expect(attempts).toBe(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("propagates AbortSignal to delegated sendMessage calls on unsubscribe and abortRun()", async () => {
    const signals: AbortSignal[] = [];
    const args = JSON.stringify({
      agentName: "Slow Dept",
      task: "Wait forever",
    });
    const makeOrchestrator = () =>
      new StubOrchestrationAgent([
        { type: EventType.RUN_STARTED, threadId: "t1", runId: "r1" } as BaseEvent,
        {
          type: EventType.TOOL_CALL_START,
          toolCallId: TOOL_CALL_ID,
          toolCallName: TOOL_NAME,
        } as BaseEvent,
        {
          type: EventType.TOOL_CALL_ARGS,
          toolCallId: TOOL_CALL_ID,
          delta: args,
        } as BaseEvent,
        {
          type: EventType.TOOL_CALL_END,
          toolCallId: TOOL_CALL_ID,
        } as BaseEvent,
        {
          type: EventType.RUN_FINISHED,
          threadId: "t1",
          runId: "r1",
        } as BaseEvent,
      ]);

    vi.stubGlobal(
      "fetch",
      vi.fn((_url, init) => {
        if (init?.method === "POST") {
          const signal = init.signal as AbortSignal | undefined;
          if (signal) {
            signals.push(signal);
          }
          return new Promise<Response>((_resolve, reject) => {
            signal?.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted", "AbortError")),
              { once: true },
            );
          });
        }
        return Response.json({
          name: "Slow Dept",
          description: "Hangs until aborted",
          version: "1.0.0",
          supportedInterfaces: [
            {
              url: "https://slow.example/rpc",
              protocolBinding: "JSONRPC",
              protocolVersion: "1.0",
              tenant: "",
            },
          ],
          capabilities: {},
          defaultInputModes: ["text/plain"],
          defaultOutputModes: ["text/plain"],
          skills: [],
        });
      }),
    );

    try {
      const agent = new A2AMiddlewareAgent({
        agentUrls: ["https://slow.example"],
        orchestrationAgent: makeOrchestrator(),
      });

      const sub1 = agent.run(makeInput()).subscribe({ error: () => {} });
      await new Promise((r) => setTimeout(r, 20));
      expect(signals[0]?.aborted).toBe(false);
      sub1.unsubscribe();
      expect(signals[0]?.aborted).toBe(true);

      const agent2 = agent.clone();
      const sub2 = agent2.run(makeInput()).subscribe({ error: () => {} });
      await new Promise((r) => setTimeout(r, 20));
      expect(signals[1]?.aborted).toBe(false);
      agent2.abortRun();
      expect(signals[1]?.aborted).toBe(true);
      sub2.unsubscribe();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("closes runAgent() cleanly when abortRun() fires during pending discovery without interrupting sibling clones", async () => {
    let resolveCard!: () => void;
    const cardGate = new Promise<void>((resolve) => {
      resolveCard = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        await cardGate;
        return Response.json({
          name: "Delayed Dept",
          description: "Slow discovery",
          version: "1.0.0",
          supportedInterfaces: [
            {
              url: "https://delayed-mw.example/rpc",
              protocolBinding: "JSONRPC",
              protocolVersion: "1.0",
              tenant: "",
            },
          ],
          capabilities: {},
          defaultInputModes: ["text/plain"],
          defaultOutputModes: ["text/plain"],
          skills: [],
        });
      }),
    );

    try {
      const base = new A2AMiddlewareAgent({
        agentUrls: ["https://delayed-mw.example"],
        orchestrationAgent: new StubOrchestrationAgent([
          {
            type: EventType.RUN_STARTED,
            threadId: "t1",
            runId: "r1",
          } as BaseEvent,
          {
            type: EventType.RUN_FINISHED,
            threadId: "t1",
            runId: "r1",
          } as BaseEvent,
        ]),
      });
      const aborted = base.clone();
      const sibling = base.clone();

      const abortedEvents: BaseEvent[] = [];
      const abortedRun = aborted.runAgent(undefined, {
        onEvent: ({ event }) => void abortedEvents.push(event),
      });
      const siblingRun = sibling.runAgent();

      await new Promise((r) => setTimeout(r, 10));
      aborted.abortRun();
      await abortedRun;
      expect(aborted.isRunning).toBe(false);
      expect(abortedEvents).toContainEqual(
        expect.objectContaining({
          type: EventType.RUN_ERROR,
          code: "abort",
        }),
      );

      resolveCard();
      await siblingRun;
      expect(sibling.isRunning).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("closes runAgent() cleanly when abortRun() fires during discovery that later rejects", async () => {
    let rejectCard!: (reason?: unknown) => void;
    const cardGate = new Promise<Response>((_resolve, reject) => {
      rejectCard = reject;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => cardGate),
    );

    try {
      const agent = new A2AMiddlewareAgent({
        agentUrls: ["https://failing-discovery.example"],
        orchestrationAgent: new StubOrchestrationAgent([]),
      });

      const events: BaseEvent[] = [];
      const runPromise = agent.runAgent(undefined, {
        onEvent: ({ event }) => void events.push(event),
      });

      await new Promise((r) => setTimeout(r, 10));
      agent.abortRun();
      await runPromise;
      expect(agent.isRunning).toBe(false);
      expect(events).toContainEqual(
        expect.objectContaining({
          type: EventType.RUN_ERROR,
          code: "abort",
        }),
      );

      rejectCard(new Error("discovery failed after abort"));
      await new Promise((r) => setTimeout(r, 10));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps a reusable HttpAgent orchestrator working on later runs and clones after abortRun()", async () => {
    let callIndex = 0;
    const observedSignals: AbortSignal[] = [];
    const sse = (events: object[]) =>
      new Response(
        events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      );

    const httpOrchestrator = new HttpAgent({
      url: "https://orchestrator.example/run",
      fetch: vi.fn((_url, init) => {
        callIndex += 1;
        const signal = init?.signal as AbortSignal | undefined;
        if (signal) {
          observedSignals.push(signal);
        }
        if (callIndex === 1) {
          return new Promise<Response>((_resolve, reject) => {
            signal?.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted", "AbortError")),
              { once: true },
            );
          });
        }
        return Promise.resolve(
          sse([
            { type: EventType.RUN_STARTED, threadId: "t1", runId: `r-${callIndex}` },
            { type: EventType.RUN_FINISHED, threadId: "t1", runId: `r-${callIndex}` },
          ]),
        );
      }),
    });

    const middleware = new A2AMiddlewareAgent({
      agentUrls: [],
      orchestrationAgent: httpOrchestrator,
    });

    const firstEvents: BaseEvent[] = [];
    const firstRun = middleware.runAgent(undefined, {
      onEvent: ({ event }) => void firstEvents.push(event),
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(observedSignals[0]?.aborted).toBe(false);
    middleware.abortRun();
    await firstRun;
    expect(observedSignals[0]?.aborted).toBe(true);
    expect(firstEvents).toContainEqual(
      expect.objectContaining({ type: EventType.RUN_ERROR, code: "abort" }),
    );
    expect(httpOrchestrator.abortController.signal.aborted).toBe(false);

    // Subsequent run on the same instance succeeds with a fresh signal.
    await middleware.runAgent();
    expect(observedSignals[1]?.aborted).toBe(false);

    // Subsequent run on a clone of the cancelled instance also succeeds.
    const cloned = middleware.clone();
    await cloned.runAgent();
    expect(observedSignals[2]?.aborted).toBe(false);
  });

  it("does not block legacy 404 card fallback when fetch retains an unread response clone", async () => {
    const unreadClones: Response[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url) => {
        const href = String(url);
        if (href.endsWith("/.well-known/agent-card.json")) {
          const notFound = new Response("Not Found", { status: 404 });
          unreadClones.push(notFound.clone());
          return notFound;
        }
        return Response.json({
          name: "Cloned Legacy Dept",
          description: "Legacy path with unread clone",
          url: "https://cloned-legacy.example/rpc",
          version: "0.3.0",
          capabilities: {},
          defaultInputModes: ["text/plain"],
          defaultOutputModes: ["text/plain"],
          skills: [],
        });
      }),
    );

    try {
      const agent = new A2AMiddlewareAgent({
        agentUrls: ["https://cloned-legacy.example"],
        orchestrationAgent: new StubOrchestrationAgent([]),
      });
      const cards = await agent.agentCards;
      expect(unreadClones).toHaveLength(1);
      expect(cards[0].name).toBe("Cloned Legacy Dept");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("preserves replacement runs started synchronously inside an abort complete callback", async () => {
    const agent = new A2AMiddlewareAgent({
      agentUrls: [],
      orchestrationAgent: new StubOrchestrationAgent([]),
    });
    // Replace orchestrationAgent with a stream that stays open until cancelled.
    agent.orchestrationAgent = {
      clone: () => agent.orchestrationAgent,
      addMessage: () => {},
      run: () => new Observable<BaseEvent>(() => {}),
    } as unknown as AbstractAgent;

    let replacementCompleted = false;
    const replacementEvents: BaseEvent[] = [];

    agent.run(makeInput()).subscribe({
      complete: () => {
        agent.run(makeInput()).subscribe({
          next: (event) => replacementEvents.push(event),
          complete: () => {
            replacementCompleted = true;
          },
        });
      },
    });

    await new Promise((r) => setTimeout(r, 15));
    agent.abortRun();
    await new Promise((r) => setTimeout(r, 15));
    expect(replacementCompleted).toBe(false);

    agent.abortRun();
    expect(replacementCompleted).toBe(true);
    expect(replacementEvents).toContainEqual(
      expect.objectContaining({ type: EventType.RUN_ERROR, code: "abort" }),
    );
  });

  it("aborts sibling parallel delegated requests when one delegation fails", async () => {
    const siblingSignals: AbortSignal[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url, init) => {
        const href = String(url);
        if (!init?.method || init.method === "GET") {
          return Promise.resolve(
            Response.json({
              name: "Parallel Dept",
              description: "Handles parallel delegations",
              version: "1.0.0",
              supportedInterfaces: [
                {
                  url: "https://parallel.example/rpc",
                  protocolBinding: "JSONRPC",
                  protocolVersion: "1.0",
                  tenant: "",
                },
              ],
              capabilities: {},
              defaultInputModes: ["text/plain"],
              defaultOutputModes: ["text/plain"],
              skills: [],
            }),
          );
        }
        const body = JSON.parse(String(init.body));
        const text = body.params?.message?.parts?.[0]?.text ?? "";
        if (text === "fail-fast") {
          return Promise.resolve(
            new Response("Internal Error", { status: 500 }),
          );
        }
        const signal = init.signal as AbortSignal;
        siblingSignals.push(signal);
        return new Promise<Response>((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      }),
    );

    try {
      const orchestrationAgent = new StubOrchestrationAgent([
        { type: EventType.RUN_STARTED, threadId: "t1", runId: "r1" } as BaseEvent,
        {
          type: EventType.TOOL_CALL_START,
          toolCallId: "call-fail",
          toolCallName: TOOL_NAME,
        } as BaseEvent,
        {
          type: EventType.TOOL_CALL_ARGS,
          toolCallId: "call-fail",
          delta: JSON.stringify({ agentName: "Parallel Dept", task: "fail-fast" }),
        } as BaseEvent,
        {
          type: EventType.TOOL_CALL_END,
          toolCallId: "call-fail",
        } as BaseEvent,
        {
          type: EventType.TOOL_CALL_START,
          toolCallId: "call-slow",
          toolCallName: TOOL_NAME,
        } as BaseEvent,
        {
          type: EventType.TOOL_CALL_ARGS,
          toolCallId: "call-slow",
          delta: JSON.stringify({ agentName: "Parallel Dept", task: "slow-sibling" }),
        } as BaseEvent,
        {
          type: EventType.TOOL_CALL_END,
          toolCallId: "call-slow",
        } as BaseEvent,
        { type: EventType.RUN_FINISHED, threadId: "t1", runId: "r1" } as BaseEvent,
      ]);

      const agent = new A2AMiddlewareAgent({
        agentUrls: ["https://parallel.example"],
        orchestrationAgent,
      });

      const result = await collect(agent);
      expect(result.completed).toBe(false);
      expect(result.events).toContainEqual(
        expect.objectContaining({ type: EventType.RUN_ERROR }),
      );
      expect(siblingSignals).toHaveLength(1);
      expect(siblingSignals[0].aborted).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("forwards cancellation when a caller invokes abortRun() directly on the HttpAgent orchestrator", async () => {
    const observedSignals: AbortSignal[] = [];
    const httpOrchestrator = new HttpAgent({
      url: "https://orchestrator-direct-abort.example/run",
      fetch: vi.fn((_url, init) => {
        const signal = init?.signal as AbortSignal | undefined;
        if (signal) {
          observedSignals.push(signal);
        }
        return new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      }),
    });

    const middleware = new A2AMiddlewareAgent({
      agentUrls: [],
      orchestrationAgent: httpOrchestrator,
    });

    const runPromise = middleware.runAgent();
    await new Promise((r) => setTimeout(r, 15));
    expect(observedSignals).toHaveLength(1);
    expect(observedSignals[0].aborted).toBe(false);

    httpOrchestrator.abortRun();
    await expect(runPromise).resolves.toBeDefined();
    expect(observedSignals[0].aborted).toBe(true);
  });

  it("does not overwrite caller-supplied agentCards/agentClients after discovery fails or rejects late", async () => {
    let fetchCalls = 0;
    let rejectPendingDiscovery!: (reason?: unknown) => void;
    const pendingFetch = new Promise<Response>((_resolve, reject) => {
      rejectPendingDiscovery = reject;
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        fetchCalls += 1;
        if (fetchCalls === 1) {
          return Promise.reject(new Error("initial discovery down"));
        }
        return pendingFetch;
      }),
    );

    const injectedCard = {
      name: "Injected Dept",
      description: "Provided directly by caller",
      version: "1.0.0",
      provider: undefined,
      supportedInterfaces: [],
      capabilities: { extensions: [] },
      defaultInputModes: ["text/plain"],
      defaultOutputModes: ["text/plain"],
      skills: [],
      securitySchemes: {},
      securityRequirements: [],
      signatures: [],
    };

    try {
      // Case 1: discovery already failed, then caller replaces promises.
      const agentAfterFail = new A2AMiddlewareAgent({
        agentUrls: ["https://override-after-fail.example"],
        orchestrationAgent: new StubOrchestrationAgent([
          { type: EventType.RUN_STARTED, threadId: "t1", runId: "r1" } as BaseEvent,
          { type: EventType.RUN_FINISHED, threadId: "t1", runId: "r1" } as BaseEvent,
        ]),
      });
      await expect(agentAfterFail.agentCards).rejects.toThrow();

      const customCards = Promise.resolve([injectedCard]);
      const customClients = Promise.resolve([]);
      agentAfterFail.agentCards = customCards;
      agentAfterFail.agentClients = customClients;

      const res1 = await collect(agentAfterFail);
      expect(res1.completed).toBe(true);
      expect(agentAfterFail.agentCards).toBe(customCards);
      expect(agentAfterFail.agentClients).toBe(customClients);
      expect(fetchCalls).toBe(1);

      // Case 2: discovery is still pending, caller replaces promises, then stale discovery rejects late.
      const agentLateReject = new A2AMiddlewareAgent({
        agentUrls: ["https://override-late-reject.example"],
        orchestrationAgent: new StubOrchestrationAgent([
          { type: EventType.RUN_STARTED, threadId: "t1", runId: "r2" } as BaseEvent,
          { type: EventType.RUN_FINISHED, threadId: "t1", runId: "r2" } as BaseEvent,
        ]),
      });
      const customCards2 = Promise.resolve([injectedCard]);
      const customClients2 = Promise.resolve([]);
      agentLateReject.agentCards = customCards2;
      agentLateReject.agentClients = customClients2;

      rejectPendingDiscovery(new Error("late stale failure"));
      await new Promise((r) => setTimeout(r, 15));

      const res2 = await collect(agentLateReject);
      expect(res2.completed).toBe(true);
      expect(agentLateReject.agentCards).toBe(customCards2);
      expect(agentLateReject.agentClients).toBe(customClients2);
      expect(fetchCalls).toBe(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
