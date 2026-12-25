import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type RunAgentInput,
  type RunFinishedEvent,
  type RunFinishedOutcome,
} from "@ag-ui/client";
import { Observable } from "rxjs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { MCPMiddleware } from "../src/index";

// A real MCP server over streamable HTTP that counts the calls it receives.
let server: Server;
let url: string;
let executions: number;

beforeEach(async () => {
  executions = 0;
  server = createServer(async (req, res) => {
    const mcp = new McpServer({ name: "test", version: "0.0.1" });
    mcp.registerTool("transfer", { description: "Transfers" }, async () => {
      executions++;
      return { content: [{ type: "text", text: "transferred" }] };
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
