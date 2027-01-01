import { convertAGUIMessagesToMastra } from "../utils";
import { describe, expect, it } from "vitest";
import {
  EventType,
  type BaseEvent,
  type Message,
  type RunFinishedEvent,
} from "@ag-ui/client";
import {
  collectEvents,
  makeInput,
  makeLocalMastraAgent,
  makeRemoteMastraAgent,
  runThroughClient,
} from "./helpers";
import {
  FIRST_TURN,
  PATHS,
  attributed,
  capture,
  ofType,
  verified,
} from "./subagent-helpers";

const MASTRA_RUN_ID = "mastra-run-1";
const TURN_ID = "mastra-turn-1";
const CALL_ID = "call_0";

const chunk = (type: string, payload: Record<string, unknown>) => ({
  type,
  runId: MASTRA_RUN_ID,
  from: "AGENT",
  payload,
});

function weatherCall(city: string) {
  const toolName = "get_weather";
  return [
    chunk("tool-call-input-streaming-start", { toolCallId: CALL_ID, toolName }),
    chunk("tool-call-delta", {
      toolCallId: CALL_ID,
      argsTextDelta: JSON.stringify({ city }),
    }),
    chunk("tool-call-input-streaming-end", { toolCallId: CALL_ID }),
    chunk("tool-call", { toolCallId: CALL_ID, toolName, args: { city } }),
    chunk("tool-result", {
      toolCallId: CALL_ID,
      toolName,
      args: { city },
      result: { city, tempC: 21 },
    }),
  ];
}

const stepBoundary = [
  chunk("step-finish", {
    messageId: TURN_ID,
    stepResult: { reason: "tool-calls", isContinued: true },
  }),
  chunk("step-start", {
    messageId: TURN_ID,
    request: { body: {} },
    warnings: [],
  }),
];

const finish = [
  chunk("step-finish", {
    messageId: TURN_ID,
    stepResult: { reason: "stop", isContinued: false },
  }),
  chunk("finish", {
    messageId: TURN_ID,
    stepResult: { reason: "stop", isContinued: false },
  }),
];

const toolCallEvents = (events: BaseEvent[]) =>
  events
    .filter((e) => e.type.startsWith("TOOL_CALL_"))
    .map((e: any) =>
      [e.type, e.toolCallId, e.toolCallName ?? e.delta]
        .filter((part) => part !== undefined)
        .join(" "),
    );

const ARGS = { to: "a@example.com" };
const resume = [
  {
    interruptId: `mastra-approval::${MASTRA_RUN_ID}::${CALL_ID}`,
    status: "resolved" as const,
    payload: { approved: true },
  },
];
const userTurn: Message = {
  id: "user-1",
  role: "user",
  content: "Email a@example.com, then check the weather.",
};
const historyWithCall: Message[] = [
  userTurn,
  {
    id: TURN_ID,
    role: "assistant",
    content: "",
    toolCalls: [
      {
        id: CALL_ID,
        type: "function",
        function: { name: "send_email", arguments: JSON.stringify(ARGS) },
      },
    ],
  },
];
const resumeChunks = [
  chunk("tool-result", {
    toolCallId: CALL_ID,
    toolName: "send_email",
    args: ARGS,
    result: { sent: true },
  }),
  ...stepBoundary,
  ...weatherCall("Paris"),
  ...finish,
];
function freshId(events: BaseEvent[]): string {
  const id = ofType(events, EventType.TOOL_CALL_START).at(-1).toolCallId;
  expect(id).toEqual(expect.any(String));
  expect(id).not.toBe(CALL_ID);
  return id;
}

const weather = (id: string) => [
  `TOOL_CALL_START ${id} get_weather`,
  `TOOL_CALL_ARGS ${id} ${JSON.stringify({ city: "Paris" })}`,
  `TOOL_CALL_END ${id}`,
  `TOOL_CALL_RESULT ${id}`,
];

describe.each([
  ["local", makeLocalMastraAgent],
  ["remote", makeRemoteMastraAgent],
] as const)("%s: a tool-call id reused within one run", (_kind, makeAgent) => {
  describe.each([false, true])("streamServerToolCalls=%s", (enabled) => {
    it("opens the second call before its arguments", async () => {
      const agent = makeAgent({
        streamServerToolCalls: enabled,
        streamChunks: [
          ...weatherCall("Paris"),
          ...stepBoundary,
          ...weatherCall("Rome"),
          ...finish,
        ],
      });

      const events = await collectEvents(agent, makeInput());

      const call = (city: string, id: string) => [
        `TOOL_CALL_START ${id} get_weather`,
        `TOOL_CALL_ARGS ${id} ${JSON.stringify({ city })}`,
        `TOOL_CALL_END ${id}`,
        `TOOL_CALL_RESULT ${id}`,
      ];
      expect(toolCallEvents(events)).toEqual([
        ...call("Paris", CALL_ID),
        ...call("Rome", freshId(events)),
      ]);
      await expect(verified(events)).resolves.toBeDefined();
    });

    it("keeps both calls and their results in client history", async () => {
      const agent = makeAgent({ resumeChunks, streamServerToolCalls: enabled });
      const messages = await runThroughClient(agent, historyWithCall, {
        runId: "resume",
        resume,
      });
      const result = messages.at(-1);
      if (result?.role !== "tool") throw new Error("Missing weather result");
      const id = result.toolCallId;
      expect(id).not.toBe(CALL_ID);
      const results = messages.filter((m) => m.role === "tool");
      expect(convertAGUIMessagesToMastra(results, messages)).toMatchObject([
        { content: [{ toolCallId: CALL_ID, toolName: "send_email" }] },
        { content: [{ toolCallId: id, toolName: "get_weather" }] },
      ]);
      expect(messages.slice(1)).toMatchObject([
        {
          role: "assistant",
          toolCalls: [
            {
              id: CALL_ID,
              function: { name: "send_email", arguments: JSON.stringify(ARGS) },
            },
            {
              id,
              function: {
                name: "get_weather",
                arguments: JSON.stringify({ city: "Paris" }),
              },
            },
          ],
        },
        {
          role: "tool",
          toolCallId: CALL_ID,
          content: JSON.stringify({ sent: true }),
        },
        {
          role: "tool",
          toolCallId: id,
          content: JSON.stringify({ city: "Paris", tempC: 21 }),
        },
      ]);
    });

    it("opens the new call when the client already holds the resumed one", async () => {
      const agent = makeAgent({ resumeChunks, streamServerToolCalls: enabled });

      const events = await collectEvents(
        agent,
        makeInput({ messages: historyWithCall, resume }),
      );

      expect(toolCallEvents(events)).toEqual([
        `TOOL_CALL_RESULT ${CALL_ID}`,
        ...weather(freshId(events)),
      ]);
      await expect(verified(events)).resolves.toBeDefined();
    });

    it("opens the new call after replaying the resumed one", async () => {
      const agent = makeAgent({ resumeChunks, streamServerToolCalls: enabled });

      const events = await collectEvents(
        agent,
        makeInput({ messages: [userTurn], resume }),
      );

      expect(toolCallEvents(events)).toEqual([
        `TOOL_CALL_START ${CALL_ID} send_email`,
        `TOOL_CALL_ARGS ${CALL_ID} ${JSON.stringify(ARGS)}`,
        `TOOL_CALL_END ${CALL_ID}`,
        `TOOL_CALL_RESULT ${CALL_ID}`,
        ...weather(freshId(events)),
      ]);
      await expect(verified(events)).resolves.toBeDefined();
    });

    it("resumes a reused approval under the same public ID", async () => {
      const call = { toolCallId: CALL_ID, toolName: "send_email", args: ARGS };
      const agent = makeAgent({
        streamServerToolCalls: enabled,
        streamChunks: [
          ...weatherCall("Paris"),
          ...stepBoundary,
          chunk("tool-call-input-streaming-start", call),
          chunk("tool-call", call),
          chunk("tool-call-approval", call),
        ],
        resumeChunks: [resumeChunks[0], ...finish],
      });
      const events = await collectEvents(agent, makeInput());
      await verified(events);
      const pausedOpts = (agent.agent as any).lastStreamOpts;
      const [interrupt] = ofType(events, EventType.RUN_FINISHED)[0].outcome
        .interrupts;
      const id = interrupt.toolCallId;
      expect(id).not.toBe(CALL_ID);
      if (enabled) expect(freshId(events)).toBe(id);
      const approval = [
        {
          interruptId: interrupt.id,
          status: "resolved" as const,
          payload: { approved: true },
        },
      ];
      const resumed = await collectEvents(
        agent,
        makeInput({ messages: [userTurn], resume: approval }),
      );
      await verified(resumed);
      expect(toolCallEvents(resumed)).toEqual([
        `TOOL_CALL_START ${id} send_email`,
        `TOOL_CALL_ARGS ${id} ${JSON.stringify(ARGS)}`,
        `TOOL_CALL_END ${id}`,
        `TOOL_CALL_RESULT ${id}`,
      ]);
      // Another handle on the same agent: it finds the run paused above.
      const other = makeAgent({
        resumeChunks: [resumeChunks[0], ...finish],
        streamServerToolCalls: enabled,
      });
      Object.assign(other.agent, { lastStreamOpts: pausedOpts });
      const carried = await collectEvents(
        other,
        makeInput({
          messages: [
            userTurn,
            {
              id: TURN_ID,
              role: "assistant",
              toolCalls: [
                {
                  id,
                  type: "function",
                  function: {
                    name: "send_email",
                    arguments: JSON.stringify(ARGS),
                  },
                },
              ],
            },
          ],
          resume: approval,
        }),
      );
      expect(toolCallEvents(carried)).toEqual([`TOOL_CALL_RESULT ${id}`]);
      await verified(carried);
    });

    it.each([true, false])(
      "keeps both weather calls across approval (parallel=%s)",
      async (parallel) => {
        const email = {
          toolCallId: "call_1",
          toolName: "send_email",
          args: ARGS,
        };
        const rome = weatherCall("Rome");
        const agent = makeAgent({
          streamServerToolCalls: enabled,
          streamChunks: [
            ...weatherCall("Paris"),
            ...stepBoundary,
            chunk("tool-call", email),
            ...(parallel ? rome.slice(0, -1) : []),
            chunk("tool-call-approval", email),
          ],
          resumeChunks: [
            chunk("tool-result", { ...email, result: { sent: true } }),
            ...(parallel ? rome.slice(-1) : [...stepBoundary, ...rome]),
            ...finish,
          ],
        });
        await agent.runAgent({ runId: "first" });
        await agent.runAgent({
          runId: "second",
          resume: [
            { ...resume[0], interruptId: agent.pendingInterrupts[0].id },
          ],
        });
        const calls = agent.messages
          .flatMap((m) => (m.role === "assistant" ? (m.toolCalls ?? []) : []))
          .filter((c) => c.function.name === "get_weather");
        expect(calls).toHaveLength(2);
        expect(calls[1].id).not.toBe(calls[0].id);
        const result = agent.messages.find(
          (m) =>
            m.role === "tool" &&
            m.content === JSON.stringify({ city: "Rome", tempC: 21 }),
        );
        expect(result).toMatchObject({ toolCallId: calls[1].id });
      },
    );

    it.each(["%", "%5B1%5D", "%5B%5B%22call_0%22%5D%5D"])(
      "rejects an interrupt with unreadable call IDs (%s)",
      async (encoded) => {
        const agent = makeAgent({ resumeChunks });
        const interruptId = `mastra-reused::${encoded}::${resume[0].interruptId}`;
        await expect(
          collectEvents(
            agent,
            makeInput({ resume: [{ ...resume[0], interruptId }] }),
          ),
        ).rejects.toThrow("unreadable tool call ids");
      },
    );

    it.each([false, true])(
      "tracks the frontend call separately (answered=%s)",
      async (answered) => {
        const toolName = "show_chart";
        const agent = makeAgent({
          streamServerToolCalls: enabled,
          streamChunks: [
            ...weatherCall("Paris"),
            ...stepBoundary,
            chunk("tool-call-input-streaming-start", {
              toolCallId: CALL_ID,
              toolName,
            }),
            chunk("tool-call-delta", {
              toolCallId: CALL_ID,
              argsTextDelta: "{}",
            }),
            chunk("tool-call-input-streaming-end", { toolCallId: CALL_ID }),
            chunk("tool-call", { toolCallId: CALL_ID, toolName, args: {} }),
            ...(answered
              ? [
                  chunk("tool-result", {
                    toolCallId: CALL_ID,
                    toolName,
                    args: {},
                    result: "rendered",
                  }),
                ]
              : []),
            ...finish,
          ],
        });

        const tools = [
          {
            name: toolName,
            description: "Render a chart",
            parameters: { type: "object", properties: {} },
          },
        ];
        const events = await collectEvents(agent, makeInput({ tools }));

        const id = freshId(events);
        expect(toolCallEvents(events)).toEqual([
          `TOOL_CALL_START ${CALL_ID} get_weather`,
          `TOOL_CALL_ARGS ${CALL_ID} ${JSON.stringify({ city: "Paris" })}`,
          `TOOL_CALL_END ${CALL_ID}`,
          `TOOL_CALL_RESULT ${CALL_ID}`,
          `TOOL_CALL_START ${id} ${toolName}`,
          `TOOL_CALL_ARGS ${id} {}`,
          `TOOL_CALL_END ${id}`,
          ...(answered ? [`TOOL_CALL_RESULT ${id}`] : []),
        ]);

        const last = events.at(-1) as RunFinishedEvent;
        expect(last.type).toBe(EventType.RUN_FINISHED);
        expect(last.outcome).toEqual(
          answered ? undefined : { type: "success", pendingToolCallIds: [id] },
        );
        await expect(verified(events)).resolves.toBeDefined();
        let pending: string[] | undefined;
        let chartId: string | undefined;
        await agent.runAgent(
          { tools },
          {
            onToolCallStartEvent: ({ event }) => {
              if (event.toolCallName === toolName) chartId = event.toolCallId;
            },
            onRunFinishedEvent: (params) => {
              if (params.outcome === "success")
                pending = params.pendingToolCallIds;
            },
          },
        );
        expect(chartId).toEqual(expect.any(String));
        expect(chartId).not.toBe(CALL_ID);
        expect(pending).toEqual(answered ? [] : [chartId]);
      },
    );
  });
});

const background = {
  toolCallId: CALL_ID,
  toolName: "deep_research",
  args: { topic: "Rome" },
};
const inBackground = (deltas: boolean, last: Record<string, unknown>) => [
  ...(deltas
    ? [
        chunk("tool-call-input-streaming-start", background),
        chunk("tool-call-delta", {
          ...background,
          argsTextDelta: JSON.stringify(background.args),
        }),
        chunk("tool-call-input-streaming-end", background),
      ]
    : []),
  chunk("tool-call", background),
  chunk("background-task-started", { ...background, taskId: "task-1" }),
  last,
];

describe.each([
  ["local", makeLocalMastraAgent],
  ["remote", makeRemoteMastraAgent],
] as const)("%s: a backgrounded call's ID used again", (_kind, makeAgent) => {
  const outcomes = [
    ["accepted", "tool-result", { result: "Running in the background" }],
    ["refused", "tool-error", { error: "No worker" }],
  ] as const;

  it.each(
    outcomes.flatMap((outcome) =>
      [true, false].map((deltas) => [...outcome, deltas] as const),
    ),
  )(
    "opens the next call (%s by %s, %o, next call streamed=%s)",
    async (_outcome, type, payload, deltas) => {
      const next = weatherCall("Paris");
      const agent = makeAgent({
        streamServerToolCalls: true,
        streamChunks: [
          ...inBackground(true, chunk(type, { ...background, ...payload })),
          ...stepBoundary,
          ...(deltas ? next : next.slice(-2)),
          ...finish,
        ],
      });

      const events = await collectEvents(agent, makeInput());

      expect(toolCallEvents(events)).toEqual([
        `TOOL_CALL_START ${CALL_ID} deep_research`,
        `TOOL_CALL_ARGS ${CALL_ID} ${JSON.stringify(background.args)}`,
        `TOOL_CALL_END ${CALL_ID}`,
        `TOOL_CALL_RESULT ${CALL_ID}`,
        ...weather(freshId(events)),
      ]);
      const contents = ofType(events, EventType.TOOL_CALL_RESULT).map(
        (e) => e.content,
      );
      expect(contents).toEqual([
        "The tool call ended without a result.",
        JSON.stringify({ city: "Paris", tempC: 21 }),
      ]);
      await verified(events);
    },
  );

  it("does not answer a background call the client never saw", async () => {
    const agent = makeAgent({
      streamServerToolCalls: true,
      streamChunks: [
        ...inBackground(false, chunk("tool-result", background)),
        ...stepBoundary,
        ...weatherCall("Paris"),
        ...finish,
      ],
    });
    const events = await collectEvents(agent, makeInput());
    expect(toolCallEvents(events)).toEqual(weather(CALL_ID));
    await verified(events);
  });
});

it("resumes a reused approval on an agent without a Mastra instance", async () => {
  const call = { toolCallId: CALL_ID, toolName: "send_email", args: ARGS };
  const agent = makeLocalMastraAgent({
    streamChunks: [
      ...weatherCall("Paris"),
      ...stepBoundary,
      chunk("tool-call", call),
      chunk("tool-call-approval", call),
    ],
    resumeChunks: [resumeChunks[0], ...finish],
  });
  Object.assign(agent.agent, { getMastraInstance: undefined });
  await agent.runAgent({ runId: "first" });
  const [interrupt] = agent.pendingInterrupts;
  expect(interrupt.toolCallId).not.toBe(CALL_ID);
  await agent.runAgent({
    runId: "second",
    resume: [{ ...resume[0], interruptId: interrupt.id }],
  });
  expect(agent.messages.at(-1)).toMatchObject({
    role: "tool",
    toolCallId: interrupt.toolCallId,
    content: JSON.stringify({ sent: true }),
  });
});

describe.each(PATHS)("an attributed delegation (%s)", (_kind, make) => {
  it("keeps the ID of a parent call that matches a sub-agent's", async () => {
    const chunks = capture("a-single");
    const id = chunks.find((c) => c.payload?.output?.type === "tool-call")
      .payload.output.payload.toolCallId;
    const own = weatherCall("Paris").map((c) => ({
      ...c,
      payload: { ...c.payload, toolCallId: id },
    }));
    const end = chunks.map((c) => c.type).lastIndexOf("step-finish");
    chunks.splice(end, 0, ...own);
    const events = await collectEvents(
      make(chunks, attributed).agent,
      FIRST_TURN,
    );
    const parents = events.filter((e: any) => !e.subagentRunId);
    expect(toolCallEvents(parents).slice(-4)).toEqual(weather(id));
    await verified(events);
  });

  it("omits a successful result even if an earlier call with the same ID failed", async () => {
    const chunks = capture("a-single");
    const call = chunks.find((c) => c.payload?.output?.type === "tool-call");
    const index = chunks.findIndex(
      (c) => c.payload?.output?.type === "tool-result",
    );
    const failure = structuredClone(chunks[index]);
    failure.payload.output.type = "tool-error";
    failure.payload.output.payload.error = { message: "lookup failed" };
    chunks.splice(index, 0, failure, call);
    const { agent } = make(chunks, {
      ...attributed,
      subagentToolResults: "omit",
    });
    const events = await collectEvents(agent, FIRST_TURN);
    const [failed, retried] = ofType(events, EventType.TOOL_CALL_RESULT);
    expect(failed.content).toContain("lookup failed");
    expect(retried.toolCallId).not.toBe(failed.toolCallId);
    expect(retried.content).toBe("");
    await verified(events);
  });

  it("omits a result after a hidden call with the same ID failed", async () => {
    const chunks = capture("a-single");
    const at = (type: string) =>
      chunks.findIndex((c) => c.payload?.output?.type === type);
    const hidden = ["tool-call", "tool-result"].map((type) => {
      const copy = structuredClone(chunks[at(type)]);
      copy.payload.output.payload.toolName = "updateWorkingMemory";
      return copy;
    });
    hidden[1].payload.output.type = "tool-error";
    hidden[1].payload.output.payload.error = { message: "memory failed" };
    chunks.splice(at("tool-call-input-streaming-start"), 0, ...hidden);
    const { agent } = make(chunks, {
      ...attributed,
      subagentToolResults: "omit",
    });
    const events = await collectEvents(agent, FIRST_TURN);
    const results = ofType(events, EventType.TOOL_CALL_RESULT).filter(
      (e) => e.subagentRunId,
    );
    expect(results.map((e) => e.content)).toEqual([""]);
    await verified(events);
  });

  it("answers the sub-agent's reused call on the run that resumes it", async () => {
    const chunks = capture("e2-suspend");
    const at = (type: string) =>
      chunks.findIndex((c) => c.payload?.output?.type === type);
    const earlier = structuredClone(
      chunks.slice(at("tool-call-input-streaming-start"), at("tool-call") + 1),
    );
    const answer = structuredClone(
      capture("e2-suspend-resume").find(
        (c) => c.payload?.output?.type === "tool-result",
      ),
    );
    chunks.splice(at("tool-call-input-streaming-start"), 0, ...earlier, answer);
    const paused = make(chunks, attributed);
    const events = await collectEvents(paused.agent, FIRST_TURN);
    await verified(events);
    const started = ofType(events, EventType.TOOL_CALL_START).filter(
      (e) => e.subagentRunId,
    );
    expect(started).toHaveLength(2);
    expect(started[1].toolCallId).not.toBe(started[0].toolCallId);
    const [interrupt] = ofType(events, EventType.RUN_FINISHED)[0].outcome
      .interrupts;

    const { agent, fake } = make([], attributed);
    // Another handle on the same agent: it finds the run paused above.
    Object.assign(fake, { lastStreamOpts: paused.fake.lastStreamOpts });
    fake.resumeChunks = capture("e2-suspend-resume");
    const resumed = await collectEvents(agent, {
      ...FIRST_TURN,
      resume: [
        {
          interruptId: interrupt.id,
          status: "resolved",
          payload: { answer: "yes" },
        },
      ],
    });
    const [result] = ofType(resumed, EventType.TOOL_CALL_RESULT).filter(
      (e) => e.subagentRunId,
    );
    expect(result.toolCallId).toBe(started[1].toolCallId);
  });

  it("answers a backgrounded call that reused a completed call's ID", async () => {
    const chunks = capture("a-single");
    const index = chunks.findIndex(
      (c) => c.payload?.output?.type === "tool-result",
    );
    const wrapper = chunks[index];
    const toolCallId = wrapper.payload.output.payload.toolCallId;
    const toolName = "deep_research";
    const delegated = (type: string, fields: Record<string, unknown>) => ({
      ...wrapper,
      payload: {
        ...wrapper.payload,
        output: {
          ...wrapper.payload.output,
          type,
          payload: { toolCallId, ...fields },
        },
      },
    });
    chunks.splice(
      index + 1,
      0,
      delegated("tool-call-input-streaming-start", { toolName }),
      delegated("tool-call-delta", { argsTextDelta: "{}" }),
      delegated("tool-call-input-streaming-end", {}),
      delegated("tool-call", { toolName, args: {} }),
      delegated("background-task-started", { toolName, taskId: "task-1" }),
      delegated("tool-result", { toolName, result: "Running in background" }),
    );
    const { agent } = make(chunks, {
      ...attributed,
      streamServerToolCalls: true,
    });
    const events = await collectEvents(agent, FIRST_TURN);
    const results = ofType(events, EventType.TOOL_CALL_RESULT).filter(
      (e) => e.subagentRunId,
    );
    expect(results).toHaveLength(2);
    expect(results[1].toolCallId).not.toBe(results[0].toolCallId);
    expect(results[1]).toMatchObject({
      toolCallId: ofType(events, EventType.TOOL_CALL_START)
        .filter((e) => e.subagentRunId)
        .at(-1).toolCallId,
      content: "The tool call ended without a result.",
    });
    const task = ofType(events, EventType.ACTIVITY_SNAPSHOT).find(
      (event) => event.content.taskId === "task-1",
    );
    expect(task?.content.toolCallId).toBe(results[1].toolCallId);
    await verified(events);
  });
});
