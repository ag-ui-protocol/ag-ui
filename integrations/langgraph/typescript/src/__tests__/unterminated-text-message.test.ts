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

const whole = { type: "ai", id: "msg-1", content: "Hello" };
const interrupt = { id: "confirm", value: "Proceed?" };
const pausedState = {
  values: { messages: [] },
  next: ["second"],
  tasks: [{ interrupts: [interrupt] }],
  metadata: {},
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
  return { agent, client };
}

async function collect(agent: LangGraphAgent, request = input) {
  const events: BaseEvent[] = [];
  await new Promise<void>((resolve, reject) =>
    agent
      .run(request)
      .pipe(verifyEvents(false))
      .subscribe({
        next: (event) => events.push(event),
        error: reject,
        complete: resolve,
      }),
  );
  return events.filter((e) => e.type !== EventType.RAW);
}

describe("run completion after a text tuple", () => {
  it("finishes when the graph returns a message it did not stream", async () => {
    // The Python LangGraph API's wire form of a node returning
    // AIMessage(content=...) without calling a model.
    const { agent } = makeAgent([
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
    expect(agent.client.runs.get).toHaveBeenCalledWith(
      input.threadId,
      metadata.run_id,
    );
  });

  it("checks the run even when exit durability leaves a completed checkpoint", async () => {
    const { agent } = makeAgent([[whole, metadata]], { status: "running" });
    agent.durability = "exit";

    const events = await collect(agent);

    expect(events.at(-1)?.type).toBe(EventType.RUN_ERROR);
  });

  it("uses the stream metadata at a breakpoint when the tuple has no run ID", async () => {
    const { agent, client } = makeAgent([], { next: ["second"] });
    client.runs.stream.mockImplementation(async function* () {
      yield { event: "metadata", data: { run_id: metadata.run_id } };
      yield { event: "messages", data: [whole, { langgraph_node: "triage" }] };
    });

    const events = await collect(agent);

    expect(client.runs.get).toHaveBeenCalledWith(
      input.threadId,
      metadata.run_id,
    );
    expect(events.at(-1)?.type).toBe(EventType.RUN_FINISHED);
  });

  it("does not trust a completed checkpoint or the client ID when both server IDs are missing", async () => {
    const { agent, client } = makeAgent([
      [whole, { langgraph_node: "triage" }],
    ]);

    agent.durability = "exit";
    const events = await collect(agent);

    expect(client.runs.get).not.toHaveBeenCalled();
    expect(events.at(-1)?.type).toBe(EventType.RUN_ERROR);
  });

  it("releases the failed run when the status lookup rejects", async () => {
    const { agent, client } = makeAgent([[whole, metadata]]);
    client.runs.get.mockRejectedValueOnce(new Error("Status unavailable"));

    const events = await collect(agent);

    expect(events.at(-1)).toMatchObject({
      type: EventType.RUN_ERROR,
      message: "Status unavailable",
    });
    expect(agent.activeRun).toBeUndefined();
  });

  it.each(["success", "interrupted"])(
    "keeps an interrupt reached while the server is reporting %s",
    async (status) => {
      const { agent, client } = makeAgent([[whole, metadata]], {
        next: ["second"],
      });
      agent.emitInterruptOutcome = true;
      client.runs.get.mockImplementation(async () => {
        client.threads.getState.mockClear().mockResolvedValue(pausedState);
        return { status };
      });

      const events = await collect(agent);

      // The snapshot and interrupt must come from a single final read.
      expect(client.threads.getState).toHaveBeenCalledTimes(1);
      expect(events.at(-1)).toMatchObject({
        type: EventType.RUN_FINISHED,
        outcome: { type: "interrupt", interrupts: [{ id: interrupt.id }] },
      });
    },
  );

  it("keeps this run's messages without replaying an interrupt answered by a successor", async () => {
    const { agent, client } = makeAgent([[whole, metadata]]);
    agent.emitInterruptOutcome = true;
    client.runs.get.mockImplementation(async () => {
      client.threads.getState.mockResolvedValue({
        ...pausedState,
        metadata: { run_id: "successor" },
      });
      client.threads.getHistory.mockResolvedValue([
        {
          metadata: { run_id: metadata.run_id },
          values: { messages: [whole] },
          next: ["first"],
          tasks: [{ interrupts: [{ id: "answered", value: "Ready?" }] }],
        },
      ]);
      return { status: "success" };
    });

    const events = await collect(agent);

    expect(client.threads.getHistory).toHaveBeenCalledWith(input.threadId, {
      limit: 1,
      metadata: { run_id: metadata.run_id },
    });
    expect(events.at(-2)).toMatchObject({
      type: EventType.MESSAGES_SNAPSHOT,
      messages: [{ content: whole.content }],
    });
    expect(events.at(-1)?.type).toBe(EventType.RUN_FINISHED);
    expect(events.at(-1)).not.toHaveProperty("outcome");
  });

  it.each([
    EventType.TEXT_MESSAGE_END,
    EventType.STATE_SNAPSHOT,
    EventType.CUSTOM,
    EventType.RUN_FINISHED,
  ])(
    "leaves a successor started synchronously from %s intact",
    async (boundary) => {
      const { agent, client } = makeAgent([[whole, metadata]]);
      if (boundary === EventType.TEXT_MESSAGE_END) {
        client.runs.stream.mockImplementationOnce(async function* () {
          yield { event: "messages", data: [whole, metadata] };
          yield { event: "error", data: { message: "First run failed" } };
        });
      }
      if (boundary === EventType.CUSTOM) {
        client.runs.get.mockImplementationOnce(async () => {
          client.threads.getState.mockResolvedValueOnce(pausedState);
          return { status: "success" };
        });
      }
      const events = await new Promise<BaseEvent[]>((resolve, reject) => {
        const first = agent.run(input).subscribe({
          next(event) {
            if (event.type !== boundary) return;
            if (
              event.type === EventType.STATE_SNAPSHOT &&
              !client.runs.get.mock.calls.length
            )
              return;
            if (
              event.type === EventType.CUSTOM &&
              event.name !== "on_interrupt"
            )
              return;
            first.unsubscribe();
            resolve(collect(agent, { ...input, runId: "successor" }));
          },
          error: reject,
        });
      });

      expect(
        events.filter((e) => e.type === EventType.MESSAGES_SNAPSHOT),
      ).toHaveLength(1);
      expect(events.at(-1)?.type).toBe(EventType.RUN_FINISHED);
    },
  );

  it("releases the active run when detached during the final state read", async () => {
    const { agent, client } = makeAgent([[whole, metadata]]);
    client.runs.get.mockImplementation(async () => {
      client.threads.getState.mockImplementationOnce(async () => {
        subscription.unsubscribe();
        return pausedState;
      });
      return { status: "success" };
    });
    const subscription = agent.run(input).subscribe();

    await vi.waitFor(() => {
      expect(subscription.closed).toBe(true);
      expect(agent.activeRun).toBeUndefined();
    });
  });

  it("does not ask for the same answer again while the resume is running", async () => {
    const { agent, client } = makeAgent([[whole, metadata]], {
      status: "running",
    });
    client.threads.getState.mockResolvedValue(pausedState);

    const events = await collect(agent, {
      ...input,
      resume: [
        { interruptId: interrupt.id, status: "resolved", payload: true },
      ],
    });

    expect(events.at(-1)?.type).toBe(EventType.RUN_ERROR);
    expect(events).not.toContainEqual(
      expect.objectContaining({ name: "on_interrupt" }),
    );
  });

  it("trusts an explicit end without a run lookup", async () => {
    const { agent, client } = makeAgent([]);
    client.runs.stream.mockImplementation(async function* () {
      yield { event: "messages", data: [whole, metadata] };
      yield { event: "end", data: { status: "success" } };
    });

    const events = await collect(agent);

    expect(events.at(-1)?.type).toBe(EventType.RUN_FINISHED);
    expect(client.runs.get).not.toHaveBeenCalled();
  });

  it.each([
    ["running", EventType.RUN_ERROR],
    ["success", EventType.RUN_FINISHED],
    ["interrupted", EventType.RUN_FINISHED],
  ] as const)(
    "handles status %s when a whole reply is followed by a pending node",
    async (status, terminal) => {
      // A static breakpoint and a disconnect can both leave the next node
      // scheduled without any task interrupts.
      const { agent } = makeAgent([[whole, metadata]], {
        next: ["second"],
        status,
      });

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
      const { agent } = makeAgent([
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
