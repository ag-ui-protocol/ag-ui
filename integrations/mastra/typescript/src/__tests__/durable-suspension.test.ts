import { describe, it, expect } from "vitest";
import { EventType } from "@ag-ui/client";
import {
  FakeLocalAgent,
  FakeRemoteAgent,
  makeInput,
  collectEvents,
} from "./helpers";
import { MastraAgent } from "../mastra";

// A Mastra durable agent keeps its stream open across a suspension unless the
// caller passes `closeOnSuspend: true`, so a later resume can continue on the
// same reader. Without the option the AG-UI run never finishes (#3485).

const suspendedChunks = [
  {
    type: "tool-call",
    runId: "mastra-run-1",
    payload: { toolCallId: "tc-1", toolName: "ask", args: {} },
  },
  {
    type: "tool-call-suspended",
    runId: "mastra-run-1",
    payload: {
      toolCallId: "tc-1",
      toolName: "ask",
      args: {},
      suspendPayload: { question: "Which one?" },
    },
  },
];

const never = new Promise<never>(() => {});

class FakeDurableLocalAgent extends FakeLocalAgent {
  async stream(messages: any, opts?: any) {
    const response = await super.stream(messages, opts);
    const source = response.fullStream;
    return {
      ...response,
      fullStream: (async function* () {
        yield* source;
        if (!opts?.closeOnSuspend) await never;
      })(),
    };
  }
}

class FakeDurableRemoteAgent extends FakeRemoteAgent {
  async stream(messages: any, opts?: any) {
    const response = await super.stream(messages, opts);
    return {
      ...response,
      processDataStream: async (handlers: {
        onChunk: (chunk: any) => Promise<void>;
      }) => {
        await response.processDataStream(handlers);
        if (!opts?.closeOnSuspend) await never;
      },
    };
  }
}

describe("durable agent suspension", () => {
  it.each([
    [
      "local",
      () => new FakeDurableLocalAgent({ streamChunks: suspendedChunks }),
    ],
    [
      "remote",
      () => new FakeDurableRemoteAgent({ streamChunks: suspendedChunks }),
    ],
  ])("finishes a %s run with the interrupt", async (_name, makeFake) => {
    const agent = new MastraAgent({
      agentId: "test-agent",
      agent: makeFake() as any,
      resourceId: "resource-1",
    });

    const events = await collectEvents(agent, makeInput());

    const finished = events[events.length - 1] as any;
    expect(finished.type).toBe(EventType.RUN_FINISHED);
    expect(finished.outcome.interrupts).toHaveLength(1);
    expect(finished.outcome.interrupts[0].toolCallId).toBe("tc-1");
  });
});
