import { AbstractAgent } from "@/agent";
import { defaultApplyEvents } from "../default";
import { BaseEvent, EventType, StateDeltaEvent } from "@ag-ui/core";
import { firstValueFrom, of, toArray } from "rxjs";
import { afterEach, describe, expect, it, vi } from "vitest";

// Keep the real built-ins so a failed run cannot break the rest of the suite.
const originalFrom = Array.from;
const originalIsArray = Array.isArray;
const originalOf = Array.of;

const restoreArrayBuiltins = () => {
  Array.from = originalFrom;
  Array.isArray = originalIsArray;
  Array.of = originalOf;
};

describe("defaultApplyEvents - STATE_DELTA cannot reach Array built-ins", () => {
  afterEach(() => {
    restoreArrayBuiltins();
    vi.restoreAllMocks();
  });

  it("leaves Array.from, Array.isArray and Array.of in place after a constructor-path delta", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const delta: StateDeltaEvent = {
      type: EventType.STATE_DELTA,
      delta: [
        { op: "move", from: "/items/constructor/from", path: "/a" },
        { op: "move", from: "/items/constructor/isArray", path: "/b" },
        { op: "move", from: "/items/constructor/of", path: "/c" },
      ],
    };

    const agent = { messages: [], state: { items: [] } } as unknown as AbstractAgent;
    const input = {
      messages: [],
      state: { items: [] },
      threadId: "thread",
      runId: "run",
      tools: [],
      context: [],
    };

    await firstValueFrom(
      defaultApplyEvents(input, of(delta as BaseEvent), agent, []).pipe(toArray()),
    );

    const fromType = typeof Array.from;
    const isArrayType = typeof Array.isArray;
    const ofType = typeof Array.of;
    restoreArrayBuiltins();

    expect(fromType).toBe("function");
    expect(isArrayType).toBe("function");
    expect(ofType).toBe("function");
    // The delta is rejected and reported, not applied.
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Failed to apply state patch"));
  });
});
