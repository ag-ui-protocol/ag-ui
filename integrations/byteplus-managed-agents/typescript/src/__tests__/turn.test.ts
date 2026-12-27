import { describe, expect, it, vi } from "vitest";
import { from, lastValueFrom, toArray } from "rxjs";
import { verifyEvents } from "@ag-ui/client";
import { EventType, type BaseEvent, type RunAgentInput } from "@ag-ui/core";
import { EventSchemas } from "@ag-ui/core/schemas";
import { TurnReducer } from "../turn";
import type { Artifact, BytePlusManagedAgentConfig, NativeEvent, SessionRecord } from "../types";
import { AdapterError } from "../validation";

const input: RunAgentInput = { threadId: "thread", runId: "run", messages: [], tools: [], context: [] };
const config: BytePlusManagedAgentConfig = {
  managedAgentId: "agent", environmentId: "environment", principalScope: "principal", discloseReasoning: true,
};
const recordFor = (): SessionRecord => ({
  sessionId: "session", configurationFingerprint: "configuration", revision: 0,
  messages: [], state: {}, seenEventIds: [], messageLedger: {}, pendingActions: {},
  active: true, primaryThreadId: "main",
  childThreads: { child: { agentId: "Worker", status: "created", parentThreadId: "main" } },
});
const running: NativeEvent = {
  type: "session.thread_status_running", id: "child-start", session_thread_id: "child",
  turn_id: "turn", agent_name: "Worker",
};
const childMessage: NativeEvent = {
  type: "agent.message", id: "child-message", session_thread_id: "child", turn_id: "turn",
  content: [{ type: "text", text: "Child answer" }],
};
const idle: NativeEvent = {
  type: "session.thread_status_idle", id: "child-idle", session_thread_id: "child",
  stop_reason: { type: "end_turn" },
};
const childRun = "byteplus-child:child:turn";
const setup = (record = recordFor()) => {
  const events: BaseEvent[] = [{ type: EventType.RUN_STARTED, threadId: "thread", runId: "run" }];
  const reducer = new TurnReducer(record, input, config, (event) => events.push(event));
  return { record, reducer, events };
};
const verify = async (events: BaseEvent[]) => {
  const stream = [...events, {
    type: EventType.RUN_FINISHED, threadId: "thread", runId: "run", outcome: { type: "success" },
  } as BaseEvent];
  for (const event of stream) expect(EventSchemas.safeParse(event).success).toBe(true);
  await expect(lastValueFrom(from(stream).pipe(verifyEvents(false), toArray()))).resolves.toEqual(stream);
};
const lifecycles = (events: BaseEvent[]) => events.filter((event) =>
  [EventType.SUBAGENT_STARTED, EventType.SUBAGENT_FINISHED, EventType.SUBAGENT_ERROR].includes(event.type));

describe("canonical event recovery", () => {
  it.each(["agent.message", "agent.thinking"])("does not reopen an existing %s preview after canonical replay", async (type) => {
    const { record, reducer, events } = setup();
    await reducer.consume({ type: "event_start", event: { type, id: "message" } });
    await reducer.consume({ type: "event_delta", event_id: "message",
      delta: { type: "content_delta", index: 0, content: { type: "text", text: "Preview" } } });
    await reducer.consume({ type, id: "message", content: [{ type: "text", text: "Canonical" }] }, true);
    const eventCount = events.length;
    await reducer.consume({ type: "event_delta", event_id: "message",
      delta: { type: "content_delta", index: 0, content: { type: "text", text: " stale" } } });
    await reducer.consume({ type: "event_start", event: { type, id: "message" } });
    await reducer.consume({ type: "event_delta", event_id: "message",
      delta: { type: "content_delta", index: 0, content: { type: "text", text: "Replacement" } } });
    expect(events).toHaveLength(eventCount);
    expect(record.messages).toEqual([{
      id: "byteplus:message", role: type === "agent.message" ? "assistant" : "reasoning", content: "Canonical",
    }]);
    reducer.snapshot();
    await verify(events);
  });

  it.each(["pending", "ambiguous"] as const)("marks a recovered %s user echo active until a later native terminal", async (status) => {
    const { record, reducer } = setup();
    record.active = false;
    record.lastIdle = { type: "session.status_idle", id: "old-idle", stop_reason: { type: "end_turn" } };
    record.messageLedger.user = { fingerprint: "content", event: { type: "user.message", id: "echo" }, status };
    await reducer.consume({ type: "user.message", id: "echo", content: [{ type: "text", text: "Prompt" }] }, true);
    expect(record.messageLedger.user?.status).toBe("accepted");
    expect(record.active).toBe(true);
    expect(record.lastIdle).toBeUndefined();
    await reducer.consume({ type: "session.status_idle", id: "new-idle", stop_reason: { type: "end_turn" } }, true);
    expect(record.active).toBe(false);
    expect(record.lastIdle?.id).toBe("new-idle");
  });

  it("does not clear a valid idle when an already accepted user echo is first reconciled", async () => {
    const { record, reducer } = setup();
    record.active = false;
    record.lastIdle = { type: "session.status_idle", id: "valid-idle", stop_reason: { type: "end_turn" } };
    record.messageLedger.user = { fingerprint: "content", event: { type: "user.message", id: "echo" }, status: "accepted" };
    await reducer.consume({ type: "user.message", id: "echo", content: [] }, true);
    expect(record.active).toBe(false);
    expect(record.lastIdle?.id).toBe("valid-idle");
  });

  it.each([false, true])("clears an approval delivery fence on canonical confirmation (replay: %s)", async (replay) => {
    const { record, reducer } = setup();
    record.pendingActions.approval = {
      id: "approval", name: "bash", kind: "approval", input: {}, deliveryAmbiguous: true,
      result: { type: "user.tool_confirmation", id: "confirmation", tool_use_id: "approval", result: "deny" },
    };
    await reducer.consume(record.pendingActions.approval.result!, replay);
    expect(record.pendingActions.approval).toMatchObject({ delivered: true, deliveryAmbiguous: false });
  });
});

describe("artifact resolver cancellation", () => {
  it("propagates ordinary resolver failures and retries the unacknowledged event", async () => {
    const record = recordFor();
    const failure = new Error("Resolver unavailable");
    const resolveArtifacts = vi.fn<NonNullable<BytePlusManagedAgentConfig["resolveArtifacts"]>>()
      .mockRejectedValueOnce(failure).mockResolvedValue([{ id: "artifact", url: "/artifacts/report" }]);
    const reducer = new TurnReducer(record, input, { ...config, resolveArtifacts }, () => {});
    await expect(reducer.consume(childMessage)).rejects.toBe(failure);
    expect(record.seenEventIds).not.toContain(childMessage.id);
    await expect(reducer.consume(childMessage)).resolves.toBe(true);
    expect(record.artifacts).toEqual([{ id: "artifact", url: "/artifacts/report" }]);
    expect(resolveArtifacts).toHaveBeenCalledTimes(2);
  });

  it("abandons a pending resolver on abort without committing its late artifacts", async () => {
    const record = recordFor();
    const controller = new AbortController();
    const events: BaseEvent[] = [];
    let started!: () => void;
    let resolve!: (artifacts: Artifact[]) => void;
    const reached = new Promise<void>((done) => { started = done; });
    const result = new Promise<Artifact[]>((done) => { resolve = done; });
    const reducer = new TurnReducer(record, input, { ...config, resolveArtifacts: (_event, context) => {
      expect(context.signal).toBe(controller.signal);
      started();
      return result;
    } }, (event) => events.push(event), controller.signal);
    const consuming = reducer.consume(childMessage);
    await reached;
    const reason = new AdapterError("CANCELLATION_NOT_ACKNOWLEDGED");
    controller.abort(reason);
    await expect(consuming).rejects.toBe(reason);
    resolve([{ id: "late", url: "/artifacts/late" }]);
    await result;
    expect(record.seenEventIds).not.toContain(childMessage.id);
    expect(record.artifacts).toBeUndefined();
    expect(events.some((event) => event.name === "byteplus.artifacts")).toBe(false);
  });

  it("does not invoke the resolver with an already aborted signal", async () => {
    const controller = new AbortController();
    controller.abort(new AdapterError("CLIENT_DETACHED"));
    const resolveArtifacts = vi.fn(async () => []);
    const reducer = new TurnReducer(recordFor(), input, { ...config, resolveArtifacts }, () => {}, controller.signal);
    await expect(reducer.consume(childMessage)).rejects.toMatchObject({ code: "CLIENT_DETACHED" });
    expect(resolveArtifacts).not.toHaveBeenCalled();
  });
});

describe("recovered child lifecycles", () => {
  it.each(["replayed", "persisted"])("announces a %s running invocation once before its live message and terminal", async (source) => {
    const record = recordFor();
    if (source === "persisted") {
      record.childThreads.child = { ...record.childThreads.child!, status: "running", runId: childRun };
      record.seenEventIds.push("child-start");
    }
    const { reducer, events } = setup(record);
    await reducer.consume(running, true);
    reducer.snapshot();
    reducer.snapshot();
    await reducer.consume(childMessage);
    await reducer.consume(idle);
    expect(lifecycles(events)).toMatchObject([
      { type: EventType.SUBAGENT_STARTED, name: "Worker", subagentRunId: childRun },
      { type: EventType.SUBAGENT_FINISHED, subagentRunId: childRun, outcome: { type: "success" } },
    ]);
    expect(events.find((event) => event.type === EventType.TEXT_MESSAGE_START)?.subagentRunId).toBe(childRun);
    expect(record.messages[0]).toMatchObject({
      id: "byteplus:child-message", content: "Child answer", subagentRunId: childRun,
      metadata: { byteplus: { threadId: "child", nativeEventId: "child-message" } },
    });
    await verify(events);
  });

  it.each(["session.thread_status_idle", "session.thread_status_terminated"])(
    "suppresses an unmatched live %s while retaining attributed history",
    async (type) => {
      const { record, reducer, events } = setup();
      await reducer.consume(running, true);
      await reducer.consume(childMessage, true);
      await reducer.consume({ ...idle, type });
      reducer.snapshot();
      expect(lifecycles(events)).toEqual([]);
      expect(record.childThreads.child?.status).toBe(type === "session.thread_status_idle" ? "idle" : "terminated");
      expect(record.messages[0]?.subagentRunId).toBe(childRun);
      await verify(events);
    },
  );

  it("keeps a fully historical invocation in snapshots without inventing live starts or closes", async () => {
    const { record, reducer, events } = setup();
    await reducer.consume(running, true);
    await reducer.consume(childMessage, true);
    await reducer.consume(idle, true);
    reducer.snapshot();
    expect(lifecycles(events)).toEqual([]);
    expect(record.messages[0]?.subagentRunId).toBe(childRun);
    await verify(events);
  });

  it.each(["end_turn", "requires_action", "failed"])("closes an already announced invocation recovered with %s", async (reason) => {
    const { reducer, events } = setup();
    await reducer.consume(running);
    await reducer.consume(childMessage, true);
    await reducer.consume({ ...idle, stop_reason: { type: reason } }, true);
    reducer.snapshot();
    await reducer.consume(idle);
    expect(lifecycles(events)).toHaveLength(2);
    const terminal = lifecycles(events)[1]!;
    expect(terminal.subagentRunId).toBe(childRun);
    if (reason === "failed") expect(terminal.type).toBe(EventType.SUBAGENT_ERROR);
    else expect(terminal).toMatchObject({
      type: EventType.SUBAGENT_FINISHED, outcome: { type: reason === "end_turn" ? "success" : "suspended" },
    });
    await verify(events);
  });

  it("announces recovered parents before their nested children", async () => {
    const record = recordFor();
    record.childThreads.child!.parentThreadId = "parent";
    record.childThreads.parent = { agentId: "Parent", status: "created", parentThreadId: "main" };
    const { reducer, events } = setup(record);
    await reducer.consume(running, true);
    await reducer.consume({
      ...running, id: "parent-start", session_thread_id: "parent", turn_id: "parent-turn", agent_name: "Parent",
    }, true);
    reducer.snapshot();
    await reducer.consume(idle);
    await reducer.consume({ ...idle, id: "parent-idle", session_thread_id: "parent" });
    expect(lifecycles(events).slice(0, 2)).toMatchObject([
      { type: EventType.SUBAGENT_STARTED, subagentRunId: "byteplus-child:parent:parent-turn" },
      { type: EventType.SUBAGENT_STARTED, subagentRunId: childRun, parentSubagentRunId: "byteplus-child:parent:parent-turn" },
    ]);
    await verify(events);
  });
});
