/**
 * The legacy bridge keeps its own copy of the state and applies each
 * STATE_DELTA to it, so it faces the same copy operations as the reducer: a
 * copy of the state into one of its own members doubles it. The copies of one
 * bridged stream may write 1,000,000 JSON values in all; a delta past that is
 * dropped with a warning, like any delta that cannot be applied.
 */
import { convertToLegacyEvents } from "../convert";
import { type LegacyRuntimeProtocolEvent } from "../types";
import {
  type BaseEvent,
  EventType,
  type JsonPatch,
  type StateDeltaEvent,
  type StateSnapshotEvent,
} from "@ag-ui/core";
import { firstValueFrom, of } from "rxjs";
import { toArray } from "rxjs/operators";
import { describe, expect, it } from "vitest";
import {
  arraySeed,
  captureWarnings,
  repeatedCopies,
  rootCopies,
} from "../../__tests__/copy-budget-helpers";

const stateSnapshot = (snapshot: Record<string, unknown>): StateSnapshotEvent => ({
  type: EventType.STATE_SNAPSHOT,
  snapshot,
});

const stateDelta = (delta: JsonPatch): StateDeltaEvent => ({ type: EventType.STATE_DELTA, delta });

const bridge = (events: BaseEvent[]) =>
  firstValueFrom(convertToLegacyEvents("t1", "r1", "agent")(of(...events)).pipe(toArray()));

/** The members of the state each AgentStateMessage carries, in order. */
const stateKeys = (legacy: LegacyRuntimeProtocolEvent[]) =>
  legacy.flatMap((event) =>
    event.type === "AgentStateMessage" ? [Object.keys(JSON.parse(event.state))] : [],
  );

const warnings = captureWarnings();

// A stream may copy a million values before the budget stops it, so these
// tests build large states; give them room on a busy machine.
describe("convertToLegacyEvents and the copy budget", { timeout: 30_000 }, () => {
  it("drops a delta whose copies of the root would double the state past the budget", async () => {
    const legacy = await bridge([
      stateSnapshot({ a: 1 }),
      stateDelta(rootCopies(20)),
      stateDelta([{ op: "add", path: "/done", value: true }]),
    ]);

    // The bridge carried on from the state before the dropped delta.
    expect(stateKeys(legacy)).toEqual([["a"], ["a", "done"]]);
    expect(warnings()).toContain("copy budget");
  });

  it("spends one budget on every delta of the stream", async () => {
    // 600 copies of "/a" (1001 values) write 600,600 values: within the
    // budget once, past it twice.
    const legacy = await bridge([
      stateSnapshot(arraySeed(1000)),
      stateDelta(repeatedCopies(600, "/a", "/b")),
      stateDelta(repeatedCopies(600, "/a", "/c")),
    ]);

    expect(stateKeys(legacy)).toEqual([["a"], ["a", "b"]]);
    expect(warnings()).toContain("copy budget");
  });
});
