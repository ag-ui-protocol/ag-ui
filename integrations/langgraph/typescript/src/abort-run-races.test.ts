import type {
  Assistant,
  EventsStreamEvent,
  ThreadState,
} from "@langchain/langgraph-sdk";
import { EventType, type BaseEvent } from "@ag-ui/client";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { LangGraphAgent } from "./agent";

// The AG-UI run id the caller generates. LangGraph has never seen it, so a
// cancel addressed to it is rejected.
const CLIENT_RUN_ID = "client-run-1";
// The id LangGraph assigns, first visible on a chunk's metadata.run_id.
const SERVER_RUN_ID = "server-run-1";
const THREAD_ID = "thread-1";

const TEST_ASSISTANT: Assistant = {
  assistant_id: "assistant-1",
  graph_id: "test-graph",
  config: {},
  context: {},
  created_at: "2026-09-01T00:00:00.000Z",
  updated_at: "2026-09-01T00:00:00.000Z",
  metadata: {},
  version: 1,
  name: "test assistant",
};

function threadState(): ThreadState {
  return {
    values: { messages: [] },
    next: [],
    checkpoint: {
      thread_id: THREAD_ID,
      checkpoint_ns: "",
      checkpoint_id: null,
      checkpoint_map: null,
    },
    metadata: {},
    created_at: null,
    parent_checkpoint: null,
    tasks: [],
  };
}

function eventChunk(
  metadata: EventsStreamEvent["data"]["metadata"],
): EventsStreamEvent {
  return {
    event: "events",
    data: {
      event: "on_chat_model_stream",
      name: "test event",
      tags: [],
      run_id: SERVER_RUN_ID,
      metadata,
      parent_ids: [],
      data: { chunk: { content: "", response_metadata: {} } },
    },
  };
}

function modelChunk(
  chunk: Record<string, unknown>,
  runId = SERVER_RUN_ID,
): EventsStreamEvent {
  const event = eventChunk({ langgraph_node: "agent", run_id: runId });
  return {
    ...event,
    data: {
      ...event.data,
      data: {
        chunk: { id: "msg-1", content: "", response_metadata: {}, ...chunk },
      },
    },
  };
}

function modelEnd(
  output: Record<string, unknown> = {},
  runId = SERVER_RUN_ID,
): EventsStreamEvent {
  const event = eventChunk({ langgraph_node: "agent", run_id: runId });
  return {
    ...event,
    data: { ...event.data, event: "on_chat_model_end", data: { output } },
  };
}

/**
 * A cancel endpoint that behaves like LangGraph: it only knows the run id it
 * assigned itself, and 404s on anything else.
 *
 * `accepted` records only the calls LangGraph actually honoured. A rejected
 * promise still counts as a "return" in vitest's mock results, so asserting on
 * mock results instead of this array would pass even when every cancel 404d.
 */
function cancelSpy() {
  const accepted: string[] = [];
  const fn = vi.fn(async (_threadId: string, runId: string) => {
    if (runId !== SERVER_RUN_ID) {
      throw new Error(`404: no run ${runId}`);
    }
    accepted.push(runId);
  });
  return Object.assign(fn, { accepted });
}

/**
 * The client is injected through `config.client` rather than written onto the
 * instance, so `clone()` carries the same stub instead of rebuilding a real
 * LangGraphClient that would reach the network.
 *
 * `threads.getState` is stubbed because the end of every stream calls it. Left
 * unmocked it throws, the agent reports the run as failed, and a test that
 * swallows run errors then asserts against a run that never really happened.
 */
function createAgent(
  cancel: ReturnType<typeof cancelSpy>,
  get?: (threadId: string, runId: string) => Promise<{ status?: string }>,
) {
  const client = {
    runs: { cancel, ...(get ? { get } : {}) },
    threads: { getState: vi.fn(async () => threadState()) },
  };
  const agent = new LangGraphAgent({
    deploymentUrl: "http://localhost:2024",
    graphId: "test-graph",
    client: client as never,
  });
  agent.assistant = TEST_ASSISTANT;
  agent.threadId = THREAD_ID;
  return agent;
}

/** Two chunks that both carry LangGraph's own run id. */
async function* serverIdentifiedChunks(): AsyncGenerator<EventsStreamEvent> {
  yield eventChunk({ langgraph_node: "agent", run_id: SERVER_RUN_ID });
  yield eventChunk({ langgraph_node: "agent", run_id: SERVER_RUN_ID });
}

function useStream(
  agent: LangGraphAgent,
  chunks: () => AsyncGenerator<EventsStreamEvent>,
  state: ThreadState = threadState(),
) {
  vi.spyOn(agent, "prepareStream").mockResolvedValue({
    streamResponse: chunks(),
    state,
  } as never);
}

async function run(agent: LangGraphAgent, runId = CLIENT_RUN_ID) {
  const events: BaseEvent[] = [];
  await agent.runAgent(
    { runId },
    { onEvent: ({ event }) => void events.push(event) },
  );
  return events;
}

/**
 * What a finished run must leave behind: no run in flight and no stop still
 * pending, so the next run starts from a clean slate. `cancelSent` is not
 * asserted anywhere — cleanup resets it, so reading it after a run says
 * nothing about whether the stop ever reached LangGraph. `cancel.accepted`
 * does.
 */
function expectSettled(agent: LangGraphAgent): void {
  expect((agent as any).isRunning).toBe(false);
  expect((agent as any).activeRun).toBeUndefined();
  expect((agent as any).cancelRequested).toBe(false);
  expect((agent as any).abortBeforeStreamOpen).toBe(false);
}

describe("abortRun races", () => {
  it("retries the cancel with the server run id after the first one 404s", async () => {
    const cancel = cancelSpy();
    const agent = createAgent(cancel);

    async function* chunks() {
      // The stop lands while the first chunk is in flight, before any chunk
      // has carried metadata.run_id. activeRun.id is still CLIENT_RUN_ID.
      agent.abortRun();
      yield eventChunk({ langgraph_node: "agent" });
      yield eventChunk({ langgraph_node: "agent", run_id: SERVER_RUN_ID });
      yield eventChunk({ langgraph_node: "agent", run_id: SERVER_RUN_ID });
    }

    useStream(agent, chunks);
    await agent.runAgent({ runId: CLIENT_RUN_ID });

    expect(cancel.accepted).toEqual([SERVER_RUN_ID]);
    expectSettled(agent);
  });

  it("does not retry the cancel until LangGraph's own run id is known", async () => {
    const cancel = cancelSpy();
    const agent = createAgent(cancel);

    async function* chunks() {
      agent.abortRun();
      // Six chunks before the stream ever reports metadata.run_id. A cancel
      // addressed to the client id 404s every time, so retrying per chunk is a
      // burst of requests that cannot succeed.
      for (let i = 0; i < 6; i++) {
        yield eventChunk({ langgraph_node: "agent" });
      }
      yield eventChunk({ langgraph_node: "agent", run_id: SERVER_RUN_ID });
    }

    useStream(agent, chunks);
    await agent.runAgent({ runId: CLIENT_RUN_ID });

    const doomed = cancel.mock.calls.filter(
      ([, runId]) => runId !== SERVER_RUN_ID,
    );
    // At most the single attempt abortRun() itself makes, never one per chunk.
    expect(doomed.length).toBeLessThanOrEqual(1);
    expect(cancel.accepted).toEqual([SERVER_RUN_ID]);
    expectSettled(agent);
  });

  it("delivers a stop that lands once the stream is open, then runs again", async () => {
    const cancel = cancelSpy();
    const agent = createAgent(cancel);

    async function* chunks() {
      // Stop window one: the run is streaming, but no chunk has carried
      // metadata.run_id yet, so LangGraph's own run id is not in hand.
      agent.abortRun();
      yield eventChunk({ langgraph_node: "agent" });
      yield eventChunk({ langgraph_node: "agent", run_id: SERVER_RUN_ID });
      yield eventChunk({ langgraph_node: "agent", run_id: SERVER_RUN_ID });
    }
    useStream(agent, chunks);

    await agent.runAgent({ runId: CLIENT_RUN_ID });

    expect(cancel.accepted).toEqual([SERVER_RUN_ID]);
    expectSettled(agent);

    // The stop belonged to that run alone: the next one is not cancelled.
    useStream(agent, serverIdentifiedChunks);
    await agent.runAgent({ runId: "client-run-2" });

    expect(cancel.accepted).toEqual([SERVER_RUN_ID]);
    expectSettled(agent);
  });

  it("delivers a stop that lands before the stream opens, then runs again", async () => {
    const cancel = cancelSpy();
    const agent = createAgent(cancel);

    // Stop window two: runAgent sets isRunning, then awaits onInitialize, and
    // only afterwards reaches runAgentStream. A stop in that window has no
    // activeRun to cancel and no stream loop to observe it.
    const stopping = vi
      .spyOn(agent as any, "onInitialize")
      .mockImplementation(async () => {
        agent.abortRun();
      });
    useStream(agent, serverIdentifiedChunks);

    await agent.runAgent({ runId: CLIENT_RUN_ID });
    stopping.mockRestore();

    expect(cancel.accepted).toEqual([SERVER_RUN_ID]);
    expectSettled(agent);

    useStream(agent, serverIdentifiedChunks);
    await agent.runAgent({ runId: "client-run-2" });

    expect(cancel.accepted).toEqual([SERVER_RUN_ID]);
    expectSettled(agent);
  });

  it("does not carry a pre-stream stop into the next run", async () => {
    const cancel = cancelSpy();
    const agent = createAgent(cancel);

    // First run: stopped before the stream opens, then it fails before
    // runAgentStream is ever reached, so nothing consumes the pending stop.
    const failing = vi
      .spyOn(agent as any, "onInitialize")
      .mockImplementation(async () => {
        agent.abortRun();
        throw new Error("initialization failed");
      });
    await expect(
      agent.runAgent({ runId: "client-run-doomed" }),
    ).rejects.toThrow("initialization failed");
    failing.mockRestore();

    // Second run: a fresh, un-stopped run. It must stream normally.
    useStream(agent, serverIdentifiedChunks);
    await agent.runAgent({ runId: CLIENT_RUN_ID });

    expect(cancel.accepted).toEqual([]);
    expectSettled(agent);
  });

  it("does not let a stop pending on the original cancel its clone's first run", async () => {
    const cancel = cancelSpy();
    const agent = createAgent(cancel);

    // The runtime clones an agent per request. If it clones while a stop is
    // pending on the original's in-flight run, the clone must not inherit it.
    let clone: LangGraphAgent | undefined;
    const stopping = vi
      .spyOn(agent as any, "onInitialize")
      .mockImplementation(async () => {
        agent.abortRun();
        clone = agent.clone() as LangGraphAgent;
      });
    useStream(agent, serverIdentifiedChunks);

    await agent.runAgent({ runId: CLIENT_RUN_ID });
    stopping.mockRestore();

    // The original's own stop still lands.
    expect(cancel.accepted).toEqual([SERVER_RUN_ID]);

    // Nobody stopped the clone's run, so nothing may cancel it.
    expect(clone).toBeDefined();
    expect((clone as any).abortBeforeStreamOpen).toBe(false);
    clone!.threadId = THREAD_ID;
    useStream(clone!, serverIdentifiedChunks);
    await clone!.runAgent({ runId: "clone-run-1" });

    expect(cancel.accepted).toEqual([SERVER_RUN_ID]);
    expectSettled(clone!);
  });
});

describe("spans still open when a run ends", () => {
  function lastEvents(events: BaseEvent[], length: number) {
    return events
      .slice(-length)
      .map((e: any) => [e.type, e.stepName].filter(Boolean).join(" "));
  }

  it.each([
    ["nothing", { content: "" }, []],
    ["text", { content: "Hel" }, [EventType.TEXT_MESSAGE_END]],
    [
      "a tool call",
      {
        tool_call_chunks: [
          { id: "call-1", name: "search", args: '{"q":', index: 0 },
        ],
      },
      [EventType.TOOL_CALL_END],
    ],
    [
      "reasoning",
      { content: [{ type: "thinking", thinking: "Hmm", index: 0 }] },
      [EventType.REASONING_MESSAGE_END, EventType.REASONING_END],
    ],
  ])(
    "closes %s in flight and finishes a stopped run as cancelled",
    async (_open, chunk, closing) => {
      const cancel = cancelSpy();
      const agent = createAgent(cancel);
      (agent as any).client.threads.getState = vi.fn(async () => ({
        ...threadState(),
        next: ["tools"],
      }));
      async function* chunks() {
        yield modelChunk(chunk);
        agent.abortRun();
        yield modelChunk({ content: "lo" });
      }
      useStream(agent, chunks);

      const events = await run(agent);

      const tail = [
        ...closing,
        "STEP_FINISHED agent",
        EventType.STATE_SNAPSHOT,
        EventType.MESSAGES_SNAPSHOT,
        EventType.RUN_FINISHED,
      ];
      expect(lastEvents(events, tail.length)).toEqual(tail);
      expect(events.at(-1)).toMatchObject({ outcome: { type: "cancelled" } });
      expectSettled(agent);
    },
  );

  it("waits for a pending cancel when the stream ends without another chunk", async () => {
    const cancel = cancelSpy();
    cancel.mockImplementationOnce(async (_threadId, runId) => {
      // Deliver the acknowledgement after the iterator has returned.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      cancel.accepted.push(runId);
    });
    const agent = createAgent(cancel);
    async function* chunks() {
      yield modelChunk({ content: "Hel" });
      agent.abortRun();
    }
    useStream(agent, chunks);

    const events = await run(agent);

    expect(events.at(-1)).toMatchObject({
      type: EventType.RUN_FINISHED,
      outcome: { type: "cancelled" },
    });
    expect(cancel.accepted).toEqual([SERVER_RUN_ID]);
    expectSettled(agent);
  });

  it("leaves the next run alone when a detached run's cancel response arrives", async () => {
    const cancel = cancelSpy();
    let deliverResponse = () => {};
    cancel.mockImplementationOnce(async (_threadId, runId) => {
      await new Promise<void>((resolve) => {
        deliverResponse = () => resolve();
      });
      cancel.accepted.push(runId);
    });
    const agent = createAgent(cancel);
    async function* detachedRun() {
      yield modelChunk({ content: "Hel" });
      agent.abortRun();
    }
    useStream(agent, detachedRun);
    const detached = agent.runAgent({ runId: CLIENT_RUN_ID });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await agent.detachActiveRun();
    await detached;

    async function* nextRun() {
      yield modelChunk({ id: "msg-2", content: "Hi" }, "server-run-2");
      deliverResponse();
      await new Promise((resolve) => setTimeout(resolve, 0));
      yield modelEnd({}, "server-run-2");
    }
    useStream(agent, nextRun);
    const events = await run(agent, "client-run-2");

    expect(events.map((event) => event.type)).not.toContain(
      EventType.RUN_ERROR,
    );
    expect(events.at(-1)?.type).toBe(EventType.RUN_FINISHED);
    expectSettled(agent);
  });

  it("stops a detached run once its cancel response arrives", async () => {
    const cancel = cancelSpy();
    let deliverResponse = () => {};
    cancel.mockImplementationOnce(async (_threadId, runId) => {
      await new Promise<void>((resolve) => {
        deliverResponse = () => resolve();
      });
      cancel.accepted.push(runId);
    });
    const agent = createAgent(cancel);
    async function* chunks() {
      yield modelChunk({ content: "Hel" });
      agent.abortRun();
    }
    useStream(agent, chunks);
    const detached = agent.runAgent({ runId: CLIENT_RUN_ID });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await agent.detachActiveRun();
    await detached;

    deliverResponse();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(agent.client.threads.getState).not.toHaveBeenCalled();
    expectSettled(agent);
  });

  it("stops waiting for a cancel response that never arrives", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    const cancel = cancelSpy();
    cancel.mockImplementationOnce(() => new Promise<void>(() => {}));
    const agent = createAgent(cancel);
    async function* chunks() {
      yield modelChunk({ content: "Hel" });
      agent.abortRun();
    }
    useStream(agent, chunks);

    const events = run(agent);
    await vi.runAllTimersAsync();

    expect((await events).at(-1)).toMatchObject({
      type: EventType.RUN_ERROR,
      message: "LangGraph run stream ended before the run finished",
    });
    expectSettled(agent);
  });

  it("reports the usage of a stopped run", async () => {
    const agent = createAgent(cancelSpy());
    async function* chunks() {
      yield modelEnd({
        usage_metadata: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
      });
      agent.abortRun();
      yield modelChunk({ content: "Hel" });
    }
    useStream(agent, chunks);

    const events = await run(agent);

    expect(events.at(-1)).toMatchObject({
      type: EventType.RUN_FINISHED,
      outcome: { type: "cancelled" },
      usage: [{ inputTokens: 3, outputTokens: 2, totalTokens: 5 }],
    });
  });

  it("finishes with the interrupt a stopped run reached", async () => {
    const cancel = cancelSpy();
    const agent = createAgent(cancel);
    (agent as any).client.threads.getState = vi.fn(async () => ({
      ...threadState(),
      next: ["agent"],
      tasks: [
        {
          id: "task-1",
          name: "agent",
          interrupts: [{ id: "interrupt-1", value: "Approve?" }],
        },
      ],
    }));
    async function* chunks() {
      yield modelChunk({ content: "Hel" });
      agent.abortRun();
      yield modelChunk({ content: "lo" });
    }
    useStream(agent, chunks);

    const events = await run(agent);

    expect(lastEvents(events, 6)).toEqual([
      EventType.TEXT_MESSAGE_END,
      "STEP_FINISHED agent",
      EventType.STATE_SNAPSHOT,
      EventType.MESSAGES_SNAPSHOT,
      EventType.CUSTOM,
      EventType.RUN_FINISHED,
    ]);
    expect(events.at(-2)).toMatchObject({
      name: "on_interrupt",
      value: "Approve?",
    });
    expect(events.at(-1)).not.toHaveProperty("outcome");
    expect(cancel.accepted).toContain(SERVER_RUN_ID);
    expectSettled(agent);
  });

  it("does not finish a stopped run with the interrupt it was answering", async () => {
    const approve = { id: "interrupt-1", value: "Approve?" };
    const waitingOn = (interrupt: object) =>
      ({
        ...threadState(),
        next: ["agent"],
        tasks: [{ id: "task-1", name: "agent", interrupts: [interrupt] }],
      }) as never;
    const endings: Record<string, string[]> = {};
    for (const [label, afterStop] of [
      ["the answered interrupt", approve],
      ["a new interrupt from the same node", { ...approve, value: "Again?" }],
    ] as const) {
      const agent = createAgent(cancelSpy());
      (agent as any).client.threads.getState = vi.fn(async () =>
        waitingOn(afterStop),
      );
      async function* chunks() {
        yield modelChunk({ content: "Hel" });
        agent.abortRun();
        yield modelChunk({ content: "lo" });
      }
      useStream(agent, chunks, waitingOn(approve));

      endings[label] = (await run(agent))
        .filter((e) =>
          [EventType.CUSTOM, EventType.RUN_FINISHED].includes(e.type),
        )
        .map((e: any) =>
          e.type === EventType.CUSTOM
            ? `${e.name} ${e.value}`
            : [e.type, e.outcome?.type].filter(Boolean).join(" "),
        );
      expectSettled(agent);
    }

    expect(endings).toEqual({
      "the answered interrupt": ["RUN_FINISHED cancelled"],
      "a new interrupt from the same node": [
        "on_interrupt Again?",
        EventType.RUN_FINISHED,
      ],
    });
  });

  it("does not carry reasoning a failed run left open into the next run", async () => {
    const agent = createAgent(cancelSpy());
    async function* failing() {
      yield modelChunk({
        content: [{ type: "thinking", thinking: "Hmm", index: 0 }],
      });
      yield { event: "error", data: { message: "model failed" } } as never;
    }
    useStream(agent, failing);
    await agent.runAgent({ runId: "client-run-failed" });

    async function* chunks() {
      yield modelChunk({ content: "Hi" });
      yield modelEnd();
    }
    useStream(agent, chunks);

    const events = await run(agent);

    expect(events.map((e) => e.type)).not.toContain(EventType.REASONING_END);
    expect(events.at(-1)?.type).toBe(EventType.RUN_FINISHED);
  });

  it("fails a run whose stream ends with something still open", async () => {
    const thinking = () =>
      modelChunk({
        content: [{ type: "thinking", thinking: "Hmm", index: 0 }],
      });
    const endings: Record<string, string> = {};
    for (const [open, chunks] of [
      ["nothing", [modelChunk({ content: "" })]],
      ["text", [modelChunk({ content: "Hel" })]],
      [
        "a tool call",
        [
          modelChunk({
            tool_call_chunks: [
              { id: "call-1", name: "search", args: '{"q":', index: 0 },
            ],
          }),
        ],
      ],
      ["reasoning", [thinking()]],
      ["reasoning that ended its model call", [thinking(), modelEnd()]],
    ] as const) {
      const agent = createAgent(cancelSpy());
      async function* stream() {
        yield* chunks;
      }
      useStream(agent, stream);

      const last = (await run(agent)).at(-1) as any;
      endings[open] = [last.type, last.message].filter(Boolean).join(" ");
      expectSettled(agent);
    }

    const cut = "RUN_ERROR LangGraph run stream ended before the run finished";
    expect(endings).toEqual({
      nothing: "RUN_FINISHED",
      text: cut,
      "a tool call": cut,
      reasoning: cut,
      "reasoning that ended its model call": "RUN_FINISHED",
    });
  });
});

describe("the run stream's end event", () => {
  const end = (status: string) =>
    ({ event: "end", data: { run_id: SERVER_RUN_ID, status } }) as never;
  const error = (name: string) =>
    ({ event: "error", data: { error: name, message: "boom" } }) as never;

  it("tells a finished run from a failed or a stopped one", async () => {
    const endings: Record<string, string[]> = {};
    for (const [label, tail] of [
      ["end success", [modelEnd(), end("success")]],
      [
        "a gap mid-message, then end success",
        [{ event: "gap", data: {} }, end("success")],
      ],
      ["end error", [modelEnd(), end("error")]],
      ["end timeout", [modelEnd(), end("timeout")]],
      ["end without data", [modelEnd(), { event: "end", data: null }]],
      ["no end", [modelEnd()]],
      ["end interrupted", [end("interrupted")]],
      ["end rollback", [end("rollback")]],
      [
        "UserInterrupt, end interrupted",
        [error("UserInterrupt"), end("interrupted")],
      ],
      ["UserInterrupt, no end", [error("UserInterrupt")]],
      ["UserRollback, no end", [error("UserRollback")]],
      ["ValueError, end error", [error("ValueError"), end("error")]],
    ] as const) {
      const agent = createAgent(cancelSpy());
      async function* chunks() {
        yield modelChunk({ content: "Hel" });
        yield* tail as readonly EventsStreamEvent[];
      }
      useStream(agent, chunks);

      endings[label] = (await run(agent))
        .filter((e) =>
          [
            EventType.TEXT_MESSAGE_END,
            EventType.RUN_FINISHED,
            EventType.RUN_ERROR,
          ].includes(e.type),
        )
        .map((e: any) => [e.type, e.outcome?.type].filter(Boolean).join(" "));
      expectSettled(agent);
    }

    const finished = [EventType.TEXT_MESSAGE_END, EventType.RUN_FINISHED];
    const failed = [EventType.TEXT_MESSAGE_END, EventType.RUN_ERROR];
    const stopped = [EventType.TEXT_MESSAGE_END, "RUN_FINISHED cancelled"];
    expect(endings).toEqual({
      "end success": finished,
      "a gap mid-message, then end success": finished,
      "end error": failed,
      "end timeout": failed,
      "end without data": finished,
      "no end": finished,
      "end interrupted": stopped,
      "end rollback": stopped,
      "UserInterrupt, end interrupted": stopped,
      "UserInterrupt, no end": stopped,
      "UserRollback, no end": stopped,
      "ValueError, end error": [EventType.RUN_ERROR],
    });
  });

  it("finishes a run whose end reports success before a stop lands", async () => {
    const cancel = cancelSpy();
    const agent = createAgent(cancel);
    async function* chunks() {
      yield modelChunk({ content: "Hel" });
      yield modelEnd();
      yield end("success");
      agent.abortRun();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    useStream(agent, chunks);

    const events = await run(agent);

    expect(cancel.accepted).toEqual([SERVER_RUN_ID]);
    expect(events.at(-1)?.type).toBe(EventType.RUN_FINISHED);
    expect(events.at(-1)).not.toHaveProperty("outcome");
    expectSettled(agent);
  });

  it("finishes a run whose end reports success after a stop was accepted", async () => {
    const cancel = cancelSpy();
    const agent = createAgent(cancel);
    async function* chunks() {
      yield modelChunk({ content: "Hel" });
      yield modelEnd();
      agent.abortRun();
      await new Promise((resolve) => setTimeout(resolve, 0));
      yield end("success");
    }
    useStream(agent, chunks);

    const events = await run(agent);

    expect(cancel.accepted).toEqual([SERVER_RUN_ID]);
    expect(events.at(-1)?.type).toBe(EventType.RUN_FINISHED);
    expect(events.at(-1)).not.toHaveProperty("outcome");
    expectSettled(agent);
  });

  it("finishes a run as succeeded when a late cancel returns 204 with no end event but runs.get reports success", async () => {
    const cancel = cancelSpy();
    const getRun = vi.fn(async () => ({ status: "success" }));
    const client = {
      runs: { cancel, get: getRun },
      threads: { getState: vi.fn(async () => threadState()) },
    };
    const agent = new LangGraphAgent({
      deploymentUrl: "http://localhost:2024",
      graphId: "test-graph",
      client: client as never,
    });
    agent.assistant = TEST_ASSISTANT;
    agent.threadId = THREAD_ID;

    async function* chunks() {
      yield modelChunk({ content: "Hel" });
      yield modelEnd();
      agent.abortRun();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    useStream(agent, chunks);

    const events = await run(agent);

    expect(cancel.accepted).toEqual([SERVER_RUN_ID]);
    expect(getRun).toHaveBeenCalledWith(THREAD_ID, SERVER_RUN_ID);
    expect(getRun).toHaveBeenCalledTimes(1);
    expect(client.threads.getState).toHaveBeenCalledTimes(1);
    expect(events.at(-1)?.type).toBe(EventType.RUN_FINISHED);
    expect(events.at(-1)).not.toHaveProperty("outcome");
    expectSettled(agent);
  });

  it("uses the completed run's checkpoint after a successor starts", async () => {
    const agent = createAgent(cancelSpy(), async () => ({ status: "success" }));
    agent.emitInterruptOutcome = true;
    const getHistory = vi.fn().mockResolvedValue([
      {
        ...threadState(),
        metadata: { run_id: SERVER_RUN_ID },
        values: { messages: [{ type: "ai", id: "msg-1", content: "Hello" }] },
      },
    ]);
    Object.assign(agent.client.threads, {
      getState: vi.fn().mockResolvedValue({
        ...threadState(),
        metadata: { run_id: "successor" },
        tasks: [{ interrupts: [{ id: "next", value: "Proceed?" }] }],
      }),
      getHistory,
    });
    async function* chunks() {
      yield modelChunk({ content: "Hello" });
      yield modelEnd();
      agent.abortRun();
    }
    useStream(agent, chunks);

    const events = await run(agent);

    expect(getHistory).toHaveBeenCalledWith(THREAD_ID, {
      limit: 1,
      metadata: { run_id: SERVER_RUN_ID },
    });
    expect(events.at(-2)).toMatchObject({
      type: EventType.MESSAGES_SNAPSHOT,
      messages: [{ content: "Hello" }],
    });
    expect(events.at(-1)?.type).toBe(EventType.RUN_FINISHED);
    expect(events.at(-1)).not.toHaveProperty("outcome");
    expectSettled(agent);
  });

  it("keeps outcome cancelled when a late cancel returns 204 with no end event and runs.get reports interrupted", async () => {
    const cancel = cancelSpy();
    const getRun = vi.fn(async () => ({ status: "interrupted" }));
    const client = {
      runs: { cancel, get: getRun },
      threads: { getState: vi.fn(async () => threadState()) },
    };
    const agent = new LangGraphAgent({
      deploymentUrl: "http://localhost:2024",
      graphId: "test-graph",
      client: client as never,
    });
    agent.assistant = TEST_ASSISTANT;
    agent.threadId = THREAD_ID;

    async function* chunks() {
      yield modelChunk({ content: "Hel" });
      yield modelEnd();
      agent.abortRun();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    useStream(agent, chunks);

    const events = await run(agent);

    expect(cancel.accepted).toEqual([SERVER_RUN_ID]);
    expect(getRun).toHaveBeenCalledWith(THREAD_ID, SERVER_RUN_ID);
    expect(events.at(-1)?.type).toBe(EventType.RUN_FINISHED);
    expect(events.at(-1)).toHaveProperty("outcome", { type: "cancelled" });
    expectSettled(agent);
  });

  it("closes an open message and finishes normally when a mid-message stop is reconciled as success", async () => {
    const cancel = cancelSpy();
    const getRun = vi.fn(async () => ({ status: "success" }));
    const agent = createAgent(cancel, getRun);
    async function* chunks() {
      yield modelChunk({ content: "Hel" });
      agent.abortRun();
      await new Promise((resolve) => setTimeout(resolve, 0));
      yield modelChunk({ content: "lo" });
    }
    useStream(agent, chunks);

    const events = await run(agent);

    expect(cancel.accepted).toEqual([SERVER_RUN_ID]);
    expect(getRun).toHaveBeenCalledWith(THREAD_ID, SERVER_RUN_ID);
    const types = events.map((event) => event.type);
    expect(types).toContain(EventType.TEXT_MESSAGE_END);
    expect(types.indexOf(EventType.TEXT_MESSAGE_END)).toBeLessThan(
      types.lastIndexOf(EventType.RUN_FINISHED),
    );
    expect(types).not.toContain(EventType.RUN_ERROR);
    expect(events.at(-1)?.type).toBe(EventType.RUN_FINISHED);
    expect(events.at(-1)).not.toHaveProperty("outcome");
    expectSettled(agent);
  });

  it("looks up the run when an accepted cancel is followed by an end event with no status", async () => {
    const endings: Record<string, string> = {};
    for (const [label, data] of [
      ["null", null],
      ["an empty object", {}],
    ] as const) {
      const cancel = cancelSpy();
      const getRun = vi.fn(async () => ({ status: "interrupted" }));
      const agent = createAgent(cancel, getRun);
      async function* chunks() {
        yield modelChunk({ content: "Hel" });
        yield modelEnd();
        agent.abortRun();
        await new Promise((resolve) => setTimeout(resolve, 0));
        yield { event: "end", data } as never;
      }
      useStream(agent, chunks);

      const last = (await run(agent)).at(-1) as {
        type: string;
        outcome?: { type?: string };
      };
      endings[label] = [last.type, last.outcome?.type]
        .filter(Boolean)
        .join(" ");
      expect(getRun).toHaveBeenCalledTimes(1);
      expect(getRun).toHaveBeenCalledWith(THREAD_ID, SERVER_RUN_ID);
      expectSettled(agent);
    }

    expect(endings).toEqual({
      null: "RUN_FINISHED cancelled",
      "an empty object": "RUN_FINISHED cancelled",
    });
  });

  it("keeps the accepted stop when the status arrives after the deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    const cancel = cancelSpy();
    const getRun = vi.fn(
      () =>
        new Promise<{ status: string }>((resolve) => {
          setTimeout(() => resolve({ status: "success" }), 10_000);
        }),
    );
    const agent = createAgent(cancel, getRun);
    async function* chunks() {
      yield modelChunk({ content: "Hel" });
      yield modelEnd();
      agent.abortRun();
    }
    useStream(agent, chunks);

    const pending = run(agent);
    await vi.runAllTimersAsync();
    const events = await pending;

    expect(getRun).toHaveBeenCalledWith(THREAD_ID, SERVER_RUN_ID);
    expect(events.at(-1)).toMatchObject({
      type: EventType.RUN_FINISHED,
      outcome: { type: "cancelled" },
    });
    expectSettled(agent);
  });

  it("keeps outcome cancelled when the late cancel status lookup rejects", async () => {
    const cancel = cancelSpy();
    const getRun = vi.fn(async () => {
      throw new Error("Status unavailable");
    });
    const agent = createAgent(cancel, getRun);
    async function* chunks() {
      yield modelChunk({ content: "Hel" });
      yield modelEnd();
      agent.abortRun();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    useStream(agent, chunks);

    const events = await run(agent);

    expect(getRun).toHaveBeenCalledWith(THREAD_ID, SERVER_RUN_ID);
    expect(events.at(-1)).toMatchObject({
      type: EventType.RUN_FINISHED,
      outcome: { type: "cancelled" },
    });
    expect(events.map((event) => event.type)).not.toContain(
      EventType.RUN_ERROR,
    );
    expectSettled(agent);
  });

  it("stops a run detached while the late cancel status lookup is in flight", async () => {
    const cancel = cancelSpy();
    let deliverStatus: (value: { status: string }) => void = () => {};
    const getRun = vi.fn(
      () =>
        new Promise<{ status: string }>((resolve) => {
          deliverStatus = resolve;
        }),
    );
    const agent = createAgent(cancel, getRun);
    async function* chunks() {
      yield modelChunk({ content: "Hel" });
      yield modelEnd();
      agent.abortRun();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    useStream(agent, chunks);

    const pending = agent.runAgent({ runId: CLIENT_RUN_ID });
    await vi.waitFor(() => {
      expect(getRun).toHaveBeenCalledWith(THREAD_ID, SERVER_RUN_ID);
    });
    const detach = agent.detachActiveRun();
    deliverStatus({ status: "success" });
    await Promise.all([detach, pending]);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(agent.client.threads.getState).not.toHaveBeenCalled();
    expectSettled(agent);
  });

  it("sends the next run's stop when the previous run's cancel response arrives late", async () => {
    const cancel = cancelSpy();
    let deliverLateResponse = () => {};
    cancel.mockImplementationOnce(async (_threadId, runId) => {
      await new Promise<void>((resolve) => {
        deliverLateResponse = () => resolve();
      });
      cancel.accepted.push(runId);
    });
    const agent = createAgent(cancel);
    async function* firstRun() {
      yield eventChunk({ langgraph_node: "agent", run_id: SERVER_RUN_ID });
      agent.abortRun();
      yield end("interrupted");
    }
    useStream(agent, firstRun);
    await agent.runAgent({ runId: CLIENT_RUN_ID });

    expect(cancel.accepted).toEqual([]);

    async function* nextRun() {
      yield eventChunk({ langgraph_node: "agent", run_id: SERVER_RUN_ID });
      deliverLateResponse();
      await new Promise((resolve) => setTimeout(resolve, 0));
      agent.abortRun();
      await new Promise((resolve) => setTimeout(resolve, 0));
      yield eventChunk({ langgraph_node: "agent", run_id: SERVER_RUN_ID });
    }
    useStream(agent, nextRun);
    await agent.runAgent({ runId: "client-run-2" });

    expect(cancel.accepted).toEqual([SERVER_RUN_ID, SERVER_RUN_ID]);
    expectSettled(agent);
  });
});
