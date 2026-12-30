import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
