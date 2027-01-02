/**
 * Verifies that mid-execution tool yields arrive as STATE_SNAPSHOT events.
 *
 * The Strands v1 SDK wraps `ToolStreamEvent` (produced by an async-generator
 * tool yielding `{ state: ... }`) inside `ToolStreamUpdateEvent`:
 *
 *   { type: "toolStreamUpdateEvent",
 *     agent, invocationState,
 *     event: { type: "toolStreamEvent", data: { state: { ... } } } }
 *
 * The adapter must unwrap the outer envelope before dispatching; otherwise
 * the inner `kind === "toolStreamEvent"` branch never fires and mid-tool
 * state updates are silently lost.
 */

import { describe, it, expect } from "vitest";
import { Agent, tool, type AgentStreamEvent } from "@strands-agents/sdk";
import { EventType } from "@ag-ui/core";
import { z } from "zod";

import { StrandsAgent } from "../agent";
import { collect, minimalRunInput, scriptedStrandsAgent } from "./helpers";
import { ScriptedModel } from "./strands-sdk-harness";

describe("tool_stream_event handling", () => {
  it("emits STATE_SNAPSHOT for each { state } yielded by an async-generator tool", async () => {
    // Three mid-tool yields, each producing a different `{ state: ... }`
    // payload, exactly as a tool's async generator would.
    const script: AgentStreamEvent[] = [
      {
        type: "toolStreamUpdateEvent",
        event: {
          type: "toolStreamEvent",
          data: { state: { steps: [{ description: "a", status: "pending" }] } },
        },
      } as unknown as AgentStreamEvent,
      {
        type: "toolStreamUpdateEvent",
        event: {
          type: "toolStreamEvent",
          data: {
            state: { steps: [{ description: "a", status: "in_progress" }] },
          },
        },
      } as unknown as AgentStreamEvent,
      {
        type: "toolStreamUpdateEvent",
        event: {
          type: "toolStreamEvent",
          data: {
            state: { steps: [{ description: "a", status: "completed" }] },
          },
        },
      } as unknown as AgentStreamEvent,
    ];

    const agent = scriptedStrandsAgent(script);
    const events = await collect(agent);

    const snapshots = events.filter(
      (e) => e.type === EventType.STATE_SNAPSHOT,
    ) as unknown as Array<{
      snapshot: { steps?: Array<{ status: string }> };
    }>;

    // Initial (run start) + 3 mid-tool + final (run end) = 5. We only assert
    // that the three yields produced distinct status transitions, without
    // pinning the exact total so future framing changes don't regress this.
    const statuses = snapshots
      .map((s) => s.snapshot?.steps?.[0]?.status)
      .filter((x): x is string => typeof x === "string");
    expect(statuses).toContain("pending");
    expect(statuses).toContain("in_progress");
    expect(statuses).toContain("completed");
  });

  it("keeps the state a real tool streamed in the run's final snapshot", async () => {
    const walkPlan = tool({
      name: "walk_plan",
      description: "Walk the plan",
      inputSchema: z.object({}),
      callback: async function* () {
        yield { state: { step: "in_progress" } };
        yield { state: { step: "completed" } };
        return "done";
      },
    });
    const agent = new StrandsAgent({
      agent: new Agent({
        model: new ScriptedModel([
          { kind: "toolUse", name: "walk_plan", toolUseId: "tu-1", input: {} },
          { kind: "text", text: "All done." },
        ]),
        tools: [walkPlan],
        printer: false,
      }),
      name: "test-agent",
    });

    const events = await collect(
      agent,
      minimalRunInput({
        state: { step: "pending", theme: "dark" },
        messages: [{ id: "u1", role: "user", content: "go" }],
      }),
    );

    const snapshots = events
      .filter((e) => e.type === EventType.STATE_SNAPSHOT)
      .map((e) => (e as unknown as { snapshot: unknown }).snapshot);
    expect(snapshots).toEqual([
      { step: "pending", theme: "dark" },
      { step: "in_progress" },
      { step: "completed" },
      { step: "completed", theme: "dark" },
    ]);
  });

  it("ignores toolStreamUpdateEvent whose inner event carries no { state }", async () => {
    // Tools can yield arbitrary progress payloads; only `{ state: ... }`
    // yields should translate into STATE_SNAPSHOT. A yield like
    // `{ progress: 42 }` (or any other non-state shape) should pass through
    // without emitting a spurious empty snapshot.
    const script: AgentStreamEvent[] = [
      {
        type: "toolStreamUpdateEvent",
        event: { type: "toolStreamEvent", data: { progress: 42 } },
      } as unknown as AgentStreamEvent,
      {
        type: "toolStreamUpdateEvent",
        event: { type: "toolStreamEvent", data: "plain string payload" },
      } as unknown as AgentStreamEvent,
    ];

    const agent = scriptedStrandsAgent(script);
    const events = await collect(agent);

    // Only the lifecycle snapshots (run-start + run-end) — no extras for the
    // non-state tool yields.
    const snapshots = events.filter((e) => e.type === EventType.STATE_SNAPSHOT);
    expect(snapshots.length).toBeLessThanOrEqual(2);
  });
});
