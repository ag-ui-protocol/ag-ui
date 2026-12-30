import { describe, expect, it } from "vitest";
import { LangGraphAgent } from "../agent";

// Only run against the local graphs in tests/agent-server. These tests create
// threads and check real SSE delivery, checkpoint reads and client validation.
const deploymentUrl = process.env.LANGGRAPH_TEST_SERVER_URL ?? "";

describe.skipIf(!deploymentUrl)("Agent Server streaming", () => {
  function makeAgent(graphId: string) {
    return new LangGraphAgent({
      deploymentUrl,
      graphId,
      emitRawEvents: false,
      initialState: { count: 4 },
      initialMessages: [{ id: "user-1", role: "user", content: "start" }],
    });
  }

  it("streams shared state and keeps fields outside the output schema out of snapshots", async () => {
    const agent = makeAgent("shared_state");
    const snapshots: Record<string, unknown>[] = [];
    const deltas: string[] = [];
    const countsAtMessageStart: number[] = [];
    await agent.runAgent(
      {},
      {
        onStateSnapshotEvent: ({ event }) => {
          snapshots.push(event.snapshot);
        },
        onTextMessageStartEvent: ({ state }) => {
          countsAtMessageStart.push(state.count);
        },
        onTextMessageContentEvent: ({ event }) => {
          deltas.push(event.delta);
        },
      },
    );

    expect(countsAtMessageStart).toEqual([5]);
    expect(snapshots.at(-1)?.count).toBe(5);
    expect(snapshots.some((s) => "internal" in s)).toBe(false);
    expect(deltas.join("")).toBe("count=5");
    const state = await agent.client.threads.getState(agent.threadId);
    expect(state.values).toMatchObject({
      count: 5,
      internal: "checkpoint only",
    });

    agent.addMessage({ id: "user-2", role: "user", content: "again" });
    await agent.runAgent();
    expect(agent.state).toMatchObject({ count: 6 });
    expect(agent.messages.map((m) => m.content)).toEqual([
      "start",
      "count=5",
      "again",
      "count=6",
    ]);
  });

  it("streams the child's tokens once and snapshots its reply before the parent speaks", async () => {
    const agent = makeAgent("subgraphs");
    const order: string[] = [];
    await agent.runAgent(
      { forwardedProps: { streamSubgraphs: true } },
      {
        onTextMessageContentEvent: ({ event }) => {
          order.push(event.delta);
        },
        onMessagesSnapshotEvent: ({ event }) => {
          if (event.messages.at(-1)?.content === "Hi") {
            order.push("child snapshot");
          }
        },
      },
    );

    expect(order).toEqual(["H", "i", "child snapshot", ..."count=5"]);
    expect(agent.messages.map((m) => m.content)).toEqual([
      "start",
      "Hi",
      "count=5",
    ]);
    expect(agent.state).toMatchObject({ count: 5 });
  });
});
