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

  // `toString` is inherited, not part of the state, so it is a missing key like
  // any other: the whole delta is skipped with a warning.
  it.each<StateDeltaEvent["delta"][number]>([
    { op: "replace", path: "/toString", value: "x" },
    { op: "remove", path: "/toString" },
    { op: "move", from: "/toString", path: "/b" },
    { op: "copy", from: "/toString", path: "/b" },
  ])("skips and reports a delta with a $op of a key the state only inherits", async (operation) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const delta: StateDeltaEvent = {
      type: EventType.STATE_DELTA,
      delta: [{ op: "replace", path: "/count", value: 2 }, operation],
    };
    const agent = { messages: [], state: { count: 1 } } as unknown as AbstractAgent;
    const input = {
      messages: [],
      state: { count: 1 },
      threadId: "thread",
      runId: "run",
      tools: [],
      context: [],
    };

    const updates = await firstValueFrom(
      defaultApplyEvents(input, of(delta as BaseEvent), agent, []).pipe(toArray()),
    );

    expect(updates).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Failed to apply state patch"));
  });
});
