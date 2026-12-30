import { randomUUID } from "node:crypto";
import { describe, it, expect, vi } from "vitest";
import { EventType } from "@ag-ui/client";
import type { Interrupt } from "@ag-ui/client";
import { Mastra } from "@mastra/core";
import { Agent } from "@mastra/core/agent";
import { DurableAgent, createDurableAgent } from "@mastra/core/agent/durable";
import { MockMemory } from "@mastra/core/memory";
import { InMemoryStore } from "@mastra/core/storage";
import { MastraLanguageModelV2Mock } from "@mastra/core/test-utils/llm-mock";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { MastraAgent } from "../mastra";
import {
  collectEvents,
  collectRunError,
  expectDeclinedAndCleared,
  makeInput,
} from "./helpers";

// Real round trips of an agent registered on a Mastra instance: it pauses, and
// the emitted interrupt id is sent back unchanged. Only the model is a stand-in.

const USER_TURN = [{ id: "u1", role: "user", content: "File my dinner" }];
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

/** Calls the tool once, then answers in text once it has the result. */
function toolThenTextModel() {
  return new MastraLanguageModelV2Mock({
    doStream: async ({ prompt }: any) => {
      const chunks = prompt.some((m: any) => m.role === "tool")
        ? [
            { type: "text-start", id: "t" },
            { type: "text-delta", id: "t", delta: "Filed." },
            { type: "text-end", id: "t" },
            { type: "finish", usage, finishReason: "stop" },
          ]
        : [
            {
              type: "tool-call",
              toolCallId: "tc-1",
              toolName: "file_expense",
              input: JSON.stringify({ amount: 250 }),
            },
            { type: "finish", usage, finishReason: "tool-calls" },
          ];
      return {
        stream: new ReadableStream({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(chunk);
            controller.close();
          },
        }),
        request: { body: {} },
        response: undefined,
      } as any;
    },
  }) as any;
}

/** The request context an older durable agent keeps for a paused run. */
function storedRequestContext(agent: object, runId: string) {
  const { runRegistryInternal } = agent as {
    runRegistryInternal: {
      get(runId: string): { requestContext?: Map<string, unknown> } | undefined;
    };
  };
  return runRegistryInternal.get(runId)?.requestContext;
}

/**
 * Older @mastra/core versions, such as the locked one, can resume a durable
 * run only through `resume()`, and keep its stream open while it is paused.
 * This gives them the surface newer versions have on every agent; the agent,
 * its workflow and its snapshots stay Mastra's own.
 */
class ResumableDurableAgent extends DurableAgent {
  // @ts-expect-error DurableAgent declares its own stream() result.
  async stream(messages: any, options: any) {
    return endAtPause(await super.stream(messages, options));
  }
  async resumeStream(resumeData: any, { runId, ...options }: any) {
    const stored = storedRequestContext(this, runId);
    for (const [key, value] of options.requestContext.entries()) {
      stored?.set(key, value);
    }
    return endAtPause(await this.resume(runId, resumeData, options)) as any;
  }
  async approveToolCall(options: any) {
    return this.resumeStream({ approved: true }, options);
  }
  async declineToolCall(options: any) {
    return this.resumeStream({ approved: false }, options);
  }
}

function endAtPause({ fullStream }: { fullStream: any }) {
  async function* untilPause() {
    for await (const chunk of fullStream) {
      yield chunk;
      if (/^tool-call-(approval|suspended)$/.test(chunk.type)) return;
    }
  }
  return { fullStream: untilPause() };
}

const resumesDurableRuns = "resume" in Agent.prototype;

function durable(agent: Agent) {
  return resumesDurableRuns
    ? createDurableAgent({ agent })
    : new ResumableDurableAgent({ agent });
}

type AgentType = "durable" | "ordinary";
type Pause = "approval" | "suspend";

/** `suspensions`: how often the tool suspends before it files the expense. */
function setup(type: AgentType, pause: Pause, suspensions = 1) {
  const filed = vi.fn();
  const answers: unknown[] = [];
  const tool = createTool({
    id: "file_expense",
    description: "Files an expense",
    inputSchema: z.object({ amount: z.number() }),
    ...(pause === "approval" ? { requireApproval: true } : {}),
    execute: async (input: any, ctx: any) => {
      if (pause === "suspend") {
        if (ctx.agent.resumeData) answers.push(ctx.agent.resumeData);
        if (answers.length < suspensions) {
          return ctx.agent.suspend({ message: `Question ${answers.length}` });
        }
      }
      filed(input);
      return { filed: true };
    },
  });
  const storage = new InMemoryStore();
  const base = new Agent({
    id: "expense",
    name: "expense",
    instructions: "File expenses.",
    model: toolThenTextModel(),
    tools: { file_expense: tool },
    memory: new MockMemory({ storage }) as any,
  });
  const mastra = new Mastra({
    agents: {
      expense: type === "durable" ? (durable(base) as any) : base,
    },
    storage,
    logger: false,
  });
  const bridge = (resourceId = "resource-1") =>
    new MastraAgent({
      agentId: "expense",
      agent: mastra.getAgent("expense") as any,
      resourceId,
    });
  return { bridge, filed, answers, storage };
}

function interruptOf(events: any[]): Interrupt {
  const finished = events.at(-1);
  expect(finished.type).toBe(EventType.RUN_FINISHED);
  expect(finished.outcome?.interrupts).toHaveLength(1);
  return finished.outcome.interrupts[0];
}

async function pausedOn(agent: MastraAgent) {
  return interruptOf(
    await collectEvents(agent, makeInput({ messages: USER_TURN as any })),
  );
}

function answer(interruptId: string, threadId = "thread-1", payload?: unknown) {
  return makeInput({
    threadId,
    runId: "run-2",
    resume: [
      {
        interruptId,
        status: "resolved",
        payload: payload ?? { approved: true },
      },
    ],
  });
}

function cancel(interruptId: string) {
  return makeInput({
    runId: "run-2",
    resume: [{ interruptId, status: "cancelled" }],
  });
}

function expectFiled(events: any[], filed: ReturnType<typeof vi.fn>) {
  expect(events.at(-1)).toMatchObject({ type: EventType.RUN_FINISHED });
  expect(events.at(-1).outcome).toBeUndefined();
  const results = events.filter((e) => e.type === EventType.TOOL_CALL_RESULT);
  expect(results.map((e) => JSON.parse(e.content))).toEqual([{ filed: true }]);
  expect(filed).toHaveBeenCalledTimes(1);
}

async function expectNotPending(
  agent: MastraAgent,
  input: ReturnType<typeof answer>,
) {
  const { error } = await collectRunError(agent, input);
  expect((error as any).code).toBe("MASTRA_INTERRUPT_NOT_PENDING");
}

/**
 * Runs a cancellation on a mocked clock and returns how many snapshot reads it
 * took. The store shows no snapshot for the first `hiddenForMs`.
 */
async function snapshotReadsOf(
  cancellation: () => Promise<unknown>,
  storage: InMemoryStore,
  hiddenForMs = 0,
) {
  const workflows = (await storage.getStore("workflows"))!;
  const load = workflows.loadWorkflowSnapshot.bind(workflows);
  vi.useFakeTimers();
  const visibleAt = Date.now() + hiddenForMs;
  const reads = vi
    .spyOn(workflows, "loadWorkflowSnapshot")
    .mockImplementation(async (args) =>
      Date.now() < visibleAt ? null : load(args),
    );
  try {
    const pending = cancellation();
    await vi.advanceTimersByTimeAsync(2_000);
    await pending;
    return reads.mock.calls.length;
  } finally {
    reads.mockRestore();
    vi.useRealTimers();
  }
}

/** Twelve looks at the two workflows within the two-second wait. */
const READ_BUDGET = 24;

describe.each(["durable", "ordinary"] as const)(
  "%s agent resume",
  (type) => {
    it("approves with the emitted id", async () => {
      const { bridge, filed } = setup(type, "approval");
      const interrupt = await pausedOn(bridge());
      expect(filed).not.toHaveBeenCalled();

      const events = await collectEvents(bridge(), answer(interrupt.id));

      expectFiled(events, filed);
    });

    it("resumes a suspended tool through a second pause of the call", async () => {
      const { bridge, filed, answers } = setup(type, "suspend", 2);
      const first = await pausedOn(bridge());

      const second = interruptOf(
        await collectEvents(
          bridge(),
          answer(first.id, "thread-1", { note: "one" }),
        ),
      );
      expect(second.toolCallId).toBe(first.toolCallId);
      expect(second.id).not.toBe(first.id);
      expect(filed).not.toHaveBeenCalled();

      await expectNotPending(bridge(), answer(first.id));
      expect(answers).toEqual([{ note: "one" }]);

      const events = await collectEvents(
        bridge(),
        answer(second.id, "thread-1", { note: "two" }),
      );
      expectFiled(events, filed);
      expect(answers).toEqual([{ note: "one" }, { note: "two" }]);
    });

    it("takes one answer, for the pending pause of that thread and resource", async () => {
      const { bridge, filed } = setup(type, "approval");
      const { id } = await pausedOn(bridge());
      const otherPause = id.replace(/[^:]+$/, randomUUID());

      await expectNotPending(bridge(), answer(id, "thread-2"));
      await expectNotPending(bridge("resource-2"), answer(id));
      await expectNotPending(bridge(), answer(otherPause));
      expect(filed).not.toHaveBeenCalled();

      expectFiled(await collectEvents(bridge(), answer(id)), filed);

      await expectNotPending(bridge(), answer(id));
      expect(filed).toHaveBeenCalledTimes(1);
    });

    // An older durable agent streams nothing for a declined call.
    it.skipIf(type === "durable" && !resumesDurableRuns).each([
      ["cancelled", { status: "cancelled" }],
      [
        "cancelled with an approving payload",
        { status: "cancelled", payload: { approved: true } },
      ],
      [
        "resolved with { approved: false }",
        { status: "resolved", payload: { approved: false } },
      ],
    ] as const)("returns one result for a call %s", async (_label, entry) => {
      const { bridge, filed, storage } = setup(type, "approval");
      const { id } = await pausedOn(bridge());

      const events = await collectEvents(
        bridge(),
        makeInput({ runId: "run-2", resume: [{ interruptId: id, ...entry }] }),
      );

      await expectDeclinedAndCleared(events, storage, filed, "tc-1");
      await expectNotPending(bridge(), answer(id));
      expect(filed).not.toHaveBeenCalled();
    });

    it("leaves a cancelled suspension answerable", async () => {
      const { bridge, filed, answers } = setup(type, "suspend");
      const { id } = await pausedOn(bridge());

      const events = await collectEvents(bridge(), cancel(id));
      expect(events.at(-1)?.type).toBe(EventType.RUN_FINISHED);
      expect(answers).toEqual([]);
      expect(filed).not.toHaveBeenCalled();

      const later = answer(id, "thread-1", { note: "later" });
      const resumed = await collectEvents(bridge(), {
        ...later,
        runId: "run-3",
      });
      expectFiled(resumed, filed);
      expect(answers).toEqual([{ note: "later" }]);
    });

    it("bounds the reads for a mismatched snapshot that lands at the end of the wait", async () => {
      const { bridge, filed, storage } = setup(type, "suspend");
      const { id } = await pausedOn(bridge());

      const reads = await snapshotReadsOf(
        () => expectNotPending(bridge("resource-2"), cancel(id)),
        storage,
        1_900,
      );

      expect(reads).toBeLessThanOrEqual(READ_BUDGET);
      expect(filed).not.toHaveBeenCalled();
    });

    it("matches a cancelled suspension to a snapshot that lands late", async () => {
      const { bridge, storage } = setup(type, "suspend");
      const { id } = await pausedOn(bridge());
      const workflows = (await storage.getStore("workflows"))!;
      // Both agent types' snapshots are missing on the first look.
      const landsLate = () =>
        vi
          .spyOn(workflows, "loadWorkflowSnapshot")
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(null);

      landsLate();
      await expectNotPending(bridge("resource-2"), cancel(id));

      landsLate();
      const events = await collectEvents(bridge(), cancel(id));
      expect(events.at(-1)?.type).toBe(EventType.RUN_FINISHED);
    });

    it("finishes a cancellation of a call that is already over", async () => {
      const { bridge, filed, storage } = setup(type, "suspend");
      const { id } = await pausedOn(bridge());
      const note = answer(id, "thread-1", { note: "ok" });
      expectFiled(await collectEvents(bridge(), note), filed);

      const reads = await snapshotReadsOf(async () => {
        const events = await collectEvents(bridge(), cancel(id));
        expect(events.map((e) => e.type)).toEqual([
          EventType.RUN_STARTED,
          EventType.RUN_FINISHED,
        ]);
      }, storage);

      expect(reads).toBeLessThanOrEqual(READ_BUDGET);
      expect(filed).toHaveBeenCalledTimes(1);
    });

    it("needs the thread and resource in the snapshot", async () => {
      const { bridge, filed, storage } = setup(type, "approval");
      const { id } = await pausedOn(bridge());
      const workflows = (await storage.getStore("workflows"))!;
      const load = workflows.loadWorkflowSnapshot.bind(workflows);
      vi.spyOn(workflows, "loadWorkflowSnapshot").mockImplementation(
        async (args) =>
          JSON.parse(JSON.stringify(await load(args)), (key, value) =>
            key === "memoryInfo" ? undefined : value,
          ),
      );

      await expectNotPending(bridge(), answer(id));
      expect(filed).not.toHaveBeenCalled();
    });
  },
  20_000,
);
