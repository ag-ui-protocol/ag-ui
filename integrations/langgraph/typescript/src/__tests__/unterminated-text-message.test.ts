import { describe, expect, it, vi } from "vitest";
import { EventType, verifyEvents, type BaseEvent } from "@ag-ui/client";
import type { RunAgentInput } from "@ag-ui/core";
import { LangGraphAgent } from "../agent";

// Exercise the same event validation that a client applies to the run.
const input: RunAgentInput = {
  threadId: "thread-1",
  runId: "run-1",
  state: {},
  tools: [],
  context: [],
  forwardedProps: {},
  messages: [{ id: "u1", role: "user", content: "Triage my ticket" }],
};

const metadata = {
  run_id: "server-run-1",
  langgraph_node: "triage",
  langgraph_step: 1,
  langgraph_checkpoint_ns: "triage:1",
};

function makeAgent(
  tuples: unknown[][],
  { next = [], status = "success" }: { next?: string[]; status?: string } = {},
) {
  const agent = new LangGraphAgent({
    graphId: "triage",
    deploymentUrl: "http://localhost:8000",
  });
  const client = {
    assistants: {
      search: vi
        .fn()
        .mockResolvedValue([
          { assistant_id: "asst", graph_id: "triage", config: {} },
        ]),
      getGraph: vi.fn().mockResolvedValue({ nodes: [], edges: [] }),
      getSchemas: vi.fn().mockResolvedValue({
        input_schema: { properties: { messages: {} } },
        output_schema: { properties: { messages: {} } },
      }),
    },
    threads: {
      get: vi.fn().mockResolvedValue({ thread_id: input.threadId }),
      getState: vi.fn().mockResolvedValue({
        values: { messages: [] },
        next,
        tasks: [],
        metadata: {},
      }),
      getHistory: vi.fn().mockResolvedValue([]),
    },
    runs: {
      get: vi.fn().mockResolvedValue({ status }),
      stream: vi.fn().mockImplementation(async function* () {
        for (const data of tuples) yield { event: "messages", data };
      }),
    },
  };
  Object.assign(agent, { client });
  return agent;
}

async function collect(agent: LangGraphAgent) {
  const events: BaseEvent[] = [];
  await new Promise<void>((resolve, reject) =>
    agent
      .run(input)
      .pipe(verifyEvents(false))
      .subscribe({
        next: (event) => events.push(event),
        error: reject,
        complete: resolve,
      }),
  );
  return events.filter((e) => e.type !== EventType.RAW);
}

describe("text tuples without an explicit run end", () => {
  it("finishes when the graph returns a message it did not stream", async () => {
    // The Python LangGraph API's wire form of a node returning
    // AIMessage(content=...) without calling a model.
    const agent = makeAgent([
      [
        {
          type: "ai",
          id: "msg-1",
          content: "Ticket triaged: priority high.",
          additional_kwargs: {},
          response_metadata: {},
          tool_calls: [],
          invalid_tool_calls: [],
        },
        metadata,
      ],
    ]);

    const types = (await collect(agent)).map((e) => e.type);

    expect(types).toContain(EventType.TEXT_MESSAGE_END);
    expect(types.indexOf(EventType.TEXT_MESSAGE_END)).toBeLessThan(
      types.indexOf(EventType.RUN_FINISHED),
    );
    expect(types.at(-1)).toBe(EventType.RUN_FINISHED);
    expect(agent.client.runs.get).not.toHaveBeenCalled();
  });

  it.each([
    ["running", EventType.RUN_ERROR],
    ["success", EventType.RUN_FINISHED],
    ["interrupted", EventType.RUN_FINISHED],
  ] as const)(
    "checks a %s run when a whole reply is followed by a pending node",
    async (status, terminal) => {
      // A static breakpoint and a disconnect can both leave the next node
      // scheduled without any task interrupts.
      const agent = makeAgent(
        [[{ type: "ai", id: "msg-1", content: "Hello" }, metadata]],
        { next: ["second"], status },
      );

      const events = await collect(agent);

      expect(agent.client.runs.get).toHaveBeenCalledWith(
        input.threadId,
        metadata.run_id,
      );
      expect(events.map((e) => e.type)).toContain(EventType.TEXT_MESSAGE_END);
      expect(events.at(-1)?.type).toBe(terminal);
      if (status === "running") {
        expect(events.at(-1)).toMatchObject({
          message: "LangGraph run stream ended before the run finished",
        });
      } else if (status === "interrupted") {
        expect(events.at(-1)).toMatchObject({ outcome: { type: "cancelled" } });
      }
    },
  );

  it.each(["AIMessageChunk", "ai"])(
    "reports an error when a stream of type %s is cut off",
    async (type) => {
      const agent = makeAgent([
        [
          {
            type,
            id: "msg-1",
            content: "Hello",
            tool_call_chunks: [],
            response_metadata: {},
          },
          metadata,
        ],
      ]);

      const types = (await collect(agent)).map((e) => e.type);

      expect(types).toContain(EventType.TEXT_MESSAGE_CONTENT);
      expect(types).not.toContain(EventType.TEXT_MESSAGE_END);
      expect(types).not.toContain(EventType.RUN_FINISHED);
      expect(types.at(-1)).toBe(EventType.RUN_ERROR);
    },
  );
});
