import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type BaseEvent,
  EventType,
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
  createAssistantMessageWithToolCalls,
  createMCPToolWithUI,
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

const historyCall = (id: string) =>
  createAssistantMessageWithToolCalls([
    { name: "create_view", args: { from: "history" }, id },
  ]);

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
      const message = historyCall("c1");
      message.toolCalls![0].function.arguments = args;
      agent.setMessages([message]);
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

  /** Play all runs in the first stream; a continuation finishes without calls. */
  async function play(
    ...runs: { events: BaseEvent[]; outcome?: RunFinishedOutcome }[]
  ) {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const agent = createAgent((input, turn) =>
      turn > 0
        ? emptyTurn(input)
        : runs.flatMap(({ events, outcome }, index) => {
            const runId = index === 0 ? input.runId : `${input.runId}-${index}`;
            return [
              createRunStartedEvent(runId, input.threadId),
              ...events,
              { ...createRunFinishedEvent(runId, input.threadId), outcome },
            ];
          }),
    );
    await agent.runAgent();
    return {
      executedArguments,
      streams: agent.runCalls.length,
      openCallWarnings: warn.mock.calls.filter(([message]) =>
        String(message).includes("is left open"),
      ).length,
    };
  }

  const first = issue('{"from":"first"}');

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
    [
      "after an interrupted run",
      [{ events: first, outcome: interrupted }, { events: issue() }],
    ],
    ["after a successful run", [{ events: first }, { events: issue() }]],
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

  it.each([
    ["an interrupted", interrupted],
    ["a successful", undefined],
  ])(
    "executes a call issued again after %s run once, with its new arguments",
    async (_name, outcome) => {
      expect(
        await play(
          { events: first, outcome },
          { events: issue('{"from":"second"}') },
        ),
      ).toEqual({
        executedArguments: [{ from: "second" }],
        streams: 2,
        openCallWarnings: 0,
      });
    },
  );

  it("executes the open call of an earlier successful run", async () => {
    expect(await play({ events: first }, { events: [] })).toEqual({
      executedArguments: [{ from: "first" }],
      streams: 2,
      openCallWarnings: 0,
    });
  });

  it("keeps the open call of a successful run when a later run is interrupted", async () => {
    expect(
      await play(
        { events: first },
        { events: [], outcome: interrupted },
        { events: [] },
      ),
    ).toEqual({
      executedArguments: [{ from: "first" }],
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

  it("remembers the calls of the previous run in a continuation", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const agent = createAgent((input, turn) => {
      const [started, finished] = emptyTurn(input);
      if (turn > 0) return [started, ...issue(), finished];
      return [
        started,
        ...first,
        { ...finished, outcome: interrupted },
        createRunStartedEvent("later-run", input.threadId),
        { type: EventType.MESSAGES_SNAPSHOT, messages: [] },
        ...toolTurn(input, "create_view", "c2", '{"from":"later"}').slice(
          1,
          -1,
        ),
        createRunFinishedEvent("later-run", input.threadId),
      ];
    });

    await agent.runAgent();

    expect({ executedArguments, streams: agent.runCalls.length }).toEqual({
      executedArguments: [{ from: "later" }],
      streams: 2,
    });
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
