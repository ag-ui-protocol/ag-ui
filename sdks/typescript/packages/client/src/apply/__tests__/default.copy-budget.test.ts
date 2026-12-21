/**
 * The reducer's copy budget. A JSON Patch copy deep-clones its source, so a
 * copy of the state into one of its own members doubles it, and about 30 such
 * copies (some 1 KB of STATE_DELTA) exhaust the memory of a browser tab or a
 * Node server. The copy operations of a run's STATE_DELTA and ACTIVITY_DELTA
 * patches may write 1,000,000 JSON values and 16 MiB (MAX_COPY_BYTES, their
 * estimated JSON size) in all. A patch past either limit fails like
 * any patch that cannot be applied: it is warned about and changes nothing.
 * The budget starts over only when the client starts a run, never on an event
 * from the server, which can send RUN_STARTED as often as it likes.
 */
import { AbstractAgent } from "@/agent/agent";
import {
  type ActivityDeltaEvent,
  type ActivitySnapshotEvent,
  type BaseEvent,
  EventType,
  type JsonPatch,
  type RunAgentInput,
  type RunFinishedEvent,
  type RunStartedEvent,
  type StateDeltaEvent,
} from "@ag-ui/core";
import { type Observable, of } from "rxjs";
import { describe, expect, it } from "vitest";
import {
  arraySeed,
  captureWarnings,
  longStringRootCopies,
  repeatedCopies,
  rootCopies,
} from "../../__tests__/copy-budget-helpers";

/** An agent whose next run plays back the events it is given. */
class ScriptedAgent extends AbstractAgent {
  private events: BaseEvent[] = [];

  play(events: BaseEvent[]) {
    this.events = events;
    return this.runAgent();
  }

  run(_input: RunAgentInput): Observable<BaseEvent> {
    return of(...this.events);
  }
}

const runStarted = (runId: string): RunStartedEvent => ({
  type: EventType.RUN_STARTED,
  threadId: "thread",
  runId,
});

const runFinished = (runId: string): RunFinishedEvent => ({
  type: EventType.RUN_FINISHED,
  threadId: "thread",
  runId,
});

const stateDelta = (delta: JsonPatch): StateDeltaEvent => ({ type: EventType.STATE_DELTA, delta });

/** A run of the given events, between RUN_STARTED and RUN_FINISHED. */
const aRun = (runId: string, events: BaseEvent[]) => [
  runStarted(runId),
  ...events,
  runFinished(runId),
];

// 600 copies of "/a" from arraySeed(1000), 1001 values each, write 600,600
// values: within the budget once, past it twice.
const pastHalfTheBudget = (path: string) => stateDelta(repeatedCopies(600, "/a", path));

const warnings = captureWarnings();

// A run may copy a million values before the budget stops it, so these tests
// build large states; give them room on a busy machine.
describe("the copy budget of the reducer", { timeout: 30_000 }, () => {
  it("rejects a STATE_DELTA whose copies of the root would double the state past the budget", async () => {
    const agent = new ScriptedAgent({ threadId: "thread", initialState: { a: 1 } });

    await agent.play(aRun("run-1", [stateDelta(rootCopies(20))]));

    // Keys first: on failure they name the copies without printing a state of
    // two million values.
    expect(Object.keys(agent.state)).toEqual(["a"]);
    expect(agent.state).toEqual({ a: 1 });
    expect(warnings()).toContain("copy budget");
  });

  it("rejects a small STATE_DELTA whose copies of a long string would build a huge state", async () => {
    // Few values, many bytes: the value budget alone lets this patch build a
    // state of some 262 MB.
    const agent = new ScriptedAgent({ threadId: "thread", initialState: {} });

    await agent.play(aRun("run-1", [stateDelta(longStringRootCopies(1000, 18))]));

    expect(Object.keys(agent.state)).toEqual([]);
    expect(warnings()).toContain("JSON Patch copy size budget exceeded");
  });

  // "/s" holds a string of 10,000,000 bytes: one copy of it fits the 16 MiB
  // copy size budget, two do not.
  const longString = () => ({ s: "x".repeat(10_000_000) });
  const copyLongString = (path: string) => stateDelta([{ op: "copy", from: "/s", path }]);

  it("keeps the copy size budget across the events of a run", async () => {
    const agent = new ScriptedAgent({ threadId: "thread", initialState: longString() });

    await agent.play(aRun("run-1", [copyLongString("/t"), copyLongString("/u")]));

    expect(Object.keys(agent.state)).toEqual(["s", "t"]);
    expect(warnings()).toContain("JSON Patch copy size budget exceeded");
  });

  it("keeps the copy size budget when the server starts another run in the same stream", async () => {
    const agent = new ScriptedAgent({ threadId: "thread", initialState: longString() });

    await agent.play([
      ...aRun("run-1", [copyLongString("/t")]),
      ...aRun("run-2", [copyLongString("/u")]),
    ]);

    expect(Object.keys(agent.state)).toEqual(["s", "t"]);
    expect(warnings()).toContain("JSON Patch copy size budget exceeded");
  });

  it("starts a new copy size budget for each run the client starts", async () => {
    const agent = new ScriptedAgent({ threadId: "thread", initialState: longString() });

    await agent.play(aRun("run-1", [copyLongString("/t")]));
    await agent.play(aRun("run-2", [copyLongString("/u")]));

    expect(Object.keys(agent.state)).toEqual(["s", "t", "u"]);
    expect(warnings()).toBe("");
  });

  it("shares one budget between the STATE_DELTA and ACTIVITY_DELTA patches of a run", async () => {
    const agent = new ScriptedAgent({ threadId: "thread", initialState: arraySeed(1000) });
    const activitySnapshot: ActivitySnapshotEvent = {
      type: EventType.ACTIVITY_SNAPSHOT,
      messageId: "activity-1",
      activityType: "PLAN",
      content: arraySeed(1000),
    };
    const activityDelta: ActivityDeltaEvent = {
      type: EventType.ACTIVITY_DELTA,
      messageId: "activity-1",
      activityType: "PLAN",
      patch: repeatedCopies(600, "/a", "/b"),
    };

    await agent.play(aRun("run-1", [pastHalfTheBudget("/b"), activitySnapshot, activityDelta]));

    // Each patch fits the budget alone; the state delta came first and stays.
    expect(Object.keys(agent.state)).toEqual(["a", "b"]);
    const activity = agent.messages.find((message) => message.id === "activity-1");
    expect(activity?.role).toBe("activity");
    expect(Object.keys(activity?.content ?? {})).toEqual(["a"]);
    expect(warnings()).toContain("copy budget");
  });

  it("keeps the budget when the server starts another run in the same stream", async () => {
    const agent = new ScriptedAgent({ threadId: "thread", initialState: arraySeed(1000) });

    await agent.play([
      ...aRun("run-1", [pastHalfTheBudget("/b")]),
      ...aRun("run-2", [pastHalfTheBudget("/c")]),
    ]);

    expect(Object.keys(agent.state)).toEqual(["a", "b"]);
    expect(warnings()).toContain("copy budget");
  });

  it("starts a new budget for each run the client starts", async () => {
    const agent = new ScriptedAgent({ threadId: "thread", initialState: arraySeed(1000) });

    await agent.play(aRun("run-1", [pastHalfTheBudget("/b")]));
    await agent.play(aRun("run-2", [pastHalfTheBudget("/c")]));

    expect(Object.keys(agent.state)).toEqual(["a", "b", "c"]);
    expect(warnings()).toBe("");
  });
});
