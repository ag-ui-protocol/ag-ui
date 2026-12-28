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
} from "./helpers";
import { verified } from "./subagent-helpers";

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
    interruptId: `${MASTRA_RUN_ID}::${CALL_ID}`,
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
const weather = [
  `TOOL_CALL_START ${CALL_ID} get_weather`,
  `TOOL_CALL_ARGS ${CALL_ID} ${JSON.stringify({ city: "Paris" })}`,
  `TOOL_CALL_END ${CALL_ID}`,
  `TOOL_CALL_RESULT ${CALL_ID}`,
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

      const call = (city: string) => [
        `TOOL_CALL_START ${CALL_ID} get_weather`,
        `TOOL_CALL_ARGS ${CALL_ID} ${JSON.stringify({ city })}`,
        `TOOL_CALL_END ${CALL_ID}`,
        `TOOL_CALL_RESULT ${CALL_ID}`,
      ];
      expect(toolCallEvents(events)).toEqual([
        ...call("Paris"),
        ...call("Rome"),
      ]);
      await expect(verified(events)).resolves.toBeDefined();
    });
    it("opens the new call when the client already holds the resumed one", async () => {
      const agent = makeAgent({ resumeChunks, streamServerToolCalls: enabled });

      const events = await collectEvents(
        agent,
        makeInput({ messages: historyWithCall, resume }),
      );

      expect(toolCallEvents(events)).toEqual([
        `TOOL_CALL_RESULT ${CALL_ID}`,
        ...weather,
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
        ...weather,
      ]);
      await expect(verified(events)).resolves.toBeDefined();
    });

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

        const events = await collectEvents(
          agent,
          makeInput({
            tools: [
              {
                name: toolName,
                description: "Render a chart",
                parameters: { type: "object", properties: {} },
              },
            ],
          }),
        );

        expect(toolCallEvents(events)).toEqual([
          `TOOL_CALL_START ${CALL_ID} get_weather`,
          `TOOL_CALL_ARGS ${CALL_ID} ${JSON.stringify({ city: "Paris" })}`,
          `TOOL_CALL_END ${CALL_ID}`,
          `TOOL_CALL_RESULT ${CALL_ID}`,
          `TOOL_CALL_START ${CALL_ID} ${toolName}`,
          `TOOL_CALL_ARGS ${CALL_ID} {}`,
          `TOOL_CALL_END ${CALL_ID}`,
          ...(answered ? [`TOOL_CALL_RESULT ${CALL_ID}`] : []),
        ]);

        const last = events.at(-1) as RunFinishedEvent;
        expect(last.type).toBe(EventType.RUN_FINISHED);
        expect(last.outcome).toEqual(
          answered
            ? undefined
            : { type: "success", pendingToolCallIds: [CALL_ID] },
        );
        await expect(verified(events)).resolves.toBeDefined();
      },
    );
  });
});
