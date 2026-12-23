/**
 * Compaction folds each state window into one STATE_SNAPSHOT by applying its
 * deltas, so it faces the same copy operations as the reducer: a copy of the
 * state into one of its own members doubles it. The copies of one
 * compactEvents() call may write 1,000,000 JSON values in all; a delta past
 * that is skipped with a warning, like any delta that cannot be applied.
 */
import { compactEvents } from "../compact";
import {
  type BaseEvent,
  EventType,
  type JsonPatch,
  type RunFinishedEvent,
  type RunStartedEvent,
  type StateDeltaEvent,
  type StateSnapshotEvent,
} from "@ag-ui/core";
import { describe, expect, it } from "vitest";
import {
  arraySeed,
  captureWarnings,
  repeatedCopies,
  rootCopies,
} from "../../__tests__/copy-budget-helpers";

const runStarted: RunStartedEvent = { type: EventType.RUN_STARTED, threadId: "t", runId: "r" };
const runFinished: RunFinishedEvent = { type: EventType.RUN_FINISHED, threadId: "t", runId: "r" };

const stateSnapshot = (snapshot: object): StateSnapshotEvent => ({
  type: EventType.STATE_SNAPSHOT,
  snapshot,
});

const stateDelta = (delta: JsonPatch): StateDeltaEvent => ({ type: EventType.STATE_DELTA, delta });

const isStateSnapshot = (event: BaseEvent): event is StateSnapshotEvent =>
  event.type === EventType.STATE_SNAPSHOT;

/** The members of each compacted snapshot, in order. */
const snapshotKeys = (events: BaseEvent[]) =>
  events.filter(isStateSnapshot).map((event) => Object.keys(event.snapshot));

const warnings = captureWarnings();

describe("compactEvents and the copy budget", () => {
  it("skips a delta whose copies of the root would double the state past the budget", () => {
    const compacted = compactEvents([
      runStarted,
      stateSnapshot({ a: 1 }),
      stateDelta(rootCopies(20)),
      runFinished,
    ]);

    expect(snapshotKeys(compacted)).toEqual([["a"]]);
    expect(warnings()).toContain("copy budget");
  });

  it("spends one budget on every state window it compacts", () => {
    // 600 copies of "/a" (1001 values) write 600,600 values: within the
    // budget in one window, past it in the second.
    const window = (path: string) => [
      runStarted,
      stateSnapshot(arraySeed(1000)),
      stateDelta(repeatedCopies(600, "/a", path)),
      runFinished,
    ];

    const compacted = compactEvents([...window("/b"), ...window("/c")]);

    expect(snapshotKeys(compacted)).toEqual([["a", "b"], ["a"]]);
    expect(warnings()).toContain("copy budget");
  });
});
