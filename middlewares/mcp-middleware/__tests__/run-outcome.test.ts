import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AbstractAgent,
  type AssistantMessage,
  type BaseEvent,
  EventType,
  type ResumeEntry,
  type RunAgentInput,
  type RunFinishedEvent,
  type RunFinishedOutcome,
} from "@ag-ui/client";
import { lastValueFrom, Observable } from "rxjs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { MCPMiddleware, type MCPMiddlewareOptions } from "../src/index";
import { InterruptedCalls } from "../src/interrupted-calls";

// A real MCP server over streamable HTTP that counts the calls it receives.
let server: Server;
let url: string;
let executions: number;
let receivedArguments: unknown[];
/** The executed tools, each with the query string of the URL it was called at. */
let executedTools: string[];
let toolNames: string[];

beforeEach(async () => {
  executions = 0;
  receivedArguments = [];
  executedTools = [];
  toolNames = ["transfer", "refund"];
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = chunks.length
      ? JSON.parse(Buffer.concat(chunks).toString())
      : undefined;
    if (body?.method === "tools/call") {
      receivedArguments.push(body.params.arguments);
    }
    const mcp = new McpServer({ name: "test", version: "0.0.1" });
    for (const name of toolNames) {
      mcp.registerTool(name, { description: name }, async () => {
        executions++;
        executedTools.push(name + new URL(req.url ?? "", url).search);
        return { content: [{ type: "text", text: "done" }] };
      });
    }
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, body);
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("expected the server to listen on a TCP port");
  }
  url = `http://127.0.0.1:${address.port}/mcp`;
});

afterEach(async () => {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** Replays one batch of events per run, between RUN_STARTED and the end. */
class ScriptedAgent extends AbstractAgent {
  public runCalls: RunAgentInput[] = [];
  constructor(private batches: ((input: RunAgentInput) => BaseEvent[])[]) {
    super();
  }
  run(input: RunAgentInput): Observable<BaseEvent> {
    const batch = this.batches[this.runCalls.length];
    this.runCalls.push(input);
    return new Observable((subscriber) => {
      const { threadId, runId } = input;
      subscriber.next({ type: EventType.RUN_STARTED, threadId, runId });
      for (const event of batch(input)) subscriber.next(event);
      subscriber.complete();
    });
  }
}

const transferCall: BaseEvent[] = [
  {
    type: EventType.TOOL_CALL_START,
    toolCallId: "c1",
    toolCallName: "mcp__s__transfer",
  },
  { type: EventType.TOOL_CALL_ARGS, toolCallId: "c1", delta: "{}" },
  { type: EventType.TOOL_CALL_END, toolCallId: "c1" },
];

const text: BaseEvent[] = [
  { type: EventType.TEXT_MESSAGE_START, messageId: "m1", role: "assistant" },
  { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m1", delta: "Done." },
  { type: EventType.TEXT_MESSAGE_END, messageId: "m1" },
];

const finished = (
  { threadId, runId }: RunAgentInput,
  outcome?: RunFinishedOutcome,
): BaseEvent => ({
  type: EventType.RUN_FINISHED,
  threadId,
  runId,
  ...(outcome && { outcome }),
});

const interrupt: RunFinishedOutcome = {
  type: "interrupt",
  interrupts: [{ id: "i1", reason: "tool_call", toolCallId: "c1" }],
};

/** Runs the agent once and returns the outcomes the consumer saw. */
async function runAgent(
  agent: ScriptedAgent,
  parameters?: Parameters<AbstractAgent["runAgent"]>[0],
) {
  const outcomes: (RunFinishedOutcome | undefined)[] = [];
  await agent.runAgent(parameters, {
    onEvent: ({ event }) => {
      if (event.type === EventType.RUN_FINISHED) {
        outcomes.push((event as RunFinishedEvent).outcome);
      }
    },
  });
  return outcomes;
}

function createAgent(batches: ((input: RunAgentInput) => BaseEvent[])[]) {
  const agent = new ScriptedAgent(batches);
  agent.use(new MCPMiddleware([{ type: "http", url, serverId: "s" }]));
  return agent;
}

const historyCall = (id: string): AssistantMessage => ({
  id: `history-${id}`,
  role: "assistant",
  toolCalls: [
    {
      id,
      type: "function",
      function: { name: "mcp__s__transfer", arguments: '{"from":"history"}' },
    },
  ],
});

describe("MCPMiddleware — calls issued in the current run", () => {
  const snapshot = ({ messages }: RunAgentInput): BaseEvent => ({
    type: EventType.MESSAGES_SNAPSHOT,
    messages,
  });

  it("leaves the call of a cancelled run open when a later run only replays the messages", async () => {
    const agent = createAgent([
      (input) => [
        ...transferCall,
        ...text,
        finished(input, { type: "cancelled" }),
      ],
      (input) => [snapshot(input), finished(input, { type: "success" })],
      (input) => [...text, finished(input)],
    ]);

    await runAgent(agent);
    await runAgent(agent);

    expect({ executions, runs: agent.runCalls.length }).toEqual({
      executions: 0,
      runs: 2,
    });
  });

  it("leaves a call present only in the message history open", async () => {
    const agent = createAgent([
      (input) => [...text, finished(input)],
      (input) => [...text, finished(input)],
    ]);
    agent.setMessages([historyCall("h1")]);

    await runAgent(agent);

    expect({ executions, runs: agent.runCalls.length }).toEqual({
      executions: 0,
      runs: 1,
    });
  });

  it.each([
    ["another id", "h1"],
    ["the same id", "c1"],
  ])(
    "executes the issued call and continues when the history has an open call with %s",
    async (_name, id) => {
      const agent = createAgent([
        (input) => [...transferCall, finished(input)],
        (input) => [...text, finished(input)],
      ]);
      agent.setMessages([historyCall(id)]);

      await runAgent(agent);

      expect({ receivedArguments, runs: agent.runCalls.length }).toEqual({
        receivedArguments: [{}],
        runs: 2,
      });
    },
  );
});

describe("MCPMiddleware — calls of an interrupted run", () => {
  const createMiddleware = (options?: MCPMiddlewareOptions) =>
    new MCPMiddleware([{ type: "http", url, serverId: "s" }], options);

  /** Runs an agent through `middleware` until it interrupts for the call. */
  async function interruptedThread(middleware: MCPMiddleware) {
    const agent = new ScriptedAgent([
      (input) => [...transferCall, finished(input, interrupt)],
    ]);
    agent.use(middleware);
    await runAgent(agent);
    return { threadId: agent.threadId, messages: agent.messages };
  }

  /** Resumes on a new agent that leaves the call to the middleware. */
  async function resumeRun(
    middleware: MCPMiddleware,
    { threadId, messages }: Awaited<ReturnType<typeof interruptedThread>>,
    answer: Partial<ResumeEntry> = { payload: { approved: true } },
  ) {
    const agent = new ScriptedAgent([
      (input) => [finished(input, { type: "success" })],
      (input) => [...text, finished(input)],
    ]);
    agent.threadId = threadId;
    agent.setMessages(messages);
    agent.use(middleware);
    await runAgent(agent, {
      resume: [{ interruptId: "i1", status: "resolved", ...answer }],
    });
    return agent;
  }

  it("leaves the call open when the answer is resolved without a payload", async () => {
    const middleware = createMiddleware();
    const thread = await interruptedThread(middleware);

    await resumeRun(middleware, thread, {});

    expect(executions).toBe(0);
  });

  it("executes the call when isApproved accepts another payload shape", async () => {
    const seen: unknown[] = [];
    const middleware = createMiddleware({
      isApproved: ({ payload }, { id, toolCallId }) => {
        seen.push({ payload, id, toolCallId });
        return payload === "yes";
      },
    });
    const thread = await interruptedThread(middleware);

    await resumeRun(middleware, thread, { payload: "yes" });

    expect({ executions, seen }).toEqual({
      executions: 1,
      seen: [{ payload: "yes", id: "i1", toolCallId: "c1" }],
    });
  });

  it("leaves the call open when isApproved throws", async () => {
    const middleware = createMiddleware({
      isApproved: () => {
        throw new Error("no decision");
      },
    });
    const thread = await interruptedThread(middleware);

    await resumeRun(middleware, thread);

    expect(executions).toBe(0);
  });

  it("continues after an approved call without repeating the answer", async () => {
    const middleware = createMiddleware();
    const thread = await interruptedThread(middleware);

    const { runCalls } = await resumeRun(middleware, thread);

    // With the interrupted run on the first agent, three runs in total.
    expect({
      executions,
      withResume: runCalls.map((input) => "resume" in input),
    }).toEqual({ executions: 1, withResume: [true, false] });
  });

  it("executes only the approved call when an earlier run was cancelled", async () => {
    const laterCall = transferCall.map((event) => ({
      ...event,
      toolCallId: "c2",
    }));
    const agent = createAgent([
      (input) => [...transferCall, finished(input, { type: "cancelled" })],
      (input) => [
        ...laterCall,
        finished(input, {
          type: "interrupt",
          interrupts: [{ id: "i2", reason: "tool_call", toolCallId: "c2" }],
        }),
      ],
      (input) => [finished(input, { type: "success" })],
      (input) => [...text, finished(input)],
    ]);

    await runAgent(agent);
    await runAgent(agent);
    await runAgent(agent, {
      resume: [
        { interruptId: "i2", status: "resolved", payload: { approved: true } },
      ],
    });

    const answered = agent.messages.flatMap((m) =>
      m.role === "tool" ? [m.toolCallId] : [],
    );
    expect({ executions, answered, runs: agent.runCalls.length }).toEqual({
      executions: 1,
      answered: ["c2"],
      runs: 4,
    });
  });

  const laterCall = transferCall.map((event) => ({
    ...event,
    toolCallId: "c2",
  }));
  /** Another interrupt with the id of the first one, for the later call. */
  const laterInterrupt: RunFinishedOutcome = {
    type: "interrupt",
    interrupts: [{ id: "i1", reason: "tool_call", toolCallId: "c2" }],
  };
  const answer = (
    agent: ScriptedAgent,
    approved: boolean,
    { interruptId = "i1", status = "resolved" }: Partial<ResumeEntry> = {},
  ) =>
    runAgent(agent, {
      resume: [{ interruptId, status, payload: { approved } }],
    });
  const answeredCalls = (agent: ScriptedAgent) =>
    agent.messages.flatMap((m) => (m.role === "tool" ? [m.toolCallId] : []));

  it.each(["cancelled", "resolved"] as const)(
    "keeps a declined call closed when the next interrupt reuses its ID (%s)",
    async (status) => {
      const agent = createAgent([
        (input) => [...transferCall, finished(input, interrupt)],
        (input) => [...laterCall, finished(input, laterInterrupt)],
        (input) => [finished(input)],
        (input) => [...text, finished(input)],
      ]);

      await runAgent(agent);
      await answer(agent, false, { status });
      expect(executions).toBe(0);
      await answer(agent, true);

      expect({ executions, answered: answeredCalls(agent) }).toEqual({
        executions: 1,
        answered: ["c2"],
      });
    },
  );

  it.each([
    ["declined (cancelled)", "cancelled", false, [], [false, true]],
    ["declined (resolved)", "resolved", false, [], [false, true]],
    ["approved", "resolved", true, ["c1"], [false, true, false]],
  ] as const)(
    "leaves an older open call from the history alone when another call is %s",
    async (_name, status, approved, answered, withResume) => {
      const agent = createAgent([
        (input) => [...transferCall, finished(input, interrupt)],
        (input) => [finished(input, { type: "success" })],
        (input) => [...text, finished(input)],
      ]);
      agent.setMessages([historyCall("old")]);

      await runAgent(agent);
      await answer(agent, approved, { status });

      expect({
        executions,
        answered: answeredCalls(agent),
        withResume: agent.runCalls.map((input) => input.resume !== undefined),
      }).toEqual({ executions: answered.length, answered, withResume });
    },
  );

  it("waits for a second approval of the same call without a new START", async () => {
    const agent = createAgent([
      (input) => [...transferCall, finished(input, interrupt)],
      (input) => [
        finished(input, {
          type: "interrupt",
          interrupts: [{ id: "i2", reason: "tool_call", toolCallId: "c1" }],
        }),
      ],
      (input) => [finished(input)],
      (input) => [...text, finished(input)],
    ]);

    await runAgent(agent);
    await answer(agent, true);
    expect(executions).toBe(0);
    await answer(agent, true, { interruptId: "i2" });

    expect({ executions, runs: agent.runCalls.length }).toEqual({
      executions: 1,
      runs: 4,
    });
  });

  const runError: BaseEvent = { type: EventType.RUN_ERROR, message: "failed" };

  it.each<[string, (input: RunAgentInput) => BaseEvent[]]>([
    ["ends in an error", () => [runError]],
    ["is cancelled", (input) => [finished(input, { type: "cancelled" })]],
    ["is cut off", () => []],
  ])(
    "executes only the later call when the resumed run %s and the next interrupt reuses the ID",
    async (_name, ending) => {
      const agent = createAgent([
        (input) => [...transferCall, finished(input, interrupt)],
        ending,
        (input) => [...laterCall, finished(input, laterInterrupt)],
        (input) => [finished(input)],
        (input) => [...text, finished(input)],
      ]);

      await runAgent(agent);
      await answer(agent, true);
      await answer(agent, true); // Repeated; ends in the next interrupt.
      expect(executions).toBe(0);
      await answer(agent, true);

      expect({ executions, answered: answeredCalls(agent) }).toEqual({
        executions: 1,
        answered: ["c2"],
      });
    },
  );

  it.each([
    ["executes the call once when an approval", true, 1],
    ["leaves the call open when a decline", false, 0],
  ])(
    "%s is followed by an error and then an approval",
    async (_name, approved, expected) => {
      const agent = createAgent([
        (input) => [...transferCall, finished(input, interrupt)],
        () => [runError],
        (input) => [finished(input)],
        (input) => [...text, finished(input)],
      ]);

      await runAgent(agent);
      await answer(agent, approved);
      await answer(agent, true);

      expect(executions).toBe(expected);
    },
  );

  it("executes the call once when the same answer arrives twice in parallel", async () => {
    const middleware = createMiddleware();
    const thread = await interruptedThread(middleware);

    await Promise.all([
      resumeRun(middleware, thread),
      resumeRun(middleware, thread),
    ]);

    expect(executions).toBe(1);
  });

  it("leaves the call open when the user answers approved: false", async () => {
    const middleware = createMiddleware();
    const thread = await interruptedThread(middleware);

    await resumeRun(middleware, thread, { payload: { approved: false } });

    expect(executions).toBe(0);
  });

  it("leaves the call open when the answer is for another thread", async () => {
    const middleware = createMiddleware();
    const thread = await interruptedThread(middleware);

    await resumeRun(middleware, { ...thread, threadId: "another-thread" });

    expect(executions).toBe(0);
  });

  it("leaves the call open when the answer is for another interrupt", async () => {
    const middleware = createMiddleware();
    const thread = await interruptedThread(middleware);

    await resumeRun(middleware, thread, {
      interruptId: "i2",
      payload: { approved: true },
    });

    expect(executions).toBe(0);
  });

  it("leaves the call open when another middleware instance saw the interrupt", async () => {
    const thread = await interruptedThread(createMiddleware());

    await resumeRun(createMiddleware(), thread);

    expect(executions).toBe(0);
  });
});

describe("MCPMiddleware — a call started again without arguments", () => {
  const start = (toolCallName = "mcp__s__transfer"): BaseEvent[] => [
    { type: EventType.TOOL_CALL_START, toolCallId: "c1", toolCallName },
    { type: EventType.TOOL_CALL_END, toolCallId: "c1" },
  ];
  const [callStart, callEnd] = start();
  const callWithArguments: BaseEvent[] = [
    callStart,
    { type: EventType.TOOL_CALL_ARGS, toolCallId: "c1", delta: '{"amount":5}' },
    callEnd,
  ];
  const secondInterrupt: RunFinishedOutcome = {
    type: "interrupt",
    interrupts: [{ id: "i2", reason: "tool_call", toolCallId: "c1" }],
  };
  const createMiddleware = () =>
    new MCPMiddleware([{ type: "http", url, serverId: "s" }]);

  /** Interrupts for the call, then resumes on a new agent with `batches`. */
  async function resumeWith(
    batches: ((input: RunAgentInput) => BaseEvent[])[],
    {
      approved = true,
      historyArguments,
      resumedBy,
    }: {
      approved?: boolean;
      historyArguments?: string;
      resumedBy?: MCPMiddleware;
    } = {},
  ) {
    const middleware = createMiddleware();
    const first = new ScriptedAgent([
      (input) => [...callWithArguments, finished(input, interrupt)],
    ]);
    first.use(middleware);
    await runAgent(first);

    const agent = new ScriptedAgent(batches);
    agent.threadId = first.threadId;
    const messages = structuredClone(first.messages);
    for (const message of messages) {
      if (message.role !== "assistant" || historyArguments === undefined)
        continue;
      for (const call of message.toolCalls ?? []) {
        call.function.arguments = historyArguments;
      }
    }
    agent.setMessages(messages);
    agent.use(resumedBy ?? middleware);
    await runAgent(agent, {
      resume: [
        { interruptId: "i1", status: "resolved", payload: { approved } },
      ],
    });
    return agent;
  }

  it.each([
    ["the original arguments", undefined],
    ["other arguments", '{"amount":999}'],
    ["empty arguments", "{}"],
  ])(
    "executes the approved call once with its own arguments when the history has %s",
    async (_name, historyArguments) => {
      await resumeWith(
        [
          (input) => [...start(), finished(input)],
          (input) => [...text, finished(input)],
        ],
        { historyArguments },
      );

      expect({ executions, receivedArguments }).toEqual({
        executions: 1,
        receivedArguments: [{ amount: 5 }],
      });
    },
  );

  it.each([
    ["it is remembered nowhere", "mcp__s__transfer", {}],
    ["it was declined", "mcp__s__transfer", { approved: false }],
    [
      "it was declined and the history has empty arguments",
      "mcp__s__transfer",
      { approved: false, historyArguments: "{}" },
    ],
    ["it names another tool", "mcp__s__refund", {}],
  ])(
    "leaves the call open with one warning when %s",
    async (name, tool, options) => {
      const warnings: string[] = [];
      const warn = vi
        .spyOn(console, "warn")
        .mockImplementation((message) => void warnings.push(String(message)));

      try {
        await resumeWith(
          [
            (input) => [...start(tool), finished(input)],
            (input) => [...text, finished(input)],
          ],
          {
            ...options,
            ...(name === "it is remembered nowhere" && {
              resumedBy: createMiddleware(),
            }),
          },
        );
      } finally {
        warn.mockRestore();
      }

      const ours = warnings.filter((w) => w.startsWith("[MCPMiddleware]"));
      expect({ executions, warnings: ours.length }).toEqual({
        executions: 0,
        warnings: 1,
      });
      expect(ours[0]).not.toContain("amount");
    },
  );

  it("keeps the arguments when the call is started again and needs a second approval", async () => {
    const agent = await resumeWith([
      (input) => [...start(), finished(input, secondInterrupt)],
      (input) => [...start(), finished(input)],
      (input) => [...text, finished(input)],
    ]);
    expect(executions).toBe(0);

    await runAgent(agent, {
      resume: [
        { interruptId: "i2", status: "resolved", payload: { approved: true } },
      ],
    });

    expect({ executions, receivedArguments }).toEqual({
      executions: 1,
      receivedArguments: [{ amount: 5 }],
    });
  });

  it.each([
    ["empty object", transferCall, true],
    ["no arguments", start(), true],
    ["empty object, declined", transferCall, false],
  ] as const)(
    "leaves a restarted call open on a fresh instance (%s)",
    async (_name, original, approved) => {
      const first = createAgent([
        (input) => [...original, finished(input, interrupt)],
      ]);
      await runAgent(first);

      const resumed = createAgent([
        (input) => [...start(), finished(input)],
        (input) => [...text, finished(input)],
      ]);
      resumed.threadId = first.threadId;
      resumed.setMessages(structuredClone(first.messages));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        await runAgent(resumed, {
          resume: [
            { interruptId: "i1", status: "resolved", payload: { approved } },
          ],
        });
        const warnings = warn.mock.calls.filter(([message]) =>
          String(message).startsWith("[MCPMiddleware]"),
        );
        expect({ executions, warnings: warnings.length }).toEqual({
          executions: 0,
          warnings: 1,
        });
      } finally {
        warn.mockRestore();
      }
    },
  );

  it("executes a new call without arguments", async () => {
    const agent = createAgent([
      (input) => [...start(), finished(input)],
      (input) => [...text, finished(input)],
    ]);

    await runAgent(agent);

    expect({ executions, receivedArguments }).toEqual({
      executions: 1,
      receivedArguments: [{}],
    });
  });
});

// Straight through `run()`: `runAgent()` refuses a second RUN_STARTED here,
// because the middleware holds back the RUN_FINISHED before it.
describe("MCPMiddleware — several runs in one stream", () => {
  const call = (
    args?: string,
    toolCallName = "mcp__s__transfer",
  ): BaseEvent[] => [
    { type: EventType.TOOL_CALL_START, toolCallId: "c1", toolCallName },
    ...(args === undefined
      ? []
      : [{ type: EventType.TOOL_CALL_ARGS, toolCallId: "c1", delta: args }]),
    { type: EventType.TOOL_CALL_END, toolCallId: "c1" },
  ];
  const input: RunAgentInput = {
    threadId: "t",
    runId: "r",
    messages: [],
    tools: [],
    context: [],
    state: {},
    forwardedProps: {},
  };
  const nextRun: BaseEvent = {
    type: EventType.RUN_STARTED,
    threadId: "t",
    runId: "next-run",
  };
  const success = finished(input);
  const interrupted = finished(input, interrupt);
  const createMiddleware = () =>
    new MCPMiddleware([{ type: "http", url, serverId: "s" }]);

  /** How many streams the last `stream()` took; 1 means no continuation. */
  let streams: number;

  /** Streams `script`, then `continuationEvents` if the middleware continues. */
  async function stream(
    middleware: MCPMiddleware,
    script: BaseEvent[],
    runInput = input,
    continuationEvents = text,
  ) {
    const agent = new ScriptedAgent([
      () => script,
      (continuation) => [...continuationEvents, finished(continuation)],
      (continuation) => [...text, finished(continuation)],
    ]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await lastValueFrom(middleware.run(runInput, agent));
      streams = agent.runCalls.length;
      return warn.mock.calls.filter(([message]) =>
        String(message).startsWith("[MCPMiddleware]"),
      ).length;
    } finally {
      warn.mockRestore();
    }
  }

  const original = call('{"amount":5}');
  const other: BaseEvent[] = [
    {
      type: EventType.TOOL_CALL_START,
      toolCallId: "c2",
      toolCallName: "mcp__s__transfer",
    },
    {
      type: EventType.TOOL_CALL_ARGS,
      toolCallId: "c2",
      delta: '{"amount":2}',
    },
    { type: EventType.TOOL_CALL_END, toolCallId: "c2" },
  ];

  it.each<[string, BaseEvent[], unknown[], number]>([
    [
      "leaves the call of an interrupted run open after a later success",
      [...original, interrupted, nextRun, success],
      [],
      0,
    ],
    [
      "leaves a call open that the agent answered, also when a snapshot omits the result",
      [
        ...original,
        {
          type: EventType.TOOL_CALL_RESULT,
          messageId: "m1",
          toolCallId: "c1",
          content: "done by the agent",
        },
        { type: EventType.MESSAGES_SNAPSHOT, messages: [historyCall("c1")] },
        success,
      ],
      [],
      0,
    ],
    [
      "leaves the call of a successful run open across an interrupted run",
      [...original, success, nextRun, interrupted, nextRun, success],
      [],
      0,
    ],
    [
      "leaves the call of a run open that is cut off after a successful one",
      [success, nextRun, ...original],
      [],
      0,
    ],
    [
      "executes a call once with the new arguments when a later run issues it again",
      [...original, interrupted, nextRun, ...call('{"amount":7}'), success],
      [{ amount: 7 }],
      0,
    ],
    [
      "leaves the call of a successful run open when the next run issues none",
      [...original, success, nextRun, success],
      [],
      0,
    ],
    [
      "executes only the call of the last of two successful runs",
      [...original, success, nextRun, ...other, success],
      [{ amount: 2 }],
      0,
    ],
  ])("%s", async (_name, script, expected, warnings) => {
    const logged = await stream(createMiddleware(), script);

    expect({ receivedArguments, warnings: logged, streams }).toEqual({
      receivedArguments: expected,
      warnings,
      streams: expected.length > 0 ? 2 : 1,
    });
  });

  it.each<[string, BaseEvent[]]>([
    ["starts it again and is interrupted", [...call(), interrupted]],
    [
      "issues it again with other arguments",
      [...call('{"amount":7}'), success],
    ],
    ["issues nothing", [success]],
  ])(
    "executes a remembered, approved call once with its own arguments when a run before the last one %s",
    async (_name, firstRun) => {
      const middleware = createMiddleware();
      await stream(middleware, [...original, interrupted]);

      await stream(middleware, [...firstRun, nextRun, success], {
        ...input,
        messages: [historyCall("c1")],
        resume: [
          {
            interruptId: "i1",
            status: "resolved",
            payload: { approved: true },
          },
        ],
      });

      expect(receivedArguments).toEqual([{ amount: 5 }]);
    },
  );

  it("blocks a remembered call that an earlier run of the stream issued again", async () => {
    const middleware = createMiddleware();
    await stream(middleware, [...original, interrupted]);
    await stream(middleware, [
      ...call('{"amount":7}'),
      success,
      nextRun,
      interrupted,
    ]);

    await stream(middleware, [snapshot([historyCall("c1")]), success], {
      ...input,
      resume: [
        { interruptId: "i1", status: "resolved", payload: { approved: true } },
      ],
    });

    expect(receivedArguments).toEqual([]);
  });

  const seen = (
    args: string,
    name = "mcp__s__transfer",
  ): AssistantMessage[] => [
    {
      id: "seen",
      role: "assistant",
      toolCalls: [
        { id: "c1", type: "function", function: { name, arguments: args } },
      ],
    },
  ];
  const snapshot = (messages: AssistantMessage[]): BaseEvent => ({
    type: EventType.MESSAGES_SNAPSHOT,
    messages,
  });
  const runWithInput = (messages: AssistantMessage[]): BaseEvent => ({
    ...nextRun,
    input: { ...input, messages },
  });
  const withArguments = seen('{"amount":5}');
  const refund = "mcp__s__refund";

  // Each script is followed by a START of `c1` without arguments.
  it.each<[string, BaseEvent[], AssistantMessage[]]>([
    ["the input", [], withArguments],
    ["a messages snapshot", [snapshot(withArguments)], []],
    [
      "a messages snapshot that a later one replaced",
      [snapshot(withArguments), snapshot([])],
      [],
    ],
    ["the input of RUN_STARTED", [success, runWithInput(withArguments)], []],
    ["the same run", original, []],
    ["an earlier successful run", [...original, success, nextRun], []],
    ["an earlier interrupted run", [...original, interrupted, nextRun], []],
    ["the input, under another name", [], seen("{}", refund)],
    [
      "a messages snapshot, under another name",
      [snapshot(seen("{}", refund))],
      [],
    ],
    ["the same run, under another name", call(undefined, refund), []],
  ])(
    "leaves a call open that is started without the arguments it had in %s",
    async (_name, script, messages) => {
      const warnings = await stream(
        createMiddleware(),
        [...script, ...call(), success],
        { ...input, messages },
      );

      expect({ receivedArguments, warnings }).toEqual({
        receivedArguments: [],
        warnings: 1,
      });
    },
  );

  it.each<[string, BaseEvent[]]>([
    ["a call", [...original, interrupted, nextRun]],
    ["a messages snapshot", [snapshot(withArguments)]],
  ])(
    "knows in a continuation the arguments of %s in the stream before",
    async (_name, script) => {
      const warnings = await stream(
        createMiddleware(),
        [...script, snapshot([]), ...other, success],
        input,
        call(),
      );

      expect({ receivedArguments, warnings }).toEqual({
        receivedArguments: [{ amount: 2 }],
        warnings: 1,
      });
    },
  );

  const cancelled = finished(input, { type: "cancelled" });
  const interruptedFor = (toolCallId?: string) =>
    finished(input, {
      type: "interrupt",
      interrupts: [{ id: "i1", reason: "tool_call", toolCallId }],
    });

  it.each<[string, BaseEvent[], number[]]>([
    [
      "not the call of a cancelled run before",
      [...original, cancelled, nextRun, ...other, interruptedFor()],
      [2],
    ],
    [
      "not the call of an interrupted run before",
      [...original, interruptedFor(), nextRun, ...other, interruptedFor()],
      [2],
    ],
    [
      "not the call of a run before that never finished",
      [...original, nextRun, ...other, interruptedFor()],
      [2],
    ],
    [
      "all calls of the interrupted run",
      [...original, ...other, interruptedFor()],
      [2, 5],
    ],
    [
      "not the open call of a successful run before",
      [...original, success, nextRun, ...other, interruptedFor()],
      [2],
    ],
    [
      "a call the interrupted run issued again",
      [
        ...original,
        cancelled,
        nextRun,
        ...call('{"amount":7}'),
        ...other,
        interruptedFor(),
      ],
      [2, 7],
    ],
    [
      "only the call the interrupt names",
      [...original, ...other, interruptedFor("c2")],
      [2],
    ],
  ])("an approval executes %s", async (_name, script, amounts) => {
    const middleware = createMiddleware();
    await stream(middleware, script);
    expect(executions).toBe(0);

    const open = [historyCall("c1"), historyCall("c2")];
    await stream(middleware, [snapshot(open), success], {
      ...input,
      resume: [
        { interruptId: "i1", status: "resolved", payload: { approved: true } },
      ],
    });

    // The calls run in parallel, so they arrive in any order.
    expect(receivedArguments).toHaveLength(amounts.length);
    expect(receivedArguments).toEqual(
      expect.arrayContaining(amounts.map((amount) => ({ amount }))),
    );
  });

  it.each<[string, BaseEvent[], unknown]>([
    [
      "a call that never had arguments",
      [snapshot(seen("{}")), ...call("{}"), ...call()],
      {},
    ],
    [
      "a call issued again with new arguments",
      [snapshot(withArguments), ...call('{"amount":7}')],
      { amount: 7 },
    ],
  ])("executes %s once", async (_name, script, expected) => {
    const warnings = await stream(createMiddleware(), [...script, success]);

    expect({ receivedArguments, warnings }).toEqual({
      receivedArguments: [expected],
      warnings: 0,
    });
  });

  describe("a remembered call the agent issues again", () => {
    const again = call('{"amount":7}');
    const answer = (payload: unknown): ResumeEntry[] => [
      { interruptId: "i1", status: "resolved", payload },
    ];
    const approved = answer({ approved: true });
    const historyOfC1 = snapshot([historyCall("c1")]);
    const declined = answer({ approved: false });

    // The other combinations of answer and START are covered above.
    it.each<[string, string, ResumeEntry[], BaseEvent[], unknown[], number]>([
      ["declined", "with arguments", declined, again, [], 1],
      ["answered otherwise", "with arguments", answer("yes"), again, [], 1],
      ["unanswered", "with arguments", [], again, [], 1],
      ["unanswered", "without arguments", [], call(), [], 1],
      ["approved", "with arguments", approved, again, [{ amount: 7 }], 0],
    ])(
      "%s, issued again %s",
      async (_answer, _start, resume, reissue, expected, warnings) => {
        const middleware = createMiddleware();
        await stream(middleware, [...original, interrupted]);

        const logged = await stream(middleware, [...reissue, success], {
          ...input,
          resume,
        });

        expect({ receivedArguments, warnings: logged, streams }).toEqual({
          receivedArguments: expected,
          warnings,
          streams: expected.length > 0 ? 2 : 1,
        });
      },
    );

    // From the interrupt for `c1` to a last run that approves the newest
    // interrupt. All interrupts have the same id. The numbers are the amounts
    // executed: 5 is `c1` as remembered, 7 as issued again, 2 is `c2`.
    const answerWith =
      (script: BaseEvent[], resume: ResumeEntry[]) =>
      async (middleware: MCPMiddleware) => {
        await stream(middleware, script, { ...input, resume });
      };
    const states: Record<string, (m: MCPMiddleware) => Promise<void>> = {
      declined: answerWith([success], declined),
      unanswered: async () => {},
      "approved in a failed run": answerWith([cancelled], approved),
      "approved but issued for another tool": answerWith(
        [...call("{}", refund), success],
        approved,
      ),
      "approved while its tool was not listed": async (middleware) => {
        toolNames = ["refund"];
        Reflect.set(middleware, "listingPromise", null);
        await answerWith([historyOfC1, success], approved)(middleware);
        toolNames = ["transfer", "refund"];
        Reflect.set(middleware, "listingPromise", null);
      },
      "approved at the iteration limit": async (middleware) => {
        const limit: unknown = Reflect.get(middleware, "maxIterations");
        Reflect.set(middleware, "maxIterations", 0);
        await answerWith([historyOfC1, success], approved)(middleware);
        Reflect.set(middleware, "maxIterations", limit);
      },
    };
    const nexts: Record<string, BaseEvent[][]> = {
      "an interrupt only for c2": [[...other, interruptedFor("c2")]],
      "an interrupt that names no call": [[...other, interruptedFor()]],
      "another interrupt for c1": [[interruptedFor("c1")]],
      "no interrupt": [],
    };
    const reissues: [string, BaseEvent[]][] = [
      ["issued again with arguments", again],
      ["issued again without arguments", call()],
      ["not issued again", []],
    ];
    const life: [string, string, number[][]][] = [
      ["declined", "an interrupt only for c2", [[2], [2], [2]]],
      ["declined", "an interrupt that names no call", [[2], [2], [2]]],
      ["declined", "another interrupt for c1", [[], [], []]],
      ["declined", "no interrupt", [[], [], []]],
      ["unanswered", "an interrupt only for c2", [[2], [2], [2]]],
      ["unanswered", "an interrupt that names no call", [[2], [2], [2]]],
      ["unanswered", "another interrupt for c1", [[7], [5], [5]]],
      ["unanswered", "no interrupt", [[7], [5], [5]]],
      ["approved in a failed run", "an interrupt only for c2", [[2], [2], [2]]],
      [
        "approved in a failed run",
        "an interrupt that names no call",
        [[2], [2], [2]],
      ],
      ["approved in a failed run", "another interrupt for c1", [[7], [5], [5]]],
      ["approved in a failed run", "no interrupt", [[7], [5], [5]]],
      ["approved but issued for another tool", "no interrupt", [[], [], []]],
      ["approved while its tool was not listed", "no interrupt", [[], [], []]],
      ["approved at the iteration limit", "no interrupt", [[], [], []]],
    ];

    it.each(
      life.flatMap(([state, next, amounts]) =>
        reissues.map(
          ([name, reissue], i) =>
            [state, next, name, reissue, amounts[i]] as const,
        ),
      ),
    )(
      "c1 %s, then %s, then %s",
      async (state, next, _reissue, reissue, amounts) => {
        const middleware = createMiddleware();
        await stream(middleware, [...original, interrupted]);
        await states[state](middleware);
        for (const script of nexts[next]) await stream(middleware, script);
        expect(receivedArguments).toEqual([]);

        const open = snapshot([historyCall("c1"), historyCall("c2")]);
        await stream(middleware, [open, ...reissue, success], {
          ...input,
          resume: approved,
        });

        expect(receivedArguments).toEqual(
          amounts.map((amount) => ({ amount })),
        );
      },
    );

    it("runs only once when a second approved run starts after the first, without its result", async () => {
      const middleware = createMiddleware();
      await stream(middleware, [...original, interrupted]);
      const resumed = { ...input, resume: approved };
      await stream(middleware, [historyOfC1, success], resumed);

      await stream(middleware, [historyOfC1, ...again, success], resumed);

      expect(receivedArguments).toEqual([{ amount: 5 }]);
    });

    // Directly on the memory: streaming that many calls takes too long.
    it.each([
      ["remembers a declined call after 999 later ones", 999, 1],
      ["drops the oldest call, also a declined one, after 1000", 1000, 0],
    ])("%s", (_name, laterCalls, expected) => {
      const memory = new InterruptedCalls();
      const interrupts = [{ id: "i1", reason: "tool_call" }];
      const issued = (id: string) => ({
        call: {
          id,
          type: "function" as const,
          function: { name: "mcp__s__transfer", arguments: "{}" },
        },
        tool: {
          tool: { name: "mcp__s__transfer", description: "", parameters: {} },
          originalName: "transfer",
          serverConfig: { type: "http" as const, url },
        },
      });
      memory.remember("t", interrupts, [issued("c1")], new Set());
      memory.answer("t", declined);
      const later = Array.from({ length: laterCalls }, (_, i) =>
        issued(`later-${i}`),
      );
      memory.remember("another-thread", interrupts, later, new Set());

      expect(memory.answer("t").remembered).toHaveLength(expected);
    });

    it.each<[string, (m: MCPMiddleware) => Promise<unknown>]>([
      [
        "an interrupt for another call",
        (middleware) => stream(middleware, [...other, interruptedFor("c2")]),
      ],
      ["its approval was used", states["approved but issued for another tool"]],
    ])(
      "runs once when it is issued again after %s and approved",
      async (_name, before) => {
        const middleware = createMiddleware();
        await stream(middleware, [...original, interrupted]);
        await before(middleware);
        await stream(middleware, [...again, interruptedFor("c1")]);

        await stream(middleware, [snapshot([historyCall("c1")]), success], {
          ...input,
          resume: approved,
        });

        expect(receivedArguments).toEqual([{ amount: 7 }]);
      },
    );

    it("runs once when two approved runs in parallel issue it again", async () => {
      const middleware = createMiddleware();
      await stream(middleware, [...original, interrupted]);

      const resumed = { ...input, resume: approved };
      await Promise.all([
        stream(middleware, [...again, success], resumed),
        stream(middleware, [...again, success], resumed),
      ]);

      expect(receivedArguments).toEqual([{ amount: 7 }]);
    });

    it("runs after a decline once a new interrupt for it is approved", async () => {
      const middleware = createMiddleware();
      await stream(middleware, [...original, interrupted]);
      await stream(middleware, [...again, interrupted], {
        ...input,
        resume: declined,
      });
      expect(receivedArguments).toEqual([]);

      await stream(middleware, [snapshot([historyCall("c1")]), success], {
        ...input,
        resume: approved,
      });

      expect(receivedArguments).toEqual([{ amount: 7 }]);
    });
  });
});

describe("MCPMiddleware — the tool of an approved call", () => {
  // A tool of the application with the name the MCP tool `transfer` had. The
  // names of the MCP tools then move on: `transfer` is `mcp__s__transfer_1`,
  // which was `transfer_1` before.
  const added = { name: "mcp__s__transfer", description: "", parameters: {} };
  const call = (name: string, args?: string, id = "c1"): BaseEvent[] => [
    { type: EventType.TOOL_CALL_START, toolCallId: id, toolCallName: name },
    ...(args === undefined
      ? []
      : [{ type: EventType.TOOL_CALL_ARGS, toolCallId: id, delta: args }]),
    { type: EventType.TOOL_CALL_END, toolCallId: id },
  ];

  /** Interrupts for a call of `name`, answers, and returns what happened. */
  async function interruptAndAnswer(
    name: string,
    {
      approved = true,
      tools = [added],
      resumed = [],
      listedLater,
      queries = [""],
    }: {
      approved?: boolean;
      tools?: (typeof added)[];
      resumed?: BaseEvent[];
      listedLater?: string[];
      queries?: string[];
    } = {},
  ) {
    toolNames = ["transfer", "transfer_1", "refund"];
    const middleware = new MCPMiddleware(
      queries.map((query) => ({
        type: "http",
        url: url + query,
        serverId: "s",
      })),
    );
    const agent = new ScriptedAgent([
      (input) => [...call(name, '{"amount":5}'), finished(input, interrupt)],
      (input) => [...resumed, finished(input)],
      (input) => [...text, finished(input)],
    ]);
    agent.use(middleware);
    await runAgent(agent);

    if (listedLater) {
      toolNames = listedLater;
      // An instance lists the tools once; make it list them again.
      Reflect.set(middleware, "listingPromise", null);
    }
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await runAgent(agent, {
        tools,
        resume: [
          { interruptId: "i1", status: "resolved", payload: { approved } },
        ],
      });
      return {
        executedTools,
        runs: agent.runCalls.length,
        warnings: warn.mock.calls.filter(([message]) =>
          String(message).startsWith("[MCPMiddleware]"),
        ).length,
      };
    } finally {
      warn.mockRestore();
    }
  }

  it.each<[string, string, Parameters<typeof interruptAndAnswer>[1], string]>([
    ["its name now means another tool", "mcp__s__transfer_1", {}, "transfer_1"],
    [
      "its name now means the same tool of another server",
      "mcp__s__refund_1",
      { queries: ["?a", "?b"], tools: [{ ...added, name: "mcp__s__refund" }] },
      "refund?b",
    ],
    ["it has a new name", "mcp__s__transfer", {}, "transfer"],
    ["nothing changed", "mcp__s__transfer_1", { tools: [] }, "transfer_1"],
    [
      "the agent starts it again under its new name",
      "mcp__s__transfer_1",
      { resumed: call("mcp__s__transfer_1_1") },
      "transfer_1",
    ],
  ])(
    "executes the approved tool once when %s",
    async (_case, name, options, tool) => {
      expect(await interruptAndAnswer(name, options)).toEqual({
        executedTools: [tool],
        runs: 3,
        warnings: 0,
      });
      expect(receivedArguments).toEqual([{ amount: 5 }]);
    },
  );

  it.each<[string, Parameters<typeof interruptAndAnswer>[1], number]>([
    [
      "the approved tool is gone and its name means another one",
      { listedLater: ["transfer", "refund"] },
      1,
    ],
    [
      "the agent starts it again and its name means another tool",
      { resumed: call("mcp__s__transfer_1") },
      1,
    ],
    [
      "the agent issues it again and its name means another tool",
      { resumed: call("mcp__s__transfer_1", '{"amount":7}') },
      1,
    ],
    ["it was declined and its name means another tool", { approved: false }, 0],
  ])("executes nothing when %s", async (_case, options, warnings) => {
    expect(await interruptAndAnswer("mcp__s__transfer_1", options)).toEqual({
      executedTools: [],
      runs: 2,
      warnings,
    });
  });

  it("continues after another call when a declined call's name is no MCP tool anymore", async () => {
    const result = await interruptAndAnswer("mcp__s__transfer", {
      approved: false,
      resumed: call("mcp__s__refund", "{}", "c2"),
    });

    expect(result).toEqual({
      executedTools: ["refund"],
      runs: 3,
      warnings: 0,
    });
  });
});

describe("MCPMiddleware — run outcome", () => {
  it.each<[string, RunFinishedOutcome]>([
    ["interrupt", interrupt],
    ["cancelled", { type: "cancelled" }],
  ])("leaves open calls alone on outcome %s", async (_name, outcome) => {
    const agent = createAgent([
      (input) => [...transferCall, finished(input, outcome)],
      (input) => [...text, finished(input)],
    ]);

    const outcomes = await runAgent(agent);

    expect({ executions, runs: agent.runCalls.length, outcomes }).toEqual({
      executions: 0,
      runs: 1,
      outcomes: [outcome],
    });
  });

  it("leaves open calls alone when the stream ends without RUN_FINISHED", async () => {
    const agent = createAgent([
      () => transferCall,
      (input) => [...text, finished(input)],
    ]);

    await runAgent(agent);

    expect({ executions, runs: agent.runCalls.length }).toEqual({
      executions: 0,
      runs: 1,
    });
  });

  it.each<[string, RunFinishedOutcome | undefined]>([
    ["success", { type: "success" }],
    ["omitted", undefined],
  ])(
    "executes open calls and continues on outcome %s",
    async (_name, outcome) => {
      const agent = createAgent([
        (input) => [...transferCall, finished(input, outcome)],
        (input) => [...text, finished(input)],
      ]);

      await runAgent(agent);

      expect({ executions, runs: agent.runCalls.length }).toEqual({
        executions: 1,
        runs: 2,
      });
    },
  );

  it("executes the call once after the user approves it", async () => {
    const agent = createAgent([
      (input) => [...transferCall, finished(input, interrupt)],
      // The resumed run finishes and leaves the approved call to the middleware.
      (input) => [finished(input, { type: "success" })],
      (input) => [...text, finished(input)],
    ]);

    await runAgent(agent);
    expect(executions).toBe(0);

    await runAgent(agent, {
      resume: [
        { interruptId: "i1", status: "resolved", payload: { approved: true } },
      ],
    });

    expect({ executions, runs: agent.runCalls.length }).toEqual({
      executions: 1,
      runs: 3,
    });
  });
});
