/**
 * Regression tests for #2173: on a resume, the TypeScript LangGraph adapter
 * must send `command` with a null `input`.
 *
 * `input` ("start a run with this state") and `command` ("resume the paused
 * run with this value") contradict each other, and some servers (Aegra)
 * reject the pair with HTTP 422. The Python adapter never sends both -- in
 * `prepare_stream` a resume builds `Command(resume=...)` and never calls
 * `get_stream_payload_input` (ag_ui_langgraph/agent.py). These tests pin the
 * same behavior for TypeScript, pin the non-resume paths so the fix does not
 * change what a normal start / continue sends, and pin that a null legacy
 * resume counts as no resume, as in Python (#1743).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { LangGraphAgent } from "../agent";
import { isLegacyCommandResume } from "../interrupts";

function buildAgent(
  opts: { tasks?: any[]; nodeName?: string; history?: any[] } = {},
) {
  const checkpointMessages = [
    { type: "human", id: "h1", content: "schedule a meeting" },
    { type: "ai", id: "ai1", content: "which time?" },
  ];

  const agent = new LangGraphAgent({
    graphId: "test-graph",
    deploymentUrl: "http://localhost:8000",
  });

  (agent as any).activeRun = {
    id: "run-1",
    threadId: "thread-1",
    nodeName: opts.nodeName,
    hasFunctionStreaming: false,
    modelMadeToolCall: false,
  };
  (agent as any).assistant = {
    assistant_id: "asst-1",
    graph_id: "test-graph",
    config: { configurable: {} },
  };

  const streamCalls: any[] = [];
  (agent as any).client = {
    threads: {
      get: vi.fn().mockResolvedValue({ thread_id: "thread-1" }),
      create: vi.fn().mockResolvedValue({ thread_id: "thread-1" }),
      getState: vi.fn().mockResolvedValue({
        values: { messages: checkpointMessages },
        tasks: opts.tasks ?? [],
      }),
      getHistory: vi.fn().mockResolvedValue(opts.history ?? []),
      updateState: vi
        .fn()
        .mockResolvedValue({ checkpoint: { checkpoint_id: "ck-1" } }),
    },
    assistants: {
      search: vi.fn().mockResolvedValue([
        {
          assistant_id: "asst-1",
          graph_id: "test-graph",
          config: { configurable: {} },
        },
      ]),
      getGraph: vi.fn().mockResolvedValue({
        nodes: [{ id: "agent" }, { id: "ask_human" }],
        edges: [{ source: "agent", target: "ask_human" }],
      }),
      getSchemas: vi.fn().mockResolvedValue({
        input_schema: { properties: { messages: {}, tools: {} } },
        output_schema: { properties: { messages: {}, tools: {} } },
      }),
    },
    runs: {
      stream: vi
        .fn()
        .mockImplementation((_t: string, _a: string, payload: any) => {
          streamCalls.push(payload);
          return {
            [Symbol.asyncIterator]() {
              return { next: async () => ({ done: true, value: undefined }) };
            },
          };
        }),
    },
  };

  (agent as any).subscriber = {
    next: vi.fn(),
    error: vi.fn(),
    complete: vi.fn(),
    closed: false,
  };

  return { agent, streamCalls };
}

const STREAM_MODE = ["events", "values", "updates", "messages-tuple"] as const;

const INTERRUPT_TASKS = [
  {
    id: "task-1",
    name: "ask_human",
    interrupts: [{ id: "int-1", value: { question: "which time?" } }],
  },
];

function baseInput() {
  return {
    runId: "run-1",
    threadId: "thread-1",
    messages: [
      { id: "h1", role: "user", content: "schedule a meeting" },
      { id: "ai1", role: "assistant", content: "which time?" },
    ],
    tools: [],
    context: [],
    state: {},
    forwardedProps: {},
  };
}

describe("#2173: a resume sends command with a null input", () => {
  let warn: any;

  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    warn.mockRestore();
  });

  it("sends a null input when resuming via RunAgentInput.resume[]", async () => {
    const { agent, streamCalls } = buildAgent({
      tasks: INTERRUPT_TASKS,
      nodeName: "ask_human",
    });

    await agent.prepareStream(
      {
        ...baseInput(),
        resume: [
          {
            interruptId: "int-1",
            status: "resolved",
            payload: { time: "3pm" },
          },
        ],
      } as any,
      STREAM_MODE as any,
    );

    expect(streamCalls).toHaveLength(1);
    const payload = streamCalls[0];
    expect(payload.command).toBeTruthy();
    expect(payload.command.resume).toEqual({ time: "3pm" });
    expect(payload.input).toBeNull();
  });

  it("sends a null input when resuming via the legacy forwardedProps.command.resume", async () => {
    const { agent, streamCalls } = buildAgent({
      tasks: INTERRUPT_TASKS,
      nodeName: "ask_human",
    });

    await agent.prepareStream(
      {
        ...baseInput(),
        forwardedProps: { command: { resume: { time: "3pm" } } },
      } as any,
      STREAM_MODE as any,
    );

    expect(streamCalls).toHaveLength(1);
    const payload = streamCalls[0];
    expect(payload.command.resume).toEqual({ time: "3pm" });
    expect(payload.input).toBeNull();
  });

  it("still sends input on a normal start (no resume, no resumable node)", async () => {
    const { agent, streamCalls } = buildAgent();

    await agent.prepareStream(baseInput() as any, STREAM_MODE as any);

    expect(streamCalls).toHaveLength(1);
    const payload = streamCalls[0];
    expect(payload.command).toBeUndefined();
    expect(payload.input).toBeTruthy();
    expect(Array.isArray(payload.input.messages)).toBe(true);
    expect(payload.input.messages.length).toBeGreaterThan(0);
  });

  it("still sends a null input on a non-resume continuation", async () => {
    // A continuation is only honored when the thread's own history backs the
    // node name: the latest step came from the graph loop, has moved past
    // `ask_human`, and the step before it had `ask_human` waiting.
    const { agent, streamCalls } = buildAgent({
      nodeName: "ask_human",
      history: [
        { metadata: { source: "loop" }, next: ["agent"] },
        { metadata: { source: "loop" }, next: ["ask_human"] },
      ],
    });

    await agent.prepareStream(baseInput() as any, STREAM_MODE as any);

    expect(streamCalls).toHaveLength(1);
    const payload = streamCalls[0];
    expect(payload.command).toBeUndefined();
    expect(payload.input).toBeNull();
    // A continuation resumes the thread as it stands, so nothing is written
    // ahead of the run either: LangGraph runs the tasks the latest checkpoint
    // already has waiting.
    expect((agent as any).client.threads.updateState).not.toHaveBeenCalled();
  });

  it("treats a null legacy resume as no resume (#1743)", async () => {
    const { agent, streamCalls } = buildAgent();

    await agent.prepareStream(
      {
        ...baseInput(),
        forwardedProps: { command: { resume: null } },
      } as any,
      STREAM_MODE as any,
    );

    expect(streamCalls).toHaveLength(1);
    const payload = streamCalls[0];
    expect(payload.command).toBeUndefined();
    expect(payload.input).not.toBeNull();
    expect(Array.isArray(payload.input.messages)).toBe(true);
    expect(payload.input.messages.length).toBeGreaterThan(0);
    expect(warn).not.toHaveBeenCalledWith(
      expect.stringContaining("forwardedProps.command.resume is deprecated"),
    );
  });

  it("does not resume an open interrupt with a null legacy resume (#1743)", async () => {
    const { agent, streamCalls } = buildAgent({ tasks: INTERRUPT_TASKS });

    await agent.prepareStream(
      {
        ...baseInput(),
        forwardedProps: { command: { resume: null } },
      } as any,
      STREAM_MODE as any,
    );

    // The open interrupt is surfaced again instead of being answered with null.
    expect(streamCalls).toHaveLength(0);
    const events = (agent as any).subscriber.next.mock.calls.map(
      ([event]: [any]) => event,
    );
    const interruptEvent = events.find(
      (event: any) => event.type === "CUSTOM" && event.name === "on_interrupt",
    );
    expect(interruptEvent).toBeDefined();
    expect(JSON.parse(interruptEvent.value)).toEqual({
      question: "which time?",
    });
    expect(events.at(-1).type).toBe("RUN_FINISHED");
    expect((agent as any).subscriber.complete).toHaveBeenCalled();
  });

  it("still treats a falsy non-null legacy resume as a resume", async () => {
    const { agent, streamCalls } = buildAgent({
      tasks: INTERRUPT_TASKS,
      nodeName: "ask_human",
    });

    await agent.prepareStream(
      {
        ...baseInput(),
        forwardedProps: { command: { resume: false } },
      } as any,
      STREAM_MODE as any,
    );

    expect(streamCalls).toHaveLength(1);
    expect(streamCalls[0].command).toEqual({ resume: false });
    expect(streamCalls[0].input).toBeNull();
  });

  it("isLegacyCommandResume agrees that a null resume is no resume", () => {
    const legacy = (resume: unknown) =>
      isLegacyCommandResume({
        ...baseInput(),
        forwardedProps: { command: { resume } },
      } as any);

    expect(legacy(null)).toBe(false);
    expect(legacy(undefined)).toBe(false);
    expect(legacy(false)).toBe(true);
    expect(legacy({ time: "3pm" })).toBe(true);
  });
});
