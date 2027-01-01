import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AgentSubscriber,
  type BaseEvent,
  EventType,
  type Message,
  type RunAgentInput,
  type RunFinishedOutcome,
} from "@ag-ui/client";
import { Server as McpServer } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { MCPAppsMiddleware } from "../src/index";
import { SequenceAgent, toolTurn } from "./sequence-agent";
import {
  collectEvents,
  createAGUITool,
  createAssistantMessageWithToolCalls,
  createMCPToolWithUI,
  createRunAgentInput,
  createRunFinishedEvent,
  createRunStartedEvent,
  createToolCallArgsEvent,
  createToolCallEndEvent,
  createToolCallResultEvent,
  createToolCallStartEvent,
} from "./test-utils";

let server: Server;
let url: string;
let executedArguments: unknown[];

beforeEach(async () => {
  executedArguments = [];
  server = createServer(async (req, res) => {
    const mcp = new McpServer(
      { name: "test", version: "0.0.1" },
      { capabilities: { tools: {} } },
    );
    mcp.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: [
        {
          ...createMCPToolWithUI("create_view", "ui://diagram"),
          inputSchema: { type: "object" as const },
        },
      ],
    }));
    mcp.setRequestHandler(CallToolRequestSchema, ({ params }) => {
      executedArguments.push(params.arguments);
      return { content: [{ type: "text", text: "done" }] };
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    await mcp.connect(transport);
    await transport.handleRequest(req, res);
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
});

afterEach(async () => {
  vi.restoreAllMocks();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

function createAgent(
  eventsForRun: (input: RunAgentInput, turn: number) => BaseEvent[],
) {
  const agent = new SequenceAgent(eventsForRun);
  agent.use(new MCPAppsMiddleware({ mcpServers: [{ type: "http", url }] }));
  return agent;
}

const emptyTurn = (input: RunAgentInput): BaseEvent[] => [
  createRunStartedEvent(input.runId, input.threadId),
  createRunFinishedEvent(input.runId, input.threadId),
];

const issuedTurn = (
  input: RunAgentInput,
  outcome?: RunFinishedOutcome,
): BaseEvent[] => [
  ...toolTurn(input, "create_view", "c1", '{"from":"stream"}').slice(0, -1),
  { ...createRunFinishedEvent(input.runId, input.threadId), outcome },
];

const historyCall = (id: string, name = "create_view", args?: string) => {
  const message = createAssistantMessageWithToolCalls([
    { name, args: { from: "history" }, id },
  ]);
  if (args !== undefined) message.toolCalls![0].function.arguments = args;
  return message;
};

describe("MCPAppsMiddleware — calls issued in the current run", () => {
  it("executes a call issued in the current run once and continues", async () => {
    const agent = createAgent((input, turn) =>
      turn === 0 ? issuedTurn(input) : emptyTurn(input),
    );

    await agent.runAgent();

    expect({ executedArguments, runs: agent.runCalls.length }).toEqual({
      executedArguments: [{ from: "stream" }],
      runs: 2,
    });
  });

  it("leaves the call of a cancelled run open when a later run only replays the messages", async () => {
    const agent = createAgent((input, turn) => {
      if (turn === 0) return issuedTurn(input, { type: "cancelled" });
      const [started, finished] = emptyTurn(input);
      return [
        started,
        { type: EventType.MESSAGES_SNAPSHOT, messages: input.messages },
        finished,
      ];
    });

    await agent.runAgent();
    await agent.runAgent();

    expect({ executedArguments, runs: agent.runCalls.length }).toEqual({
      executedArguments: [],
      runs: 2,
    });
  });

  it("leaves a call present only in the message history open", async () => {
    const agent = createAgent(emptyTurn);
    agent.setMessages([historyCall("h1")]);

    await agent.runAgent();

    expect({ executedArguments, runs: agent.runCalls.length }).toEqual({
      executedArguments: [],
      runs: 1,
    });
  });

  it.each([
    ["another id", "h1"],
    ["the same id", "c1"],
  ])(
    "executes only the issued call when the history has an open call with %s",
    async (_name, id) => {
      const agent = createAgent((input, turn) =>
        turn === 0 ? issuedTurn(input) : emptyTurn(input),
      );
      agent.setMessages([historyCall(id)]);

      await agent.runAgent();

      expect({ executedArguments, runs: agent.runCalls.length }).toEqual({
        executedArguments: [{ from: "stream" }],
        runs: 2,
      });
    },
  );
});

describe("MCPAppsMiddleware — issued calls without streamed arguments", () => {
  const interrupt: RunFinishedOutcome = {
    type: "interrupt",
    interrupts: [{ id: "approval", reason: "approval required" }],
  };
  const approve = {
    resume: [{ interruptId: "approval", status: "resolved" as const }],
  };

  /** Issue `c1` again with START and END only. */
  const startOnlyTurn = (
    input: RunAgentInput,
    otherEvents: BaseEvent[] = [],
  ): BaseEvent[] => [
    createRunStartedEvent(input.runId, input.threadId),
    createToolCallStartEvent("c1", "create_view"),
    createToolCallEndEvent("c1"),
    ...otherEvents,
    createRunFinishedEvent(input.runId, input.threadId),
  ];

  it("leaves a call resumed without its arguments open and warns once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const agent = createAgent((input, turn) =>
      turn === 0 ? issuedTurn(input, interrupt) : startOnlyTurn(input),
    );

    await agent.runAgent();
    await agent.runAgent(approve);

    expect({ executedArguments, runs: agent.runCalls.length }).toEqual({
      executedArguments: [],
      runs: 2,
    });
    expect(agent.messages.some(({ role }) => role === "tool")).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0].join(" ")).toContain("c1");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("stream");
  });

  it("does not use arguments that were changed in the history", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const agent = createAgent((input, turn) => {
      if (turn === 0) return issuedTurn(input, interrupt);
      if (turn === 1) return startOnlyTurn(input);
      return turn === 2 ? issuedTurn(input) : emptyTurn(input);
    });

    await agent.runAgent();
    agent.setMessages([
      createAssistantMessageWithToolCalls([
        { name: "create_view", args: { from: "changed history" }, id: "c1" },
      ]),
    ]);
    await agent.runAgent(approve);
    expect(executedArguments).toEqual([]);

    // The call runs once the agent issues it again with its arguments.
    await agent.runAgent();
    expect(executedArguments).toEqual([{ from: "stream" }]);
  });

  it("does not continue while a call without its arguments is open", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const agent = createAgent((input, turn) =>
      turn === 0
        ? startOnlyTurn(
            input,
            toolTurn(input, "create_view", "c2", '{"from":"stream"}').slice(
              1,
              -1,
            ),
          )
        : emptyTurn(input),
    );
    agent.setMessages([historyCall("c1")]);

    await agent.runAgent();

    expect({ executedArguments, runs: agent.runCalls.length }).toEqual({
      executedArguments: [{ from: "stream" }],
      runs: 1,
    });
  });

  it.each([
    ["is new", undefined],
    ["has empty arguments in the history", ""],
    ["has {} in the history", "{}"],
  ])("executes a call without arguments when it %s", async (_name, args) => {
    const agent = createAgent((input, turn) =>
      turn === 0 ? startOnlyTurn(input) : emptyTurn(input),
    );
    if (args !== undefined) {
      agent.setMessages([historyCall("c1", "create_view", args)]);
    }

    await agent.runAgent();

    expect({ executedArguments, runs: agent.runCalls.length }).toEqual({
      executedArguments: [{}],
      runs: 2,
    });
  });
});

describe("MCPAppsMiddleware — several runs in one stream", () => {
  const cancelled: RunFinishedOutcome = { type: "cancelled" };
  const interrupted: RunFinishedOutcome = {
    type: "interrupt",
    interrupts: [{ id: "approval", reason: "approval required" }],
  };

  /** Issue `c1`, without an ARGS event when `args` is omitted. */
  const issue = (args?: string, name = "create_view"): BaseEvent[] => [
    createToolCallStartEvent("c1", name),
    ...(args === undefined ? [] : [createToolCallArgsEvent("c1", args)]),
    createToolCallEndEvent("c1"),
  ];

  const snapshot = (...messages: Message[]): BaseEvent => ({
    type: EventType.MESSAGES_SNAPSHOT,
    messages,
  });

  interface Run {
    events: BaseEvent[];
    outcome?: RunFinishedOutcome;
    /** Messages that RUN_STARTED carries in its input. */
    startedWith?: Message[];
  }

  /** Play the runs of each stream; any further stream finishes without calls. */
  async function playStreams(streams: Run[][], history: Message[] = []) {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const agent = createAgent((input, turn) =>
      (streams[turn] ?? [{ events: [] }]).flatMap(
        ({ events, outcome, startedWith }, index) => {
          const runId = index === 0 ? input.runId : `${input.runId}-${index}`;
          return [
            {
              ...createRunStartedEvent(runId, input.threadId),
              ...(startedWith && {
                input: { ...input, runId, messages: startedWith },
              }),
            },
            ...events,
            { ...createRunFinishedEvent(runId, input.threadId), outcome },
          ];
        },
      ),
    );
    agent.setMessages(history);
    await agent.runAgent();
    return {
      executedArguments,
      streams: agent.runCalls.length,
      openCallWarnings: warn.mock.calls.filter(([message]) =>
        String(message).includes("is left open"),
      ).length,
    };
  }

  const play = (...runs: Run[]) => playStreams([runs]);

  const first = issue('{"from":"first"}');
  const later = toolTurn(
    { threadId: "test-thread", runId: "later" } as RunAgentInput,
    "create_view",
    "c2",
    '{"from":"later"}',
  ).slice(1, -1);

  it.each([
    ["an interrupted", interrupted],
    ["a cancelled", cancelled],
  ])(
    "leaves the call of %s run open when a later run succeeds",
    async (_name, outcome) => {
      expect(await play({ events: first, outcome }, { events: [] })).toEqual({
        executedArguments: [],
        streams: 1,
        openCallWarnings: 0,
      });
    },
  );

  it.each([
    ["inside one run", [{ events: [...first, ...issue()] }]],
    [
      "under another tool name",
      [{ events: issue(undefined, "ask_user") }, { events: issue() }],
    ],
    [
      "under another tool name after an interrupted run",
      [
        { events: issue(undefined, "ask_user"), outcome: interrupted },
        { events: issue() },
      ],
    ],
  ])(
    "leaves a call started again without its arguments open: %s",
    async (_name, runs) => {
      expect(await play(...runs)).toEqual({
        executedArguments: [],
        streams: 1,
        openCallWarnings: 1,
      });
    },
  );

  it("leaves an earlier successful run’s call open when the next run issues no calls", async () => {
    expect(await play({ events: first }, { events: [] })).toEqual({
      executedArguments: [],
      streams: 1,
      openCallWarnings: 0,
    });
  });

  it("leaves an earlier successful run’s call open across an interrupt", async () => {
    expect(
      await play(
        { events: first },
        { events: [], outcome: interrupted },
        { events: [] },
      ),
    ).toEqual({
      executedArguments: [],
      streams: 1,
      openCallWarnings: 0,
    });
  });

  it("executes only the last run’s call, once, when an earlier run left one open", async () => {
    expect(await play({ events: first }, { events: later })).toEqual({
      executedArguments: [{ from: "later" }],
      streams: 2,
      openCallWarnings: 0,
    });
  });

  it("does not execute a call the agent answered when a snapshot omits the result", async () => {
    const events = [
      ...first,
      createToolCallResultEvent("c1", "done by the agent"),
      { type: EventType.MESSAGES_SNAPSHOT, messages: [historyCall("c1")] },
    ];
    expect(await play({ events })).toEqual({
      executedArguments: [],
      streams: 1,
      openCallWarnings: 0,
    });
  });

  it("leaves a call open when a later snapshot shows the arguments it was issued without", async () => {
    expect(
      await play({ events: [...issue(), snapshot(historyCall("c1"))] }),
    ).toEqual({ executedArguments: [], streams: 1, openCallWarnings: 1 });
  });

  /**
   * Every route by which `c1` can appear with `args` before the agent issues it
   * `again`. `executed` holds what runs before that.
   */
  const routes: {
    route: string;
    streams: (
      args: string,
      again: BaseEvent[],
      outcome?: RunFinishedOutcome,
    ) => Run[][];
    history?: (args: string) => Message[];
    executed?: unknown[];
  }[] = [
    {
      route: "the input",
      history: (args) => [historyCall("c1", "create_view", args)],
      streams: (_args, again, outcome) => [
        [{ events: [], outcome }, { events: again }],
      ],
    },
    {
      route: "a snapshot",
      streams: (args, again, outcome) => [
        [
          {
            events: [snapshot(historyCall("c1", "create_view", args))],
            outcome,
          },
          { events: again },
        ],
      ],
    },
    {
      route: "a snapshot that a later one replaced",
      streams: (args, again, outcome) => [
        [
          {
            events: [snapshot(historyCall("c1", "create_view", args))],
            outcome,
          },
          { events: [snapshot(), ...again] },
        ],
      ],
    },
    {
      route: "RUN_STARTED.input",
      streams: (args, again, outcome) => [
        [
          {
            startedWith: [historyCall("c1", "create_view", args)],
            events: [],
            outcome,
          },
          { events: again },
        ],
      ],
    },
    {
      route: "an earlier run in the stream",
      streams: (args, again, outcome) => [
        [{ events: issue(args), outcome }, { events: again }],
      ],
    },
    {
      route: "an earlier stream before a continuation",
      streams: (args, again, outcome) => [
        [{ events: issue(args), outcome }, { events: [snapshot(), ...later] }],
        [{ events: again }],
      ],
      executed: [{ from: "later" }],
    },
    {
      route: "an earlier stream that also issued it without arguments",
      streams: (args, again, outcome) => [
        [
          { events: issue(args), outcome },
          { events: [...issue(), snapshot(), ...later] },
        ],
        [{ events: again }],
      ],
      executed: [{ from: "later" }],
    },
  ];

  describe.each([
    ["", undefined],
    [", with an interrupt in between", interrupted],
  ])("a call seen earlier%s", (_name, outcome) => {
    it.each(routes)(
      "stays open when issued again without the arguments from $route",
      async ({ streams, history, executed = [] }) => {
        const args = '{"from":"earlier"}';
        expect(
          await playStreams(streams(args, issue(), outcome), history?.(args)),
        ).toEqual({
          executedArguments: executed,
          streams: executed.length + 1,
          openCallWarnings: 1,
        });
      },
    );

    it.each(routes)(
      "executes when it had no arguments in $route either",
      async ({ streams, history, executed = [] }) => {
        expect(
          await playStreams(streams("{}", issue(), outcome), history?.("{}")),
        ).toEqual({
          executedArguments: [...executed, {}],
          streams: executed.length + 2,
          openCallWarnings: 0,
        });
      },
    );

    it.each(routes)(
      "executes with its new arguments after $route",
      async ({ streams, history, executed = [] }) => {
        const args = '{"from":"earlier"}';
        const again = issue('{"from":"again"}');
        expect(
          await playStreams(streams(args, again, outcome), history?.(args)),
        ).toEqual({
          executedArguments: [...executed, { from: "again" }],
          streams: executed.length + 2,
          openCallWarnings: 0,
        });
      },
    );
  });

  it("leaves a call open that a snapshot showed under another tool name", async () => {
    expect(
      await play(
        { events: [snapshot(historyCall("c1", "ask_user", "{}"))] },
        { events: issue() },
      ),
    ).toEqual({ executedArguments: [], streams: 1, openCallWarnings: 1 });
  });

  it.each([
    ["create_view", "ask_user"],
    ["ask_user", "create_view"],
  ])(
    "leaves a call open that the history showed as %s and a snapshot as %s",
    async (inHistory, inSnapshot) => {
      expect(
        await playStreams(
          [
            [
              {
                events: [
                  snapshot(historyCall("c1", inSnapshot, "{}")),
                  ...issue(),
                ],
              },
            ],
          ],
          [historyCall("c1", inHistory, "{}")],
        ),
      ).toEqual({ executedArguments: [], streams: 1, openCallWarnings: 1 });
    },
  );

  it("executes a call whose earlier empty arguments were streamed in parts", async () => {
    const parts = [
      createToolCallStartEvent("c1", "create_view"),
      createToolCallArgsEvent("c1", "{"),
      createToolCallArgsEvent("c1", "}"),
      createToolCallEndEvent("c1"),
    ];
    expect(
      await play({ events: parts, outcome: interrupted }, { events: issue() }),
    ).toEqual({ executedArguments: [{}], streams: 2, openCallWarnings: 0 });
  });
});

describe("MCPAppsMiddleware — a run that finishes with a call still open", () => {
  /** Issue `c1` with arguments, then finish without TOOL_CALL_END. */
  const openTurn = (input: RunAgentInput): BaseEvent[] => [
    createRunStartedEvent(input.runId, input.threadId),
    createToolCallStartEvent("c1", "create_view"),
    createToolCallArgsEvent("c1", '{"from":"stream"}'),
    createRunFinishedEvent(input.runId, input.threadId),
  ];

  const runThroughMiddleware = async (
    eventsForRun: (input: RunAgentInput, turn: number) => BaseEvent[],
  ) => {
    const agent = new SequenceAgent(eventsForRun);
    const middleware = new MCPAppsMiddleware({
      mcpServers: [{ type: "http", url }],
    });
    const events = await collectEvents(
      middleware.run(createRunAgentInput(), agent),
    );
    return { events, runs: agent.runCalls.length };
  };

  it("rejects the reported sequence before dispatch", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const agent = createAgent((input, turn) =>
      turn === 0 ? openTurn(input) : emptyTurn(input),
    );

    await expect(agent.runAgent()).rejects.toThrow(
      "Cannot send 'RUN_FINISHED' while tool calls are still active: c1",
    );

    expect({
      executedArguments,
      runs: agent.runCalls.length,
      toolMessages: agent.messages.filter(({ role }) => role === "tool").length,
    }).toEqual({
      executedArguments: [],
      runs: 1,
      toolMessages: 0,
    });
  });

  it("executes none of a batch whose other call is still open", async () => {
    const { events, runs } = await runThroughMiddleware((input, turn) =>
      turn === 0
        ? [
            createRunStartedEvent(input.runId, input.threadId),
            createToolCallStartEvent("c1", "create_view"),
            createToolCallArgsEvent("c1", '{"from":"closed"}'),
            createToolCallEndEvent("c1"),
            createToolCallStartEvent("c2", "create_view"),
            createToolCallArgsEvent("c2", '{"from":"open"}'),
            createRunFinishedEvent(input.runId, input.threadId),
          ]
        : emptyTurn(input),
    );

    expect({
      executedArguments,
      runs,
      resultEvents: events.filter(
        ({ type }) =>
          type === EventType.TOOL_CALL_RESULT ||
          type === EventType.ACTIVITY_SNAPSHOT,
      ).length,
      lastEvent: events.at(-1)?.type,
    }).toEqual({
      executedArguments: [],
      runs: 1,
      resultEvents: 0,
      lastEvent: EventType.RUN_FINISHED,
    });
  });

  it("executes the call once and continues when TOOL_CALL_END precedes RUN_FINISHED", async () => {
    const agent = createAgent((input, turn) =>
      turn === 0
        ? toolTurn(input, "create_view", "c1", '{"from":"stream"}')
        : emptyTurn(input),
    );

    await agent.runAgent();

    expect({ executedArguments, runs: agent.runCalls.length }).toEqual({
      executedArguments: [{ from: "stream" }],
      runs: 2,
    });
  });
});

describe("MCPAppsMiddleware — mixed and reopened tool calls", () => {
  const tools = [createAGUITool("ask_user")];
  const bothPending: RunFinishedOutcome = {
    type: "success",
    pendingToolCallIds: ["c1", "f1"],
  };

  const mixedTurn =
    (frontend: "open" | "closed", outcome?: RunFinishedOutcome) =>
    (input: RunAgentInput, turn: number): BaseEvent[] => {
      if (turn > 0) return emptyTurn(input);
      return [
        ...issuedTurn(input).slice(0, -1),
        createToolCallStartEvent("f1", "ask_user"),
        createToolCallArgsEvent("f1", "{}"),
        ...(frontend === "closed" ? [createToolCallEndEvent("f1")] : []),
        {
          ...createRunFinishedEvent(input.runId, input.threadId),
          ...(outcome === undefined ? {} : { outcome }),
        },
      ];
    };

  it("rejects an open frontend call before executing the closed MCP call", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const agent = createAgent(mixedTurn("open", bothPending));
    const onToolCallResultEvent = vi.fn();
    const onActivitySnapshotEvent = vi.fn();

    await expect(
      agent.runAgent(
        { tools },
        { onToolCallResultEvent, onActivitySnapshotEvent },
      ),
    ).rejects.toThrow("while tool calls are still active: f1");

    expect(executedArguments).toEqual([]);
    expect(agent.runCalls).toHaveLength(1);
    expect(onToolCallResultEvent).not.toHaveBeenCalled();
    expect(onActivitySnapshotEvent).not.toHaveBeenCalled();
  });

  it("forwards the original finish without results or activities when the frontend call is open", async () => {
    const agent = new SequenceAgent(mixedTurn("open", bothPending));
    const middleware = new MCPAppsMiddleware({
      mcpServers: [{ type: "http", url }],
    });

    const events = await collectEvents(
      middleware.run(createRunAgentInput({ tools }), agent),
    );

    expect(events.at(-1)).toMatchObject({
      type: EventType.RUN_FINISHED,
      outcome: { type: "success", pendingToolCallIds: ["c1", "f1"] },
    });
    const types = events.map(({ type }) => type);
    expect(types).not.toContain(EventType.TOOL_CALL_RESULT);
    expect(types).not.toContain(EventType.ACTIVITY_SNAPSHOT);
    expect(executedArguments).toEqual([]);
    expect(agent.runCalls).toHaveLength(1);
  });

  const success = { type: "success" } as const;
  it.each([
    {
      name: "an explicit pending list",
      outcome: bothPending,
      expected: { ...success, pendingToolCallIds: ["f1"] },
    },
    { name: "no outcome", outcome: undefined, expected: undefined },
    { name: "no pending list", outcome: success, expected: { ...success } },
    {
      name: "an empty pending list",
      outcome: { ...success, pendingToolCallIds: [] },
      expected: { ...success, pendingToolCallIds: [] },
    },
  ])(
    "waits for the frontend after both calls close with $name",
    async ({ outcome, expected }) => {
      const agent = createAgent(mixedTurn("closed", outcome));
      const trace: string[] = [];
      const onRunFinishedEvent = vi.fn<
        NonNullable<AgentSubscriber["onRunFinishedEvent"]>
      >(() => {
        trace.push("finish");
      });

      await agent.runAgent(
        { tools },
        {
          onToolCallResultEvent: ({ event }) => {
            trace.push(event.toolCallId);
          },
          onActivitySnapshotEvent: () => {
            trace.push("activity");
          },
          onRunFinishedEvent,
        },
      );

      expect(trace).toEqual(["c1", "activity", "finish"]);
      // The client derives pending IDs for both absent and empty lists.
      const [finish] = onRunFinishedEvent.mock.calls[0];
      expect(finish.event.outcome).toStrictEqual(expected);
      expect(finish).toMatchObject({
        outcome: "success",
        pendingToolCallIds: ["f1"],
      });
      expect(executedArguments).toEqual([{ from: "stream" }]);
      expect(agent.runCalls).toHaveLength(1);
    },
  );

  it("requires a new TOOL_CALL_END when a closed MCP call reopens", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const agent = createAgent((input, turn) =>
      turn === 0
        ? [
            createRunStartedEvent(input.runId, input.threadId),
            createToolCallStartEvent("c1", "create_view"),
            createToolCallEndEvent("c1"),
            createToolCallStartEvent("c1", "create_view"),
            createToolCallArgsEvent("c1", "{}"),
            createRunFinishedEvent(input.runId, input.threadId),
          ]
        : emptyTurn(input),
    );

    await expect(agent.runAgent()).rejects.toThrow(
      "while tool calls are still active: c1",
    );
    expect(executedArguments).toEqual([]);
    expect(agent.runCalls).toHaveLength(1);
  });
});
