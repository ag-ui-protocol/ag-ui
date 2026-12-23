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

describe("durable agent suspension", () => {
  const modes = ["local", "remote"] as const;
  it.each(modes)("finishes a %s run with the interrupt", async (kind) => {
    const fake =
      kind === "local"
        ? new FakeLocalAgent({ streamChunks: suspendedChunks })
        : new FakeRemoteAgent({ streamChunks: suspendedChunks });
    const agent = new MastraAgent({
      agentId: "test-agent",
      agent: fake as any,
      resourceId: "resource-1",
    });

    const events = await collectEvents(agent, makeInput());

    expect(fake.lastStreamOpts).toMatchObject({ closeOnSuspend: true });
    const finished = events[events.length - 1] as any;
    expect(finished.type).toBe(EventType.RUN_FINISHED);
    expect(finished.outcome.interrupts).toHaveLength(1);
    expect(finished.outcome.interrupts[0].toolCallId).toBe("tc-1");
  });
});
