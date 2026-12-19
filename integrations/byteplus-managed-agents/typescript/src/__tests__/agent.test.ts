import { describe, expect, it, vi } from "vitest";
import { lastValueFrom, tap, toArray } from "rxjs";
import { EventType, type BaseEvent, type Message, type RunAgentInput, type RunFinishedEvent, type Tool } from "@ag-ui/core";
import { EventSchemas } from "@ag-ui/core/schemas";
import { BytePlusManagedAgent, InMemorySessionStore, type Artifact, type ManagedAgentsTransport, type NativeEvent, type NativeStream } from "../index";
import { AdapterError, fingerprint } from "../validation";
import { EventQueue } from "../transport";

const user = (id = "user-1", content = "Hello"): Message => ({ id, role: "user", content });
const input = (messages: Message[] = [user()], tools: Tool[] = []): RunAgentInput => ({
  threadId: "thread-1", runId: "run-1", messages, tools, context: [],
});
const collect = (agent: BytePlusManagedAgent, request = input()) => lastValueFrom(agent.run(request).pipe(toArray()));
const finished = (events: BaseEvent[]) => events.findLast((event) => event.type === EventType.RUN_FINISHED) as RunFinishedEvent | undefined;
const snapshot = (events: BaseEvent[]) => events.findLast((event) => event.type === EventType.MESSAGES_SNAPSHOT)?.messages as Message[];
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
};

class FakeSession implements ManagedAgentsTransport {
  creates = 0;
  opens = 0;
  sends: NativeEvent[][] = [];
  history: NativeEvent[] = [];
  queue?: EventQueue;
  status = "idle";
  sequence = 0;
  onSend: (events: NativeEvent[]) => void = () => {
    this.emit({ type: "session.status_running" });
    this.emit({ type: "agent.message", content: [{ type: "text", text: "Hello from BytePlus" }] });
    this.idle();
  };

  emit(event: NativeEvent, live = true) {
    event = { id: `native-${++this.sequence}`, created_at: "2026-12-08T00:00:00Z", ...event };
    if (!event.type.startsWith("event_")) this.history.push(event);
    if (event.type === "session.status_running") this.status = "running";
    if (event.type === "session.status_idle") this.status = "idle";
    if (live) this.queue?.push(event);
    return event;
  }

  idle(reason = "end_turn", ids: string[] = []) {
    this.emit({ type: "session.status_idle", stop_reason: { type: reason, ...(ids.length ? { event_ids: ids } : {}) } });
  }

  async createSession() { this.creates += 1; return { id: "sesn-test", status: "idle" }; }
  async getSession() { return { id: "sesn-test", status: this.status }; }
  async listEvents() { return { data: structuredClone(this.history) }; }
  async openEvents(_id: string, options: { signal: AbortSignal }): Promise<NativeStream> {
    this.opens += 1;
    this.queue = new EventQueue();
    const queue = this.queue;
    const aborted = () => queue.end(options.signal.reason);
    options.signal.addEventListener("abort", aborted, { once: true });
    return {
      ready: Promise.resolve(), events: queue,
      close: async () => { options.signal.removeEventListener("abort", aborted); queue.end(); },
    };
  }
  async sendEvents(_id: string, events: NativeEvent[], _signal?: AbortSignal) {
    expect(events).toHaveLength(1);
    this.sends.push(structuredClone(events));
    const accepted = events.map((event) => this.emit(event));
    this.onSend(events);
    return accepted;
  }
}

const agentFor = (native: FakeSession, config: Partial<ConstructorParameters<typeof BytePlusManagedAgent>[0]> = {}) =>
  new BytePlusManagedAgent({
    managedAgentId: "agent-test", agentVersion: 1, environmentId: "env-test",
    principalScope: "authenticated-user", transport: native, turnTimeoutMs: 2_000,
    sessionStore: new InMemorySessionStore(), ...config,
  });

describe("BytePlus Managed Agents public behavior", () => {
  it("reuses one session for multiple runs and emits valid AG-UI events", async () => {
    const native = new FakeSession();
    const agent = agentFor(native);
    const first = await collect(agent);
    const second = await collect(agent.clone(), { ...input([...snapshot(first), user("user-2", "Continue")]), runId: "run-2" });
    expect(native.creates).toBe(1);
    expect(native.sends.flat().filter((event) => event.type === "user.message")).toHaveLength(2);
    expect(finished(second)?.outcome).toEqual({ type: "success" });
    for (const event of [...first, ...second]) expect(EventSchemas.safeParse(event).success).toBe(true);
  });

  it("correlates preview deltas with the canonical ID and repairs mismatched text in place", async () => {
    const native = new FakeSession();
    native.onSend = () => {
      native.emit({ type: "session.status_running" });
      native.emit({ type: "event_start", id: "preview-frame", event: { type: "agent.message", id: "message-id" } });
      native.emit({ type: "event_delta", event_id: "message-id", delta: { type: "content_delta", index: 0, content: { type: "text", text: "Provisional" } } });
      native.emit({ type: "agent.message", id: "message-id", content: [{ type: "text", text: "Canonical" }] });
      native.idle();
    };
    const events = await collect(agentFor(native));
    expect(events.filter((event) => event.type === EventType.TEXT_MESSAGE_START)).toHaveLength(1);
    expect(snapshot(events).filter((message) => message.role === "assistant")).toEqual([
      { id: "byteplus:message-id", role: "assistant", content: "Canonical" },
    ]);
  });

  it.each(["agent.message", "agent.thinking"])("ignores queued %s previews after canonical reconnect recovery", async (type) => {
    const native = new FakeSession();
    const open = native.openEvents.bind(native);
    native.openEvents = async (id, options) => {
      const stream = await open(id, options);
      if (native.opens === 2) {
        native.queue!.push({ type: "event_start", event: { type, id: "recovered" } });
        native.queue!.push({ type: "event_delta", event_id: "recovered",
          delta: { type: "content_delta", index: 0, content: { type: "text", text: "Stale preview" } } });
        native.queue!.push({ type, id: "recovered", content: [{ type: "text", text: "Canonical" }] });
        native.queue!.push({ type: "session.status_idle", id: "later-idle", stop_reason: { type: "end_turn" } });
      }
      return stream;
    };
    native.onSend = () => {
      native.emit({ type: "session.status_running" });
      native.emit({ type, id: "recovered", content: [{ type: "text", text: "Canonical" }] }, false);
      native.queue!.end(new AdapterError("STREAM_DISCONNECTED"));
    };
    const events = await collect(agentFor(native, { discloseReasoning: true }));
    expect(finished(events)?.outcome).toEqual({ type: "success" });
    expect(snapshot(events).find((message) => message.id === "byteplus:recovered")?.content).toBe("Canonical");
    expect(events.some((event) => event.delta === "Stale preview")).toBe(false);
    expect(events.some((event) => [EventType.TEXT_MESSAGE_START, EventType.REASONING_START].includes(event.type))).toBe(false);
    expect(native.sends).toHaveLength(1);
  });

  it("discloses real reasoning only when explicitly enabled", async () => {
    const run = async (enabled: boolean) => {
      const native = new FakeSession();
      native.onSend = () => {
        native.emit({ type: "session.status_running" });
        native.emit({ type: "agent.thinking", content: [{ type: "text", text: "Reasoning from provider" }] });
        native.emit({ type: "agent.message", content: [{ type: "text", text: "Answer" }] });
        native.idle();
      };
      return collect(agentFor(native, { discloseReasoning: enabled }));
    };
    expect((await run(false)).some((event) => event.type === EventType.REASONING_MESSAGE_CONTENT)).toBe(false);
    const disclosed = await run(true);
    expect(disclosed.some((event) => event.type === EventType.REASONING_MESSAGE_CONTENT && event.delta === "Reasoning from provider")).toBe(true);
    for (const event of disclosed) expect(EventSchemas.safeParse(event).success).toBe(true);
  });

  it("leaves frontend execution to the consumer and continues with its matching result", async () => {
    const native = new FakeSession();
    const tools: Tool[] = [{ name: "show_card", description: "Show a card", parameters: { type: "object" } }];
    native.onSend = (events) => {
      native.emit({ type: "session.status_running" });
      if (events[0]?.type === "user.message") {
        native.emit({ type: "agent.custom_tool_use", id: "call-1", name: "show_card", input: { title: "Real card" } });
        native.idle("requires_action", ["call-1"]);
      } else {
        native.emit({ type: "agent.message", content: [{ type: "text", text: "Card result accepted" }] });
        native.idle();
      }
    };
    const agent = agentFor(native, { nativeTools: [] });
    const first = await collect(agent, input([user()], tools));
    expect(finished(first)?.outcome).toEqual({ type: "success", pendingToolCallIds: ["call-1"] });
    expect(native.sends.flat().filter((event) => event.type === "user.custom_tool_result")).toHaveLength(0);
    const second = await collect(agent, { ...input([...snapshot(first), { id: "frontend-result", role: "tool", toolCallId: "call-1", content: '{"rendered":true}' }], tools), runId: "run-2" });
    expect(finished(second)?.outcome).toEqual({ type: "success" });
    expect(native.sends.flat().filter((event) => event.type === "user.custom_tool_result")).toHaveLength(1);
  });

  it("drains a frontend continuation before submitting the next prompt in the same request", async () => {
    const native = new FakeSession();
    const tools: Tool[] = [{ name: "show_card", description: "Show a card", parameters: { type: "object" } }];
    const continuationRead = deferred();
    let continuationIdle = false;
    native.onSend = (events) => {
      if (events[0]?.type === "user.custom_tool_result") {
        native.emit({ type: "session.status_running" });
        native.emit({ type: "agent.message", id: "continuation-answer", content: [{ type: "text", text: "Card accepted" }] });
      } else if (native.sends.flat().filter((event) => event.type === "user.message").length === 1) {
        native.emit({ type: "session.status_running" });
        native.emit({ type: "agent.custom_tool_use", id: "call-1", name: "show_card", input: {} });
        native.idle("requires_action", ["call-1"]);
      } else {
        expect(continuationIdle).toBe(true);
        native.emit({ type: "session.status_running" });
        native.emit({ type: "agent.message", content: [{ type: "text", text: "Next prompt answered" }] });
        native.idle();
      }
    };
    const agent = agentFor(native, { nativeTools: [] });
    const first = await collect(agent, input([user()], tools));
    let completed = false;
    const running = lastValueFrom(agent.run({
      ...input([
        ...snapshot(first),
        { id: "result-1", role: "tool", toolCallId: "call-1", content: '{"rendered":true}' },
        user("user-2", "Next prompt"),
      ], tools),
      runId: "run-2",
    }).pipe(tap((event) => {
      if (event.type === EventType.TEXT_MESSAGE_END && event.messageId === "byteplus:continuation-answer") {
        continuationRead.resolve();
      }
    }), toArray())).then((events) => { completed = true; return events; });
    // The result receipt has returned and its reply is streaming, but native
    // completion is deliberately withheld. Receipt alone must not start a prompt.
    await continuationRead.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(completed).toBe(false);
    expect(native.sends.flat().map((event) => event.type)).toEqual(["user.message", "user.custom_tool_result"]);
    continuationIdle = true;
    native.idle();
    const second = await running;
    expect(finished(second)?.outcome).toEqual({ type: "success" });
    expect(native.sends.flat().filter((event) => event.type === "user.custom_tool_result")).toHaveLength(1);
    expect(native.sends.flat().filter((event) => event.type === "user.message")).toHaveLength(2);
    expect(snapshot(second).filter((message) => message.role === "assistant" && message.content).map((message) => message.content))
      .toEqual(["Card accepted", "Next prompt answered"]);
  });

  it("retains failed frontend results in later history without resubmitting them", async () => {
    const native = new FakeSession();
    const tools: Tool[] = [{ name: "show_card", description: "Show a card", parameters: { type: "object" } }];
    native.onSend = (events) => {
      native.emit({ type: "session.status_running" });
      if (native.sends.length === 1) {
        native.emit({ type: "agent.custom_tool_use", id: "call-1", name: "show_card", input: {} });
        native.idle("requires_action", ["call-1"]);
      } else {
        native.emit({ type: "agent.message", content: [{ type: "text", text: events[0]?.type === "user.message" ? "Continued" : "Failure acknowledged" }] });
        native.idle();
      }
    };
    const agent = agentFor(native, { nativeTools: [] });
    const first = await collect(agent, input([user()], tools));
    const second = await collect(agent, input([
      ...snapshot(first),
      { id: "failed-result", role: "tool", toolCallId: "call-1", content: "Not rendered", error: "Renderer unavailable" },
    ], tools));
    const third = await collect(agent, input([...snapshot(second), user("user-2", "Continue")], tools));
    expect(finished(third)?.outcome).toEqual({ type: "success" });
    const results = native.sends.flat().filter((event) => event.type === "user.custom_tool_result");
    expect(results).toHaveLength(1);
    expect(results[0]?.is_error).toBe(true);
    expect(snapshot(third).find((message) => message.role === "tool")?.error).toBe("The native tool reported failure.");
  });

  it("rejects duplicate message IDs before creating or submitting native work", async () => {
    const native = new FakeSession();
    const events = await collect(agentFor(native), input([user(), user()]));
    expect(events.at(-1)?.code).toBe("DUPLICATE_MESSAGE_ID");
    expect(native.creates).toBe(0);
    expect(native.sends).toHaveLength(0);
  });

  it("rejects multiple unseen prompts before session creation or initial state validation", async () => {
    const native = new FakeSession();
    const store = new InMemorySessionStore();
    const writes = vi.spyOn(store, "set");
    const validate = vi.fn((value) => value as { counter: number });
    const events = await collect(agentFor(native, {
      sessionStore: store, nativeTools: [], sharedState: { initial: { counter: 0 }, validate },
    }), input([user(), user("user-2", "Second")]));
    expect(events.at(-1)?.code).toBe("MULTIPLE_NEW_USER_MESSAGES");
    expect(native.creates).toBe(0);
    expect(native.sends).toHaveLength(0);
    expect(writes).not.toHaveBeenCalled();
    expect(validate).not.toHaveBeenCalled();
  });

  it("rejects multiple unseen prompts before mutating state, frontend results or approval resumes", async () => {
    const native = new FakeSession();
    const store = new InMemorySessionStore();
    const writes = vi.spyOn(store, "set");
    const validate = vi.fn((value) => value as { counter: number });
    const tools: Tool[] = [{ name: "show_card", description: "Show a card", parameters: { type: "object" } }];
    native.onSend = () => {
      native.emit({ type: "agent.custom_tool_use", id: "frontend", name: "show_card", input: {} });
      native.emit({ type: "agent.tool_use", id: "approval", name: "bash", input: {}, evaluated_permission: "ask" });
      native.idle("requires_action", ["frontend", "approval"]);
    };
    const agent = agentFor(native, {
      sessionStore: store, nativeTools: [], sharedState: { initial: { counter: 0 }, validate },
    });
    const first = await collect(agent, input([user()], tools));
    const key = writes.mock.calls[0]![0];
    const before = await store.get(key);
    const writeCount = writes.mock.calls.length;
    const validationCount = validate.mock.calls.length;
    const events = await collect(agent.clone(), {
      ...input([...snapshot(first),
        { id: "result", role: "tool", toolCallId: "frontend", content: "Rendered" },
        user("user-2", "Second"), user("user-3", "Third"),
      ], tools),
      state: { counter: 9 },
      resume: [{ interruptId: "approval", status: "resolved", payload: { allow: false } }],
    });
    expect(events.at(-1)?.code).toBe("MULTIPLE_NEW_USER_MESSAGES");
    expect(native.creates).toBe(1);
    expect(native.sends).toHaveLength(1);
    expect(writes).toHaveBeenCalledTimes(writeCount);
    expect(validate).toHaveBeenCalledTimes(validationCount);
    expect(await store.get(key)).toEqual(before);
  });

  it("rejects an empty frontend tool description before native session creation", async () => {
    const native = new FakeSession();
    const events = await collect(agentFor(native, { nativeTools: [] }), input([user()], [{
      name: "generate_haiku", description: "", parameters: { type: "object", properties: {} },
    }]));
    expect(events.at(-1)?.code).toBe("INVALID_TOOL_DESCRIPTION");
    expect(native.creates).toBe(0);
    expect(native.sends).toHaveLength(0);
  });

  it("interrupts on native approvals and never implicitly approves them", async () => {
    const native = new FakeSession();
    native.onSend = (events) => {
      native.emit({ type: "session.status_running" });
      if (events[0]?.type === "user.message") {
        native.emit({ type: "agent.tool_use", id: "approval-call", name: "bash", input: { command: "echo test" }, evaluated_permission: "ask" });
        native.idle("requires_action", ["approval-call"]);
      } else {
        native.emit({ type: "agent.message", content: [{ type: "text", text: "Permission denied" }] });
        native.idle();
      }
    };
    const agent = agentFor(native);
    const first = await collect(agent);
    expect(finished(first)?.outcome?.type).toBe("interrupt");
    expect(native.sends.flat().some((event) => event.type === "user.tool_confirmation")).toBe(false);
    const second = await collect(agent, { ...input(snapshot(first)), runId: "run-2", resume: [{ interruptId: "approval-call", status: "resolved", payload: { allow: false, denyMessage: "Denied by user" } }] });
    expect(finished(second)?.outcome?.type).toBe("success");
    expect(native.sends.flat().find((event) => event.type === "user.tool_confirmation")?.result).toBe("deny");
    for (const event of [...first, ...second]) expect(EventSchemas.safeParse(event).success).toBe(true);
  });

  it("does not execute server tools again when accepted results are recovered after a lost receipt", async () => {
    const native = new FakeSession();
    const execute = vi.fn(async () => ({ value: 42 }));
    native.onSend = (events) => {
      native.emit({ type: "session.status_running" });
      if (events[0]?.type === "user.message") {
        native.emit({ type: "agent.custom_tool_use", id: "backend-call", name: "lookup", input: {} });
        native.idle("requires_action", ["backend-call"]);
      } else {
        native.emit({ type: "agent.message", content: [{ type: "text", text: "42" }] });
        native.idle();
      }
    };
    const original = native.sendEvents.bind(native);
    native.sendEvents = async (id, events) => {
      const accepted = await original(id, events);
      if (events[0]?.type === "user.custom_tool_result") throw new Error("lost receipt");
      return accepted;
    };
    const agent = agentFor(native, { nativeTools: [], backendTools: [{
      name: "lookup", description: "Read value", parameters: { type: "object" }, validate: (value) => value, execute,
    }] });
    expect((await collect(agent)).at(-1)?.type).toBe(EventType.RUN_ERROR);
    expect(finished(await collect(agent))?.outcome?.type).toBe("success");
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("preserves accepted backend results and cached work across a partial serial delivery failure", async () => {
    const native = new FakeSession();
    const execute = vi.fn(async () => ({ value: 42 }));
    const store = new InMemorySessionStore();
    const writes = vi.spyOn(store, "set");
    native.onSend = (events) => {
      native.emit({ type: "session.status_running" });
      if (events[0]?.type === "user.message") {
        for (const id of ["call-1", "call-2", "call-3"]) {
          native.emit({ type: "agent.custom_tool_use", id, name: "lookup", input: {} });
        }
        native.idle("requires_action", ["call-1", "call-2", "call-3"]);
      } else {
        const remaining = ["call-1", "call-2", "call-3"].filter((id) =>
          !native.history.some((event) => event.custom_tool_use_id === id));
        if (remaining.length) native.idle("requires_action", remaining);
        else {
          native.emit({ type: "agent.message", content: [{ type: "text", text: "All three results received" }] });
          native.idle();
        }
      }
    };
    const send = native.sendEvents.bind(native);
    let failedResult: NativeEvent | undefined;
    native.sendEvents = async (id, events) => {
      if (events[0]?.custom_tool_use_id === "call-2" && !failedResult) {
        failedResult = structuredClone(events[0]);
        throw new Error("Second receipt unavailable");
      }
      return send(id, events);
    };
    const agent = agentFor(native, { sessionStore: store, nativeTools: [], backendTools: [{
      name: "lookup", description: "Read value", parameters: { type: "object" }, validate: (value) => value, execute,
    }] });
    expect((await collect(agent)).at(-1)?.type).toBe(EventType.RUN_ERROR);
    const saved = await store.get(writes.mock.calls.at(-1)![0]);
    expect(saved?.pendingActions["call-1"]?.delivered).toBe(true);
    expect(saved?.pendingActions["call-2"]?.delivered).not.toBe(true);
    expect(saved?.pendingActions["call-3"]?.delivered).not.toBe(true);
    expect(native.sends.flat().some((event) => event.custom_tool_use_id === "call-3")).toBe(false);
    expect(finished(await collect(agent.clone()))?.outcome).toEqual({ type: "success" });
    expect(execute).toHaveBeenCalledTimes(3);
    const results = native.sends.flat().filter((event) => event.type === "user.custom_tool_result");
    expect(results.map((event) => event.custom_tool_use_id)).toEqual(["call-1", "call-2", "call-3"]);
    expect(results[1]).toMatchObject(failedResult!);
  });

  it("fences only the attempted approval after mixed delivery fails and deduplicates explicit resumes", async () => {
    const native = new FakeSession();
    const store = new InMemorySessionStore();
    const writes = vi.spyOn(store, "set");
    const tools: Tool[] = [{ name: "show_card", description: "Show a card", parameters: { type: "object" } }];
    native.onSend = (events) => {
      native.emit({ type: "session.status_running" });
      if (events[0]?.type === "user.message") {
        native.emit({ type: "agent.custom_tool_use", id: "front-1", name: "show_card", input: {} });
        for (const id of ["approval-2", "approval-3"]) {
          native.emit({ type: "agent.tool_use", id, name: "bash", input: { command: "echo test" }, evaluated_permission: "ask" });
        }
        native.idle("requires_action", ["front-1", "approval-2", "approval-3"]);
      } else if (events[0]?.tool_use_id === "approval-3") {
        native.emit({ type: "agent.message", content: [{ type: "text", text: "Both denied" }] });
        native.idle();
      } else native.idle("requires_action", ["approval-2", "approval-3"]);
    };
    const send = native.sendEvents.bind(native);
    const attempts: NativeEvent[] = [];
    native.sendEvents = async (id, events) => {
      attempts.push(...structuredClone(events));
      if (events[0]?.tool_use_id === "approval-2") {
        const checkpoint = (await store.get(fingerprint(["authenticated-user", "agent-test", "thread-1"])))!;
        expect(checkpoint.pendingActions["front-1"]?.delivered).toBe(true);
        expect(checkpoint.pendingActions["approval-2"]?.deliveryAmbiguous).toBe(true);
        expect(checkpoint.pendingActions["approval-3"]?.deliveryAmbiguous).not.toBe(true);
        throw new Error("Approval receipt unavailable");
      }
      return send(id, events);
    };
    const agent = agentFor(native, { sessionStore: store, nativeTools: [] });
    const first = await collect(agent, input([user()], tools));
    const continuation = {
      ...input([...snapshot(first), { id: "front-result", role: "tool" as const, toolCallId: "front-1", content: "Rendered" }], tools),
      resume: ["approval-2", "approval-3", "approval-3"].map((id) => ({
        interruptId: id, status: "resolved" as const, payload: { allow: false },
      })),
    };
    expect((await collect(agent, continuation)).at(-1)?.type).toBe(EventType.RUN_ERROR);
    const saved = await store.get(writes.mock.calls.at(-1)![0]);
    expect(saved?.pendingActions["front-1"]?.delivered).toBe(true);
    expect(saved?.pendingActions["approval-2"]?.deliveryAmbiguous).toBe(true);
    expect(saved?.pendingActions["approval-3"]?.deliveryAmbiguous).not.toBe(true);
    expect(attempts.some((event) => event.tool_use_id === "approval-3")).toBe(false);
    expect((await collect(agent.clone(), continuation)).at(-1)?.code).toBe("APPROVAL_DELIVERY_AMBIGUOUS");
    // A late canonical echo resolves the uncertain receipt without another decision write.
    native.emit(saved!.pendingActions["approval-2"]!.result!, false);
    native.emit({ type: "session.status_idle", stop_reason: { type: "requires_action", event_ids: ["approval-3"] } }, false);
    expect(finished(await collect(agent.clone(), continuation))?.outcome).toEqual({ type: "success" });
    expect(attempts.filter((event) => event.type === "user.tool_confirmation").map((event) => event.tool_use_id))
      .toEqual(["approval-2", "approval-3"]);
    expect(attempts.filter((event) => event.type === "user.tool_confirmation").every((event) => event.result === "deny")).toBe(true);
    const recovered = (await store.get(writes.mock.calls.at(-1)![0]))!;
    for (const id of ["approval-2", "approval-3"]) {
      expect(recovered.pendingActions[id]).toMatchObject({ delivered: true, deliveryAmbiguous: false });
    }
  });

  it("retains the pre-POST approval fence when the receipt and subsequent checkpoint are lost", async () => {
    const native = new FakeSession();
    const store = new InMemorySessionStore();
    native.onSend = () => {
      native.emit({ type: "agent.tool_use", id: "approval", name: "bash", input: {}, evaluated_permission: "ask" });
      native.idle("requires_action", ["approval"]);
    };
    const agent = agentFor(native, { sessionStore: store });
    const first = await collect(agent);
    const request = { ...input(snapshot(first)),
      resume: [{ interruptId: "approval", status: "resolved" as const, payload: { allow: true } }] };
    const set = store.set.bind(store);
    const send = vi.spyOn(native, "sendEvents").mockImplementationOnce(async () => {
      store.set = async () => { throw new Error("Checkpoint unavailable"); };
      throw new Error("Receipt unavailable");
    });
    expect((await collect(agent, request)).at(-1)?.code).toBe("PERSISTENCE_CHECKPOINT_FAILED");
    store.set = set;
    const saved = (await store.get(fingerprint(["authenticated-user", "agent-test", "thread-1"])))!;
    expect(saved.pendingActions.approval).toMatchObject({ deliveryAmbiguous: true });
    expect(saved.pendingActions.approval?.delivered).not.toBe(true);
    expect((await collect(agent.clone(), request)).at(-1)?.code).toBe("APPROVAL_DELIVERY_AMBIGUOUS");
    expect(send).toHaveBeenCalledTimes(1);
    native.emit(saved.pendingActions.approval!.result!, false);
    native.emit({ type: "session.status_idle", stop_reason: { type: "end_turn" } }, false);
    expect(finished(await collect(agent.clone(), request))?.outcome).toEqual({ type: "success" });
    expect(send).toHaveBeenCalledTimes(1);
    expect((await store.get(fingerprint(["authenticated-user", "agent-test", "thread-1"])))?.pendingActions.approval)
      .toMatchObject({ delivered: true, deliveryAmbiguous: false });
  });

  it.each([false, true])("rolls back only uninvoked approval fences (rollback failure: %s)", async (failRollback) => {
    const native = new FakeSession();
    const store = new InMemorySessionStore();
    native.onSend = () => {
      native.emit({ type: "agent.tool_use", id: "approval", name: "bash", input: {}, evaluated_permission: "ask" });
      native.idle("requires_action", ["approval"]);
    };
    const agent = agentFor(native, { sessionStore: store });
    const first = await collect(agent);
    const request = { ...input(snapshot(first)),
      resume: [{ interruptId: "approval", status: "resolved" as const, payload: { allow: true } }] };
    const reached = deferred();
    const release = deferred();
    const set = store.set.bind(store);
    let fenced = false;
    store.set = async (key, record) => {
      if (!fenced && record.pendingActions.approval?.deliveryAmbiguous) {
        fenced = true;
        await set(key, record);
        reached.resolve();
        await release.promise;
        return;
      }
      if (fenced && failRollback) throw new Error("Rollback unavailable");
      await set(key, record);
    };
    const interrupt = deferred();
    const send = vi.spyOn(native, "sendEvents").mockImplementationOnce(async (_id, events) => {
      expect(events[0]?.type).toBe("user.interrupt");
      interrupt.resolve();
      throw new Error("Interrupt unavailable");
    });
    const running = collect(agent, request);
    await reached.promise;
    agent.abortRun();
    await interrupt.promise;
    release.resolve();
    const events = await running;
    expect(events.at(-1)?.code).toBe(failRollback ? "PERSISTENCE_CHECKPOINT_FAILED" : "CANCELLATION_FAILED");
    expect(finished(events)).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);
    store.set = set;
    const saved = (await store.get(fingerprint(["authenticated-user", "agent-test", "thread-1"])))!;
    expect(saved.pendingActions.approval?.deliveryAmbiguous === true).toBe(failRollback);
    native.onSend = () => native.idle();
    const retried = await collect(agent.clone(), request);
    if (failRollback) expect(retried.at(-1)?.code).toBe("APPROVAL_DELIVERY_AMBIGUOUS");
    else expect(finished(retried)?.outcome).toEqual({ type: "success" });
    expect(send).toHaveBeenCalledTimes(failRollback ? 1 : 2);
  });

  it.each(["empty", "wrong-call", "duplicate"])("rejects a %s injected tool receipt instead of finishing delivery", async (kind) => {
    const native = new FakeSession();
    const tools: Tool[] = [{ name: "show_card", description: "Show a card", parameters: { type: "object" } }];
    native.onSend = () => {
      native.emit({ type: "agent.custom_tool_use", id: "call-1", name: "show_card", input: {} });
      native.idle("requires_action", ["call-1"]);
    };
    const agent = agentFor(native, { nativeTools: [] });
    const first = await collect(agent, input([user()], tools));
    native.sendEvents = async (_id, events) => kind === "empty" ? [] :
      kind === "duplicate" ? [events[0]!, events[0]!] : [{ ...events[0]!, custom_tool_use_id: "another-call" }];
    const events = await collect(agent, input([
      ...snapshot(first), { id: "result-1", role: "tool", toolCallId: "call-1", content: "Rendered" },
    ], tools));
    expect(events.at(-1)?.code).toBe("INVALID_ACCEPTANCE_RECEIPT");
    expect(finished(events)).toBeUndefined();
  });

  it("recovers dropped SSE with stream-first history and no duplicate input submission", async () => {
    const native = new FakeSession();
    native.onSend = () => {
      native.emit({ type: "session.status_running" });
      native.emit({ type: "agent.message", content: [{ type: "text", text: "Recovered answer" }] }, false);
      native.emit({ type: "session.status_idle", stop_reason: { type: "end_turn" } }, false);
      native.queue!.end(new AdapterError("STREAM_DISCONNECTED"));
    };
    const events = await collect(agentFor(native));
    expect(native.opens).toBe(2);
    expect(native.sends.flat().filter((event) => event.type === "user.message")).toHaveLength(1);
    expect(finished(events)?.outcome?.type).toBe("success");
    expect(snapshot(events).filter((message) => message.role === "assistant")).toHaveLength(1);
  });

  it.each(["reject", "stall"] as const)("bounds a %s in final close without invalidating success or releasing the lease early", async (kind) => {
    const native = new FakeSession();
    const store = new InMemorySessionStore();
    const onDiagnostic = vi.fn();
    const reached = deferred();
    const release = deferred();
    const open = native.openEvents.bind(native);
    vi.spyOn(native, "openEvents").mockImplementationOnce(async (id, options) => {
      const stream = await open(id, options);
      return { ...stream, close: async () => {
        reached.resolve();
        await release.promise;
        if (kind === "reject") throw new Error("Private close failure");
        await stream.close();
      } };
    });
    const agent = agentFor(native, { sessionStore: store, onDiagnostic, cancellationTimeoutMs: 100 });
    vi.useFakeTimers();
    try {
      let completed = false;
      const events: BaseEvent[] = [];
      const running = lastValueFrom(agent.run(input()).pipe(tap((event) => events.push(event)), toArray()))
        .then((result) => { completed = true; return result; });
      await reached.promise;
      expect(finished(events)?.outcome).toEqual({ type: "success" });
      // Stop after a terminal must not start new provider work during cleanup.
      agent.abortRun();
      expect(native.sends).toHaveLength(1);
      expect((await collect(agent.clone())).at(-1)?.code).toBe("SESSION_BUSY");
      expect(completed).toBe(false);
      if (kind === "reject") release.resolve();
      await vi.advanceTimersByTimeAsync(101);
      expect(completed).toBe(true);
      expect((await running).filter((event) => [EventType.RUN_FINISHED, EventType.RUN_ERROR].includes(event.type)))
        .toMatchObject([{ type: EventType.RUN_FINISHED, outcome: { type: "success" } }]);
      expect(onDiagnostic).toHaveBeenCalledWith({
        code: kind === "reject" ? "STREAM_CLOSE_FAILED" : "STREAM_CLOSE_TIMEOUT", operation: "cleanup",
      });
      expect(finished(await collect(agent.clone()))?.outcome).toEqual({ type: "success" });
      const key = fingerprint(["authenticated-user", "agent-test", "thread-1"]);
      const after = await store.get(key);
      const writes = vi.spyOn(store, "set");
      release.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(writes).not.toHaveBeenCalled();
      expect(await store.get(key)).toEqual(after);
      expect(native.sends).toHaveLength(1);
    } finally {
      release.resolve();
      vi.useRealTimers();
    }
  });

  it("bounds a stalled reconnect close and recovers under the same lease", async () => {
    const native = new FakeSession();
    const store = new InMemorySessionStore();
    const reached = deferred();
    const release = deferred();
    const open = native.openEvents.bind(native);
    vi.spyOn(native, "openEvents").mockImplementationOnce(async (id, options) => {
      const stream = await open(id, options);
      return { ...stream, close: async () => {
        reached.resolve();
        await release.promise;
        await stream.close();
      } };
    });
    native.onSend = () => {
      native.emit({ type: "agent.message", content: [{ type: "text", text: "Recovered" }] }, false);
      native.emit({ type: "session.status_idle", stop_reason: { type: "end_turn" } }, false);
      native.queue!.end(new AdapterError("STREAM_DISCONNECTED"));
    };
    const agent = agentFor(native, { sessionStore: store, cancellationTimeoutMs: 100 });
    vi.useFakeTimers();
    try {
      const running = collect(agent);
      await reached.promise;
      expect((await collect(agent.clone())).at(-1)?.code).toBe("SESSION_BUSY");
      expect(native.opens).toBe(1);
      await vi.advanceTimersByTimeAsync(101);
      expect(finished(await running)?.outcome).toEqual({ type: "success" });
      expect(native.opens).toBe(2);
      expect(native.sends).toHaveLength(1);
      const writes = vi.spyOn(store, "set");
      release.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(writes).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      vi.useRealTimers();
    }
  });

  it("bounds close of a late-open stream without changing the completed run or a newer binding", async () => {
    const native = new FakeSession();
    const store = new InMemorySessionStore();
    const opening = deferred();
    const releaseOpen = deferred();
    const closing = deferred();
    const releaseClose = deferred();
    const onDiagnostic = vi.fn();
    const open = native.openEvents.bind(native);
    vi.spyOn(native, "openEvents").mockImplementationOnce(async (id, options) => {
      const stream = await open(id, options);
      opening.resolve();
      await releaseOpen.promise;
      return { ...stream, close: async () => {
        closing.resolve();
        await releaseClose.promise;
        await stream.close();
      } };
    });
    const agent = agentFor(native, { sessionStore: store, onDiagnostic, turnTimeoutMs: 100, cancellationTimeoutMs: 100 });
    vi.useFakeTimers();
    try {
      const running = collect(agent);
      await opening.promise;
      await vi.advanceTimersByTimeAsync(101);
      const events = await running;
      expect(events.at(-1)?.code).toBe("TURN_TIMEOUT");
      expect(native.sends).toHaveLength(0);
      expect(finished(await collect(agent.clone()))?.outcome).toEqual({ type: "success" });
      const key = fingerprint(["authenticated-user", "agent-test", "thread-1"]);
      const after = await store.get(key);
      const writes = vi.spyOn(store, "set");
      releaseOpen.resolve();
      await closing.promise;
      await vi.advanceTimersByTimeAsync(101);
      expect(onDiagnostic).toHaveBeenCalledWith({ code: "STREAM_CLOSE_TIMEOUT", operation: "cleanup" });
      releaseClose.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(writes).not.toHaveBeenCalled();
      expect(await store.get(key)).toEqual(after);
      expect(events.filter((event) => [EventType.RUN_FINISHED, EventType.RUN_ERROR].includes(event.type))).toHaveLength(1);
      expect(native.sends).toHaveLength(1);
    } finally {
      releaseOpen.resolve();
      releaseClose.resolve();
      vi.useRealTimers();
    }
  });

  it("emits cancellation only after native interruption is accepted and idle is observed", async () => {
    const native = new FakeSession();
    native.onSend = (events) => {
      if (events[0]?.type === "user.interrupt") native.idle();
      else native.emit({ type: "session.status_running" });
    };
    const agent = agentFor(native);
    const events: BaseEvent[] = [];
    await new Promise<void>((resolve) => {
      agent.run(input()).subscribe({
        next: (event) => {
          events.push(event);
          if (event.type === EventType.MESSAGES_SNAPSHOT && native.status === "running") agent.abortRun();
        },
        complete: resolve,
      });
      void vi.waitFor(() => expect(native.status).toBe("running")).then(() => agent.abortRun());
    });
    expect(native.sends.flat().some((event) => event.type === "user.interrupt")).toBe(true);
    expect(finished(events)?.outcome?.type).toBe("cancelled");
  });

  it("rejects edited user history and preserves the existing session", async () => {
    const native = new FakeSession();
    const agent = agentFor(native);
    await collect(agent);
    const events = await collect(agent, input([user("user-1", "Changed history")]));
    expect(events.at(-1)?.code).toBe("HISTORY_EDIT_UNSUPPORTED");
    expect(native.creates).toBe(1);
    expect(native.sends).toHaveLength(1);
  });

  it.each(Object.getOwnPropertyNames(Object.prototype))("treats %s as an own user ledger ID", async (id) => {
    const native = new FakeSession();
    const store = new InMemorySessionStore();
    const agent = agentFor(native, { sessionStore: store });
    const first = await collect(agent, input([user(id)]));
    expect(finished(first)?.outcome).toEqual({ type: "success" });
    expect(finished(await collect(agent.clone(), input(snapshot(first))))?.outcome).toEqual({ type: "success" });
    expect((await collect(agent.clone(), input([user(id, "Edited")]))).at(-1)?.code).toBe("HISTORY_EDIT_UNSUPPORTED");
    expect(native.sends).toHaveLength(1);
    const saved = (await store.get(fingerprint(["authenticated-user", "agent-test", "thread-1"])))!;
    expect(Object.hasOwn(saved.messageLedger, id)).toBe(true);
    expect(saved.messageLedger[id]?.status).toBe("accepted");
    expect(Object.getPrototypeOf(saved.messageLedger)).toBe(Object.prototype);
    expect(snapshot(first).filter((message) => message.role === "user")).toEqual([user(id)]);
  });

  it.each(["non-array", "empty", "duplicate", "wrong-type", "missing-id", "empty-id", "non-string-id"])(
    "rejects a %s prompt receipt before accepting or replacing its ledger identity",
    async (kind) => {
      const native = new FakeSession();
      const store = new InMemorySessionStore();
      const checkpoints: string[] = [];
      const set = store.set.bind(store);
      store.set = async (key, record) => {
        if (record.messageLedger["user-1"]) checkpoints.push(record.messageLedger["user-1"].status);
        await set(key, record);
      };
      let sent!: NativeEvent;
      const send = vi.spyOn(native, "sendEvents").mockImplementationOnce(async (_id, events) => {
        sent = structuredClone(events[0]!);
        if (kind === "non-array") return sent as unknown as NativeEvent[];
        if (kind === "empty") return [];
        if (kind === "duplicate") return [sent, sent];
        return [{ ...sent, ...(kind === "wrong-type" ? { type: "user.interrupt" } :
          { id: kind === "missing-id" ? undefined : kind === "empty-id" ? "" : 42 as unknown as string }) }];
      });
      const agent = agentFor(native, { sessionStore: store });
      const events = await collect(agent);
      expect(events.at(-1)?.code).toBe("INVALID_ACCEPTANCE_RECEIPT");
      expect(finished(events)).toBeUndefined();
      expect(checkpoints).not.toContain("accepted");
      const saved = (await store.get(fingerprint(["authenticated-user", "agent-test", "thread-1"])))!;
      expect(saved.messageLedger["user-1"]).toMatchObject({ status: "ambiguous", event: { id: sent.id } });
      expect((await collect(agent.clone())).at(-1)?.code).toBe("USER_MESSAGE_DELIVERY_AMBIGUOUS");
      expect(send).toHaveBeenCalledTimes(1);
      native.emit(sent, false);
      native.emit({ type: "session.status_idle", stop_reason: { type: "end_turn" } }, false);
      expect(finished(await collect(agent.clone()))?.outcome).toEqual({ type: "success" });
      expect(send).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ["approval", "confirmed"], ["frontend", "confirmed"],
    ["approval", "failed"], ["frontend", "deadline"],
  ] as const)("does not emit a stale %s outcome when Stop is %s during its parked save", async (kind, stop) => {
    const native = new FakeSession();
    const store = new InMemorySessionStore();
    const tools: Tool[] = kind === "frontend" ?
      [{ name: "show_card", description: "Show a card", parameters: { type: "object" } }] : [];
    native.onSend = (events) => {
      if (events[0]?.type === "user.interrupt") {
        if (stop === "confirmed") native.idle();
        return;
      }
      native.emit(kind === "approval" ?
        { type: "agent.tool_use", id: "call", name: "bash", input: {}, evaluated_permission: "ask" } :
        { type: "agent.custom_tool_use", id: "call", name: "show_card", input: {} });
      native.idle("requires_action", ["call"]);
    };
    const reached = deferred();
    const release = deferred();
    const set = store.set.bind(store);
    let idleSaves = 0;
    store.set = async (key, record) => {
      await set(key, record);
      if (record.lastIdle?.stop_reason && ++idleSaves === 2) {
        reached.resolve();
        await release.promise;
      }
    };
    const agent = agentFor(native, { sessionStore: store, nativeTools: [], cancellationTimeoutMs: 100 });
    vi.useFakeTimers();
    try {
      const events: BaseEvent[] = [];
      const running = lastValueFrom(agent.run(input([user()], tools)).pipe(tap((event) => events.push(event)), toArray()));
      await reached.promise;
      if (stop === "failed") vi.spyOn(native, "sendEvents").mockRejectedValueOnce(new Error("Interrupt failed"));
      agent.abortRun();
      await vi.advanceTimersByTimeAsync(stop === "deadline" ? 101 : 0);
      expect(finished(events)).toBeUndefined();
      expect((await collect(agent.clone(), input([user()], tools))).at(-1)?.code).toBe("SESSION_BUSY");
      release.resolve();
      const completed = await running;
      if (stop === "confirmed") expect(finished(completed)?.outcome).toEqual({ type: "cancelled" });
      else {
        expect(finished(completed)).toBeUndefined();
        expect(completed.at(-1)?.code).toBe(stop === "failed" ? "CANCELLATION_FAILED" : "CANCELLATION_NOT_ACKNOWLEDGED");
      }
      expect(completed.filter((event) => [EventType.RUN_FINISHED, EventType.RUN_ERROR].includes(event.type))).toHaveLength(1);
    } finally {
      release.resolve();
      vi.useRealTimers();
    }
  });

  it("rejects unknown terminal reasons instead of reporting success", async () => {
    const native = new FakeSession();
    native.onSend = () => { native.emit({ type: "session.status_running" }); native.idle("unknown_reason"); };
    const events = await collect(agentFor(native));
    expect(events.at(-1)?.code).toBe("UNKNOWN_STOP_REASON");
    expect(finished(events)).toBeUndefined();
  });

  it("does not lose a fatal historical event after a failed reconciliation", async () => {
    const native = new FakeSession();
    native.onSend = () => {
      native.emit({ type: "session.error", error: { message: "native failure" } }, false);
      native.queue!.end(new AdapterError("STREAM_DISCONNECTED"));
    };
    const agent = agentFor(native);
    expect((await collect(agent)).at(-1)?.code).toBe("PROVIDER_TURN_ERROR");
    expect((await collect(agent)).at(-1)?.code).toBe("PROVIDER_TURN_ERROR");
    expect(native.sends).toHaveLength(1);
  });

  it("keeps child history attributed to its native invocation", async () => {
    const native = new FakeSession();
    const original = native.listEvents.bind(native);
    native.listEvents = async (...args: unknown[]) => {
      const scope = args[1] as { threadId?: string } | undefined;
      return scope?.threadId ? { data: [{
        type: "agent.message", id: "child-message", session_thread_id: "child",
        turn_id: "child-turn", content: [{ type: "text", text: "Child answer" }],
      }] } : original();
    };
    native.onSend = () => {
      native.emit({ type: "session.thread_created", session_thread_id: "main", agent_name: "main" });
      native.emit({ type: "session.thread_created", session_thread_id: "child", parent_thread_id: "main", agent_name: "Self" });
      native.emit({ type: "session.thread_status_running", session_thread_id: "child", turn_id: "child-turn", agent_name: "Self" });
      native.emit({ type: "session.thread_status_idle", session_thread_id: "child", stop_reason: { type: "end_turn" } });
      native.idle();
    };
    const events = await collect(agentFor(native));
    expect(finished(events)?.outcome?.type).toBe("success");
    expect(snapshot(events).find((message) => message.id === "byteplus:child-message")?.subagentRunId).toBe("byteplus-child:child:child-turn");
    for (const event of events) expect(EventSchemas.safeParse(event).success).toBe(true);
  });

  it("commits validated state and rejects stale revisions without altering state", async () => {
    const native = new FakeSession();
    const store = new InMemorySessionStore();
    const writes: unknown[] = [];
    const original = store.set.bind(store);
    store.set = async (key, record) => { writes.push(structuredClone(record.state)); await original(key, record); };
    native.onSend = (events) => {
      native.emit({ type: "session.status_running" });
      if (events[0]?.type === "user.message") {
        native.emit({ type: "agent.custom_tool_use", id: "commit", name: "ag_ui_commit_state", input: { state: { counter: 7 }, revision: 0 } });
        native.idle("requires_action", ["commit"]);
      } else {
        native.emit({ type: "agent.custom_tool_use", id: "stale", name: "ag_ui_commit_state", input: { state: { counter: 9 }, revision: 0 } });
        native.idle("requires_action", ["stale"]);
      }
    };
    const events = await collect(agentFor(native, { nativeTools: [], sessionStore: store, sharedState: {
      initial: { counter: 1 }, validate: (value) => value as { counter: number },
    } }));
    expect(events.at(-1)?.code).toBe("STATE_REVISION_CONFLICT");
    expect(writes.at(-1)).toEqual({ counter: 7 });
    expect(events.findLast((event) => event.type === EventType.STATE_SNAPSHOT)?.snapshot).toEqual({ counter: 7 });
  });

  it("recovers artifact metadata after a local reader disconnect", async () => {
    const native = new FakeSession();
    native.onSend = () => {
      native.emit({ type: "agent.message", id: "report", content: [{ type: "text", text: "Report created" }] }, false);
      native.emit({ type: "session.status_idle", stop_reason: { type: "end_turn" } }, false);
      native.queue!.end(new AdapterError("STREAM_DISCONNECTED"));
    };
    const events = await collect(agentFor(native, { resolveArtifacts: async (event) => event.id === "report" ?
      [{ id: "artifact", url: "/artifacts/report" }] : [] }));
    expect(finished(events)?.outcome?.type).toBe("success");
    expect(events.findLast((event) => event.type === EventType.CUSTOM && event.name === "byteplus.artifacts")?.value)
      .toEqual({ artifacts: [{ id: "artifact", url: "/artifacts/report" }] });
  });

  it("interrupts native work while aborting an uncooperative backend handler", async () => {
    const native = new FakeSession();
    let executeStarted!: () => void;
    const started = new Promise<void>((resolve) => { executeStarted = resolve; });
    native.onSend = (events) => {
      if (events[0]?.type === "user.interrupt") { native.idle(); return; }
      native.emit({ type: "agent.custom_tool_use", id: "waiting", name: "wait", input: {} });
      native.idle("requires_action", ["waiting"]);
    };
    const agent = agentFor(native, { nativeTools: [], backendTools: [{
      name: "wait", description: "Wait", parameters: { type: "object" }, validate: (input) => input,
      execute: () => { executeStarted(); return new Promise(() => {}); },
    }] });
    const running = collect(agent);
    await started;
    agent.abortRun();
    const events = await running;
    expect(finished(events)?.outcome?.type).toBe("cancelled");
    expect(native.sends.flat().some((event) => event.type === "user.custom_tool_result")).toBe(false);
  });

  it.each(["cooperative", "uncooperative"])("does not start a %s tool stopped during its execution checkpoint", async (kind) => {
    const native = new FakeSession();
    const store = new InMemorySessionStore();
    const reached = deferred();
    const release = deferred();
    const set = store.set.bind(store);
    store.set = async (key, record) => {
      if (record.pendingActions.waiting?.executionStarted) {
        reached.resolve();
        await release.promise;
      }
      await set(key, record);
    };
    const execute = vi.fn(async (_input, { signal }: { signal: AbortSignal }) => {
      if (kind === "cooperative") signal.throwIfAborted();
      return { sideEffect: true };
    });
    native.onSend = (events) => {
      if (events[0]?.type === "user.interrupt") { native.idle(); return; }
      native.emit({ type: "agent.custom_tool_use", id: "waiting", name: "wait", input: {} });
      native.idle("requires_action", ["waiting"]);
    };
    const agent = agentFor(native, { sessionStore: store, nativeTools: [], backendTools: [{
      name: "wait", description: "Wait", parameters: { type: "object" }, validate: (value) => value, execute,
    }] });
    const running = collect(agent);
    await reached.promise;
    agent.abortRun();
    release.resolve();
    expect(finished(await running)?.outcome).toEqual({ type: "cancelled" });
    expect(execute).not.toHaveBeenCalled();
    expect(native.sends.flat().map((event) => event.type)).toEqual(["user.message", "user.interrupt"]);
  });

  it.each(["failed", "unacknowledged"] as const)(
    "rolls back an uninvoked backend checkpoint after a %s interrupt and permits safe retry",
    async (kind) => {
      const native = new FakeSession();
      const store = new InMemorySessionStore();
      const reached = deferred();
      const release = deferred();
      const interrupt = deferred();
      const set = store.set.bind(store);
      let pause = true;
      store.set = async (key, record) => {
        await set(key, record);
        if (pause && record.pendingActions.waiting?.executionStarted) {
          pause = false;
          reached.resolve();
          await release.promise;
        }
      };
      const execute = vi.fn(async () => ({ sideEffect: true }));
      native.onSend = (events) => {
        if (events[0]?.type === "user.interrupt") {
          native.idle("requires_action", ["waiting"]);
          interrupt.resolve();
        } else if (events[0]?.type === "user.custom_tool_result") native.idle();
        else {
          native.emit({ type: "agent.custom_tool_use", id: "waiting", name: "wait", input: {} });
          native.idle("requires_action", ["waiting"]);
        }
      };
      const send = native.sendEvents.bind(native);
      native.sendEvents = async (id, events) => {
        if (kind === "failed" && events[0]?.type === "user.interrupt") {
          interrupt.resolve();
          throw new Error("Interrupt failed");
        }
        return send(id, events);
      };
      const agent = agentFor(native, { sessionStore: store, nativeTools: [], cancellationTimeoutMs: 100, backendTools: [{
        name: "wait", description: "Wait", parameters: { type: "object" }, validate: (value) => value, execute,
      }] });
      vi.useFakeTimers();
      try {
        const running = collect(agent);
        await reached.promise;
        agent.abortRun();
        await interrupt.promise;
        release.resolve();
        await vi.advanceTimersByTimeAsync(101);
        const events = await running;
        expect(events.at(-1)?.code).toBe(kind === "failed" ? "CANCELLATION_FAILED" : "CANCELLATION_NOT_ACKNOWLEDGED");
        expect(finished(events)).toBeUndefined();
        expect(execute).not.toHaveBeenCalled();
        const saved = (await store.get(fingerprint(["authenticated-user", "agent-test", "thread-1"])))!;
        expect(saved.pendingActions.waiting?.executionStarted).not.toBe(true);
        expect(saved.pendingActions.waiting?.result).toBeUndefined();
        expect(native.sends.flat().some((event) => event.type === "user.custom_tool_result")).toBe(false);
        expect(finished(await collect(agent.clone()))?.outcome).toEqual({ type: "success" });
        expect(execute).toHaveBeenCalledTimes(1);
        expect(native.sends.flat().filter((event) => event.type === "user.message")).toHaveLength(1);
        expect(native.sends.flat().filter((event) => event.type === "user.custom_tool_result")).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(["failed", "unacknowledged"] as const)(
    "gives backend rollback persistence failure precedence over a %s interrupt",
    async (kind) => {
      const native = new FakeSession();
      const store = new InMemorySessionStore();
      const reached = deferred();
      const release = deferred();
      const interrupt = deferred();
      const set = store.set.bind(store);
      let fenced = false;
      store.set = async (key, record) => {
        if (!fenced && record.pendingActions.waiting?.executionStarted) {
          fenced = true;
          await set(key, record);
          reached.resolve();
          await release.promise;
          return;
        }
        if (fenced && record.pendingActions.waiting?.executionStarted !== true) throw new Error("Private storage failure");
        await set(key, record);
      };
      const execute = vi.fn(async () => ({ sideEffect: true }));
      native.onSend = (events) => {
        if (events[0]?.type === "user.interrupt") {
          native.idle("requires_action", ["waiting"]);
          interrupt.resolve();
        } else {
          native.emit({ type: "agent.custom_tool_use", id: "waiting", name: "wait", input: {} });
          native.idle("requires_action", ["waiting"]);
        }
      };
      const send = native.sendEvents.bind(native);
      native.sendEvents = async (id, events) => {
        if (kind === "failed" && events[0]?.type === "user.interrupt") {
          interrupt.resolve();
          throw new Error("Interrupt failed");
        }
        return send(id, events);
      };
      const agent = agentFor(native, { sessionStore: store, nativeTools: [], cancellationTimeoutMs: 100, backendTools: [{
        name: "wait", description: "Wait", parameters: { type: "object" }, validate: (value) => value, execute,
      }] });
      const running = collect(agent);
      await reached.promise;
      agent.abortRun();
      await interrupt.promise;
      release.resolve();
      const events = await running;
      expect(events.at(-1)?.code).toBe("PERSISTENCE_CHECKPOINT_FAILED");
      expect(JSON.stringify(events)).not.toContain("Private storage failure");
      expect(finished(events)).toBeUndefined();
      expect(execute).not.toHaveBeenCalled();
      store.set = set;
      expect((await store.get(fingerprint(["authenticated-user", "agent-test", "thread-1"])))?.pendingActions.waiting?.executionStarted)
        .toBe(true);
      expect((await collect(agent.clone())).at(-1)?.code).toBe("TOOL_EXECUTION_AMBIGUOUS");
      expect(execute).not.toHaveBeenCalled();
    },
  );

  it.each(["throw", "signal"] as const)("keeps actual backend invocation fenced when cancellation causes a %s", async (kind) => {
    const native = new FakeSession();
    const store = new InMemorySessionStore();
    native.onSend = () => {
      native.emit({ type: "agent.custom_tool_use", id: "waiting", name: "wait", input: {} });
      native.idle("requires_action", ["waiting"]);
    };
    const send = native.sendEvents.bind(native);
    native.sendEvents = async (id, events) => {
      if (events[0]?.type === "user.interrupt") throw new Error("Interrupt failed");
      return send(id, events);
    };
    const execute = vi.fn((_input, { signal }: { signal: AbortSignal }): Promise<never> => {
      agent.abortRun();
      if (kind === "signal") signal.throwIfAborted();
      throw new Error("Execution failed after entry");
    });
    const agent = agentFor(native, { sessionStore: store, nativeTools: [], backendTools: [{
      name: "wait", description: "Wait", parameters: { type: "object" }, validate: (value) => value, execute,
    }] });
    const events = await collect(agent);
    expect(events.at(-1)?.code).toBe("CANCELLATION_FAILED");
    expect(finished(events)).toBeUndefined();
    const saved = (await store.get(fingerprint(["authenticated-user", "agent-test", "thread-1"])))!;
    expect(saved.pendingActions.waiting?.executionStarted).toBe(true);
    expect(saved.pendingActions.waiting?.result).toBeUndefined();
    expect((await collect(agent.clone())).at(-1)?.code).toBe("TOOL_EXECUTION_AMBIGUOUS");
    expect(execute).toHaveBeenCalledTimes(1);
    expect(native.sends.flat().some((event) => event.type === "user.custom_tool_result")).toBe(false);
  });

  it.each(["approval", "frontend"] as const)("keeps an unsent %s retryable when Stop interrupts its outbox checkpoint", async (kind) => {
    const native = new FakeSession();
    const store = new InMemorySessionStore();
    const tools: Tool[] = kind === "frontend" ?
      [{ name: "show_card", description: "Show a card", parameters: { type: "object" } }] : [];
    native.onSend = () => {
      native.emit(kind === "approval" ?
        { type: "agent.tool_use", id: "call", name: "bash", input: {}, evaluated_permission: "ask" } :
        { type: "agent.custom_tool_use", id: "call", name: "show_card", input: {} });
      native.idle("requires_action", ["call"]);
    };
    const agent = agentFor(native, { sessionStore: store, nativeTools: [], cancellationTimeoutMs: 100 });
    const first = await collect(agent, input([user()], tools));
    const request = kind === "approval" ? {
      ...input(snapshot(first), tools),
      resume: [{ interruptId: "call", status: "resolved" as const, payload: { allow: true } }],
    } : input([...snapshot(first), { id: "result", role: "tool", toolCallId: "call", content: "Rendered" }], tools);
    const reached = deferred();
    const release = deferred();
    const interrupt = deferred();
    const set = store.set.bind(store);
    let pause = true;
    store.set = async (key, record) => {
      if (pause && record.pendingActions.call?.result) {
        pause = false;
        await set(key, record);
        reached.resolve();
        await release.promise;
      }
      await set(key, record);
    };
    native.onSend = (events) => {
      if (events[0]?.type === "user.interrupt") {
        native.idle("requires_action", ["call"]); // Not acknowledgement of Stop.
        interrupt.resolve();
      } else native.idle();
    };
    vi.useFakeTimers();
    try {
      const running = collect(agent, request);
      await reached.promise;
      agent.abortRun();
      await interrupt.promise;
      release.resolve();
      await vi.advanceTimersByTimeAsync(101);
      const events = await running;
      expect(events.at(-1)?.code).toBe("CANCELLATION_NOT_ACKNOWLEDGED");
      expect(finished(events)).toBeUndefined();
      expect(native.sends.flat().map((event) => event.type)).toEqual(["user.message", "user.interrupt"]);
      const saved = (await store.get(fingerprint(["authenticated-user", "agent-test", "thread-1"])))!;
      expect(saved.pendingActions.call?.result).toBeDefined();
      expect(saved.pendingActions.call?.delivered).not.toBe(true);
      expect(saved.pendingActions.call?.deliveryAmbiguous).not.toBe(true);
      expect(finished(await collect(agent.clone(), request))?.outcome).toEqual({ type: "success" });
      expect(native.sends.flat().filter((event) => event.type ===
        (kind === "approval" ? "user.tool_confirmation" : "user.custom_tool_result"))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fences a deferred prompt when Stop follows acceptance of its frontend continuation", async () => {
    const native = new FakeSession();
    const store = new InMemorySessionStore();
    const tools: Tool[] = [{ name: "show_card", description: "Show a card", parameters: { type: "object" } }];
    native.onSend = () => {
      native.emit({ type: "agent.custom_tool_use", id: "call", name: "show_card", input: {} });
      native.idle("requires_action", ["call"]);
    };
    const agent = agentFor(native, { sessionStore: store, nativeTools: [], cancellationTimeoutMs: 100 });
    const first = await collect(agent, input([user()], tools));
    const reached = deferred();
    const release = deferred();
    const interrupt = deferred();
    const set = store.set.bind(store);
    let pause = true;
    store.set = async (key, record) => {
      if (pause && record.pendingActions.call?.delivered) {
        pause = false;
        await set(key, record);
        reached.resolve();
        await release.promise;
      }
      await set(key, record);
    };
    native.onSend = (events) => {
      if (events[0]?.type === "user.interrupt") { interrupt.resolve(); return; }
      native.idle(); // Queued before the interrupt echo, not a Stop acknowledgement.
    };
    vi.useFakeTimers();
    try {
      let completed = false;
      const running = collect(agent, input([
        ...snapshot(first), { id: "result", role: "tool", toolCallId: "call", content: "Rendered" },
        user("user-2", "Next prompt"),
      ], tools)).then((events) => { completed = true; return events; });
      await reached.promise;
      agent.abortRun();
      await interrupt.promise;
      release.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(native.sends.flat().map((event) => event.type)).toEqual([
        "user.message", "user.custom_tool_result", "user.interrupt",
      ]);
      expect(completed).toBe(false);
      native.idle();
      expect(finished(await running)?.outcome).toEqual({ type: "cancelled" });
      expect((await store.get(fingerprint(["authenticated-user", "agent-test", "thread-1"])))?.messageLedger["user-2"])
        .toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a failed unsent approval checkpoint instead of claiming cancellation", async () => {
    const native = new FakeSession();
    const store = new InMemorySessionStore();
    native.onSend = () => {
      native.emit({ type: "agent.tool_use", id: "approval", name: "bash", input: {}, evaluated_permission: "ask" });
      native.idle("requires_action", ["approval"]);
    };
    const agent = agentFor(native, { sessionStore: store });
    const first = await collect(agent);
    const reached = deferred();
    const release = deferred();
    const set = store.set.bind(store);
    let fenced = false;
    store.set = async (key, record) => {
      if (!fenced && record.pendingActions.approval?.result) {
        fenced = true;
        await set(key, record);
        reached.resolve();
        await release.promise;
        return;
      }
      if (fenced) throw new Error("Checkpoint failed");
      await set(key, record);
    };
    native.onSend = () => native.idle();
    const running = collect(agent, {
      ...input(snapshot(first)), resume: [{ interruptId: "approval", status: "resolved", payload: { allow: true } }],
    });
    await reached.promise;
    agent.abortRun();
    release.resolve();
    const events = await running;
    expect(events.at(-1)?.code).toBe("PERSISTENCE_CHECKPOINT_FAILED");
    expect(finished(events)).toBeUndefined();
    expect(native.sends.flat().map((event) => event.type)).toEqual(["user.message", "user.interrupt"]);
    const saved = (await store.get(fingerprint(["authenticated-user", "agent-test", "thread-1"])))!;
    expect(saved.pendingActions.approval?.result).toBeDefined();
    expect(saved.pendingActions.approval?.deliveryAmbiguous).not.toBe(true);
  });

  it.each(["result", "delivery"])("drains Stop after a backend %s checkpoint without sending the untouched suffix", async (phase) => {
    const native = new FakeSession();
    const store = new InMemorySessionStore();
    const execute = vi.fn(async () => ({ value: 42 }));
    const reached = deferred();
    const release = deferred();
    const set = store.set.bind(store);
    let pause = true;
    store.set = async (key, record) => {
      if (pause && (phase === "delivery" ?
        record.pendingActions["call-1"]?.delivered : record.pendingActions["call-1"]?.result)) {
        pause = false;
        await set(key, record);
        reached.resolve();
        await release.promise;
      }
      await set(key, record);
    };
    native.onSend = (events) => {
      if (events[0]?.type === "user.interrupt") { native.idle(); return; }
      if (events[0]?.type === "user.message") {
        for (const id of ["call-1", "call-2"]) {
          native.emit({ type: "agent.custom_tool_use", id, name: "lookup", input: {} });
        }
        native.idle("requires_action", ["call-1", "call-2"]);
      }
    };
    const agent = agentFor(native, { sessionStore: store, nativeTools: [], backendTools: [{
      name: "lookup", description: "Read value", parameters: { type: "object" }, validate: (value) => value, execute,
    }] });
    const running = collect(agent);
    await reached.promise;
    const checkpoint = (await store.get(fingerprint(["authenticated-user", "agent-test", "thread-1"])))!;
    expect(checkpoint.pendingActions["call-1"]?.result).toBeDefined();
    if (phase === "delivery") {
      expect(checkpoint.pendingActions["call-1"]?.delivered).toBe(true);
      expect(checkpoint.pendingActions["call-2"]?.result).toBeDefined();
    }
    expect(checkpoint.pendingActions["call-2"]?.delivered).not.toBe(true);
    agent.abortRun();
    release.resolve();
    expect(finished(await running)?.outcome).toEqual({ type: "cancelled" });
    expect(native.sends.flat().map((event) => event.type)).toEqual([
      "user.message", ...(phase === "delivery" ? ["user.custom_tool_result"] : []), "user.interrupt",
    ]);
    expect(execute).toHaveBeenCalledTimes(phase === "delivery" ? 2 : 1);
  });

  it("does not acknowledge Stop from an unrelated idle without the accepted interrupt's echo", async () => {
    const native = new FakeSession();
    const submitted = deferred();
    const interrupt = deferred();
    native.onSend = () => { native.emit({ type: "session.status_running" }); submitted.resolve(); };
    const send = native.sendEvents.bind(native);
    native.sendEvents = async (id, events) => {
      if (events[0]?.type !== "user.interrupt") return send(id, events);
      native.sends.push(structuredClone(events));
      native.idle();
      interrupt.resolve();
      return events;
    };
    const agent = agentFor(native, { cancellationTimeoutMs: 100 });
    vi.useFakeTimers();
    try {
      const running = collect(agent);
      await submitted.promise;
      await vi.advanceTimersByTimeAsync(0);
      agent.abortRun();
      await interrupt.promise;
      await vi.advanceTimersByTimeAsync(101);
      const events = await running;
      expect(events.at(-1)?.code).toBe("CANCELLATION_NOT_ACKNOWLEDGED");
      expect(finished(events)).toBeUndefined();
      expect(native.sends.flat().map((event) => event.type)).toEqual(["user.message", "user.interrupt"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["session.status_running", "session.status_rescheduled"])(
    "invalidates a recovered Stop acknowledgement followed by %s",
    async (type) => {
      const native = new FakeSession();
      const store = new InMemorySessionStore();
      const reached = deferred();
      const release = deferred();
      const interrupt = deferred();
      const listEvents = native.listEvents.bind(native);
      native.listEvents = async () => {
        if (native.opens === 2) { reached.resolve(); await release.promise; }
        return listEvents();
      };
      native.onSend = (events) => {
        if (events[0]?.type === "user.interrupt") {
          native.idle();
          native.emit({ type }, false);
          interrupt.resolve();
        } else {
          native.emit({ type: "session.status_running" });
          native.queue!.end(new AdapterError("STREAM_DISCONNECTED"));
        }
      };
      const agent = agentFor(native, { sessionStore: store, cancellationTimeoutMs: 100 });
      vi.useFakeTimers();
      try {
        let completed = false;
        const running = collect(agent).then((events) => { completed = true; return events; });
        await reached.promise;
        agent.abortRun();
        await interrupt.promise;
        release.resolve();
        await vi.advanceTimersByTimeAsync(0);
        const record = await store.get(fingerprint(["authenticated-user", "agent-test", "thread-1"]));
        expect(record?.active).toBe(true);
        expect(completed).toBe(false);
        native.idle();
        expect(finished(await running)?.outcome).toEqual({ type: "cancelled" });
        expect(native.sends.flat().map((event) => event.type)).toEqual(["user.message", "user.interrupt"]);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([
    ["missing", "stop"], ["existing", "stop"],
    ["missing", "timeout"], ["existing", "timeout"],
  ] as const)("releases a stalled %s binding on %s without allowing late mutation", async (binding, cause) => {
    const native = new FakeSession();
    const store = new InMemorySessionStore();
    const agent = agentFor(native, { sessionStore: store, turnTimeoutMs: 100, cancellationTimeoutMs: 100 });
    const first = binding === "existing" ? await collect(agent) : [];
    const request = binding === "existing" ? input([...snapshot(first), user("user-2", "Continue")]) : input();
    const key = fingerprint(["authenticated-user", "agent-test", "thread-1"]);
    const before = await store.get(key);
    const reached = deferred();
    const release = deferred();
    vi.spyOn(store, "get").mockImplementationOnce(async () => {
      reached.resolve();
      await release.promise;
      return before;
    });
    const writes = vi.spyOn(store, "set");
    const creates = native.creates;
    const sends = native.sends.length;
    const opens = native.opens;
    const retry = agent.clone();
    vi.useFakeTimers();
    try {
      let completed = false;
      const running = collect(retry, request).then((events) => { completed = true; return events; });
      await reached.promise;
      if (cause === "stop") retry.abortRun();
      await vi.advanceTimersByTimeAsync(cause === "stop" ? 101 : 201);
      expect(completed).toBe(true);
      const events = await running;
      expect(events.at(-1)?.code).toBe("CANCELLATION_NOT_ACKNOWLEDGED");
      expect(finished(events)).toBeUndefined();
      expect(writes).not.toHaveBeenCalled();
      expect(native.creates).toBe(creates);
      expect(native.sends).toHaveLength(sends);
      expect(native.opens).toBe(opens);
      // The same-thread lease is reusable even while the old store promise is unresolved.
      expect(finished(await collect(retry, request))?.outcome).toEqual({ type: "success" });
      const after = await store.get(key);
      const writeCount = writes.mock.calls.length;
      const createCount = native.creates;
      const sendCount = native.sends.length;
      const openCount = native.opens;
      release.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(writes).toHaveBeenCalledTimes(writeCount);
      expect(native.creates).toBe(createCount);
      expect(native.sends).toHaveLength(sendCount);
      expect(native.opens).toBe(openCount);
      expect(await store.get(key)).toEqual(after);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["creation", "session", "open", "ready", "history"] as const)(
    "bounds uncooperative %s startup and prevents persistence after late completion",
    async (phase) => {
      const native = new FakeSession();
      const store = new InMemorySessionStore();
      const writes = vi.spyOn(store, "set");
      const reached = deferred();
      const release = deferred();
      const closed = vi.fn(async () => {});
      if (phase === "creation") {
        vi.spyOn(native, "createSession").mockImplementationOnce(async () => {
          native.creates += 1;
          reached.resolve();
          await release.promise;
          return { id: "sesn-test", status: "idle" };
        });
      } else if (phase === "session") {
        vi.spyOn(native, "getSession").mockImplementationOnce(async () => {
          reached.resolve();
          await release.promise;
          return { id: "sesn-test", status: "idle" };
        });
      } else if (phase === "history") {
        vi.spyOn(native, "listEvents").mockImplementationOnce(async () => {
          reached.resolve();
          await release.promise;
          return { data: [{ type: "agent.message", id: "late", content: [{ type: "text", text: "Too late" }] }] };
        });
      } else {
        const open = native.openEvents.bind(native);
        vi.spyOn(native, "openEvents").mockImplementationOnce(async (id, options) => {
          const stream = await open(id, options);
          const close = stream.close;
          stream.close = async () => { await closed(); await close(); };
          reached.resolve();
          if (phase === "open") await release.promise;
          else stream.ready = release.promise;
          return stream;
        });
      }
      const agent = agentFor(native, { sessionStore: store, turnTimeoutMs: 100, cancellationTimeoutMs: 100 });
      vi.useFakeTimers();
      try {
        let completed = false;
        const running = collect(agent).then((events) => { completed = true; return events; });
        await reached.promise;
        await vi.advanceTimersByTimeAsync(101);
        expect(completed).toBe(true);
        const events = await running;
        expect(events.at(-1)?.code).toBe(phase === "creation" ? "CANCELLATION_DURING_DELIVERY" : "TURN_TIMEOUT");
        expect(finished(events)).toBeUndefined();
        expect(native.sends).toHaveLength(0);
        const key = fingerprint(["authenticated-user", "agent-test", "thread-1"]);
        const before = await store.get(key);
        const writeCount = writes.mock.calls.length;
        release.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(writes).toHaveBeenCalledTimes(writeCount);
        expect(await store.get(key)).toEqual(before);
        if (["open", "ready"].includes(phase)) expect(closed).toHaveBeenCalledTimes(1);
        if (phase === "creation") {
          expect(before).toMatchObject({ creationPending: true, creationAttempted: true });
          expect((await collect(agent)).at(-1)?.code).toBe("SESSION_CREATION_AMBIGUOUS");
        } else expect(finished(await collect(agent))?.outcome).toEqual({ type: "success" });
        expect(native.creates).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("shares one Stop deadline across binding lookup and an interrupt that ignores its signal", async () => {
    const native = new FakeSession();
    const store = new InMemorySessionStore();
    const agent = agentFor(native, { sessionStore: store, cancellationTimeoutMs: 100 });
    const first = await collect(agent);
    const key = fingerprint(["authenticated-user", "agent-test", "thread-1"]);
    const record = (await store.get(key))!;
    record.active = true;
    record.lastIdle = undefined;
    await store.set(key, record);
    const binding = deferred();
    const releaseBinding = deferred();
    const interrupt = deferred();
    const releaseInterrupt = deferred();
    vi.spyOn(store, "get").mockImplementationOnce(async () => {
      binding.resolve();
      await releaseBinding.promise;
      return record;
    });
    const send = vi.spyOn(native, "sendEvents").mockImplementationOnce(async (_id, events) => {
      interrupt.resolve();
      await releaseInterrupt.promise;
      return events;
    });
    const writes = vi.spyOn(store, "set");
    vi.useFakeTimers();
    try {
      let completed = false;
      const running = collect(agent, input(snapshot(first))).then((events) => { completed = true; return events; });
      await binding.promise;
      agent.abortRun();
      await vi.advanceTimersByTimeAsync(60);
      releaseBinding.resolve();
      await interrupt.promise;
      await vi.advanceTimersByTimeAsync(41);
      expect(completed).toBe(true);
      const events = await running;
      expect(events.at(-1)?.code).toBe("CANCELLATION_NOT_ACKNOWLEDGED");
      expect(finished(events)).toBeUndefined();
      expect(send.mock.calls[0]?.[1]?.[0]?.type).toBe("user.interrupt");
      expect(send.mock.calls[0]?.[2]?.aborted).toBe(true);
      const after = await store.get(key);
      const writeCount = writes.mock.calls.length;
      releaseInterrupt.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(writes).toHaveBeenCalledTimes(writeCount);
      expect(await store.get(key)).toEqual(after);
      native.emit({ type: "session.status_idle", stop_reason: { type: "end_turn" } }, false);
      expect(finished(await collect(agent, input(snapshot(first))))?.outcome).toEqual({ type: "success" });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["pending", "binding"],
    ["ambiguous", "binding"],
    ["pending", "native"],
    ["ambiguous", "native"],
  ] as const)("interrupts an inactive %s prompt stopped during %s lookup", async (status, phase) => {
    const native = new FakeSession();
    const store = new InMemorySessionStore();
    const agent = agentFor(native, { sessionStore: store });
    const first = await collect(agent);
    const request = input([...snapshot(first), user("user-2", "Continue")]);
    vi.spyOn(native, "sendEvents").mockRejectedValueOnce(new Error("User-message receipt unavailable"));
    expect((await collect(agent, request)).at(-1)?.type).toBe(EventType.RUN_ERROR);
    const key = fingerprint(["authenticated-user", "agent-test", "thread-1"]);
    const record = (await store.get(key))!;
    expect(record.active).toBe(false);
    // A crash can retain the pre-write pending checkpoint instead of the ambiguity update.
    record.messageLedger["user-2"]!.status = status;
    await store.set(key, record);
    native.status = "running";
    const reached = deferred();
    const release = deferred();
    if (phase === "binding") {
      const get = store.get.bind(store);
      vi.spyOn(store, "get").mockImplementationOnce(async (key) => {
        reached.resolve();
        await release.promise;
        return get(key);
      });
    } else {
      const getSession = native.getSession.bind(native);
      native.getSession = async () => { reached.resolve(); await release.promise; return getSession(); };
    }
    native.onSend = (events) => {
      expect(events[0]?.type).toBe("user.interrupt");
      native.idle();
    };
    const retry = agent.clone();
    const running = collect(retry, request);
    await reached.promise;
    retry.abortRun();
    release.resolve();
    expect(finished(await running)?.outcome).toEqual({ type: "cancelled" });
    expect(native.status).toBe("idle");
    expect(native.sends.flat().map((event) => event.type)).toEqual(["user.message", "user.interrupt"]);
    expect((await store.get(key))?.messageLedger["user-2"]?.status).toBe(status);
  });

  it("reports a failed interrupt for an inactive uncertain prompt instead of claiming unsubmitted cancellation", async () => {
    const native = new FakeSession();
    const store = new InMemorySessionStore();
    const agent = agentFor(native, { sessionStore: store });
    const first = await collect(agent);
    const request = input([...snapshot(first), user("user-2", "Continue")]);
    const send = vi.spyOn(native, "sendEvents").mockRejectedValueOnce(new Error("User-message receipt unavailable"));
    expect((await collect(agent, request)).at(-1)?.type).toBe(EventType.RUN_ERROR);
    const key = fingerprint(["authenticated-user", "agent-test", "thread-1"]);
    const reached = deferred();
    const release = deferred();
    native.getSession = async () => { reached.resolve(); await release.promise; return { id: "sesn-test", status: "idle" }; };
    send.mockClear().mockRejectedValue(new Error("Interrupt failed"));
    const retry = agent.clone();
    const running = collect(retry, request);
    await reached.promise;
    retry.abortRun();
    release.resolve();
    const events = await running;
    expect(events.at(-1)?.code).toBe("CANCELLATION_FAILED");
    expect(finished(events)).toBeUndefined();
    expect(send.mock.calls[0]?.[1]?.[0]?.type).toBe("user.interrupt");
    expect((await store.get(key))?.messageLedger["user-2"]?.status).toBe("ambiguous");
  });

  it.each(["live", "recovery"] as const)("bounds a pending %s artifact resolver by the Stop deadline and releases the lease", async (source) => {
    const native = new FakeSession();
    const store = new InMemorySessionStore();
    const reached = deferred();
    const interrupt = deferred();
    let hookSignal: AbortSignal | undefined;
    const resolveArtifacts = vi.fn((_event: NativeEvent, context: { signal?: AbortSignal }): Promise<Artifact[]> => {
      hookSignal = context.signal;
      reached.resolve();
      return new Promise<never>(() => {});
    });
    native.onSend = (events) => {
      if (events[0]?.type === "user.interrupt") { native.idle(); interrupt.resolve(); return; }
      native.emit({ type: "session.status_running" });
      native.emit({ type: "agent.message", content: [{ type: "text", text: "Artifact" }] }, source === "live");
      if (source === "recovery") native.queue!.end(new AdapterError("STREAM_DISCONNECTED"));
    };
    const agent = agentFor(native, { sessionStore: store, resolveArtifacts, cancellationTimeoutMs: 100 });
    vi.useFakeTimers();
    try {
      const running = collect(agent);
      await reached.promise;
      agent.abortRun();
      await interrupt.promise;
      await vi.advanceTimersByTimeAsync(101);
      expect((await running).at(-1)?.code).toBe("CANCELLATION_NOT_ACKNOWLEDGED");
      expect(hookSignal?.aborted).toBe(true);
      resolveArtifacts.mockResolvedValue([]);
      expect(finished(await collect(agent.clone()))?.outcome).toEqual({ type: "success" });
      expect(native.sends.flat().map((event) => event.type)).toEqual(["user.message", "user.interrupt"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not report cancellation when a user write has no receipt yet", async () => {
    const native = new FakeSession();
    native.onSend = () => native.emit({ type: "session.status_running" });
    let submitted!: () => void;
    let receipt!: () => void;
    const pending = new Promise<void>((resolve) => { submitted = resolve; });
    const released = new Promise<void>((resolve) => { receipt = resolve; });
    const original = native.sendEvents.bind(native);
    native.sendEvents = async (id, events) => {
      const accepted = await original(id, events);
      submitted();
      await released;
      return accepted;
    };
    const agent = agentFor(native);
    const running = collect(agent);
    await pending;
    agent.abortRun();
    receipt();
    const events = await running;
    expect(events.at(-1)?.code).toBe("CANCELLATION_DURING_DELIVERY");
    expect(finished(events)).toBeUndefined();
    expect(native.sends).toHaveLength(1);
  });

  it.each(["before-commit", "after-commit"])(
    "rolls back an unattempted prompt when stopped during its pending save %s",
    async (phase) => {
      const native = new FakeSession();
      const store = new InMemorySessionStore();
      const agent = agentFor(native, { sessionStore: store });
      const first = await collect(agent);
      const key = fingerprint(["authenticated-user", "agent-test", "thread-1"]);
      const before = (await store.get(key))!;
      const reached = deferred();
      const release = deferred();
      const set = store.set.bind(store);
      let pause = true;
      store.set = async (key, record) => {
        if (pause && record.messageLedger["user-2"]?.status === "pending") {
          pause = false;
          if (phase === "after-commit") await set(key, record);
          reached.resolve();
          await release.promise;
        }
        await set(key, record);
      };
      const retry = { ...input([...snapshot(first), user("user-2", "Continue")]), runId: "run-2" };
      const running = collect(agent, retry);
      await reached.promise;
      agent.abortRun();
      release.resolve();
      const events = await running;
      expect(finished(events)?.outcome).toEqual({ type: "cancelled" });
      expect(native.creates).toBe(1);
      expect(native.sends).toHaveLength(1);
      const rolledBack = (await store.get(key))!;
      expect(rolledBack.sessionId).toBe(before.sessionId);
      expect(rolledBack.messageLedger).toEqual(before.messageLedger);
      expect(rolledBack.messages).toEqual(before.messages);
      expect(rolledBack.active).toBe(before.active);
      expect(rolledBack.lastIdle).toEqual(before.lastIdle);

      const retried = await collect(agent.clone(), retry);
      expect(finished(retried)?.outcome).toEqual({ type: "success" });
      expect(snapshot(retried).filter((message) => message.id === "user-2")).toEqual([user("user-2", "Continue")]);
      expect(finished(await collect(agent.clone(), retry))?.outcome).toEqual({ type: "success" });
      expect(native.creates).toBe(1);
      expect(native.sends.flat().map((event) => event.content)).toEqual([
        [{ type: "text", text: "Hello" }], [{ type: "text", text: "Continue" }],
      ]);
      expect((await store.get(key))?.messageLedger["user-2"]?.status).toBe("accepted");
    },
  );

  it("keeps an uncertain prompt fenced when Stop follows an actual sendEvents invocation", async () => {
    const native = new FakeSession();
    const store = new InMemorySessionStore();
    const agent = agentFor(native, { sessionStore: store });
    const first = await collect(agent);
    const submitted = deferred();
    const release = deferred();
    const send = vi.spyOn(native, "sendEvents").mockImplementationOnce(async () => {
      submitted.resolve();
      await release.promise;
      throw new Error("User-message receipt unavailable");
    });
    const retry = { ...input([...snapshot(first), user("user-2", "Continue")]), runId: "run-2" };
    const running = collect(agent, retry);
    await submitted.promise;
    agent.abortRun();
    release.resolve();
    const events = await running;
    expect(events.at(-1)?.code).toBe("CANCELLATION_DURING_DELIVERY");
    expect(finished(events)).toBeUndefined();
    const record = (await store.get(fingerprint(["authenticated-user", "agent-test", "thread-1"])))!;
    expect(record.sessionId).toBe("sesn-test");
    expect(record.messageLedger["user-2"]?.status).toBe("ambiguous");
    expect(record.messages.filter((message) => message.id === "user-2")).toEqual([user("user-2", "Continue")]);
    expect((await collect(agent.clone(), retry)).at(-1)?.code).toBe("USER_MESSAGE_DELIVERY_AMBIGUOUS");
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[1]?.[0]?.type).toBe("user.message");
    expect(native.creates).toBe(1);
  });

  it.each(["creation", "prompt"])(
    "reports failed %s rollback persistence instead of claiming cancellation",
    async (phase) => {
      const native = new FakeSession();
      const store = new InMemorySessionStore();
      const agent = agentFor(native, { sessionStore: store });
      const first = phase === "prompt" ? await collect(agent) : [];
      const key = fingerprint(["authenticated-user", "agent-test", "thread-1"]);
      const reached = deferred();
      const release = deferred();
      const set = store.set.bind(store);
      let fenced = false;
      store.set = async (key, record) => {
        const pending = phase === "creation" ? record.creationAttempted === true :
          record.messageLedger["user-2"]?.status === "pending";
        if (!fenced && pending) {
          fenced = true;
          await set(key, record);
          reached.resolve();
          await release.promise;
          return;
        }
        if (fenced) throw new Error("Private storage failure");
        await set(key, record);
      };
      const request = phase === "prompt" ?
        input([...snapshot(first), user("user-2", "Continue")]) : input();
      const running = collect(agent, request);
      await reached.promise;
      agent.abortRun();
      release.resolve();
      const events = await running;
      expect(events.at(-1)?.code).toBe("PERSISTENCE_CHECKPOINT_FAILED");
      expect(JSON.stringify(events)).not.toContain("Private storage failure");
      expect(finished(events)).toBeUndefined();
      expect(native.sends).toHaveLength(phase === "prompt" ? 1 : 0);
      expect(native.creates).toBe(phase === "prompt" ? 1 : 0);
      store.set = set;
      const persisted = (await store.get(key))!;
      expect(phase === "creation" ? persisted.creationAttempted :
        persisted.messageLedger["user-2"]?.status).toBe(phase === "creation" ? true : "pending");
      expect((await collect(agent.clone(), request)).at(-1)?.code).toBe(phase === "creation" ?
        "SESSION_CREATION_AMBIGUOUS" : "USER_MESSAGE_DELIVERY_AMBIGUOUS");
      expect(native.sends).toHaveLength(phase === "prompt" ? 1 : 0);
    },
  );

  it("does not create another session after an ambiguous creation response", async () => {
    const native = new FakeSession();
    native.createSession = async () => {
      native.creates += 1;
      throw new Error("Receipt lost after native creation");
    };
    const agent = agentFor(native);
    expect((await collect(agent)).at(-1)?.type).toBe(EventType.RUN_ERROR);
    expect((await collect(agent)).at(-1)?.code).toBe("SESSION_CREATION_AMBIGUOUS");
    expect(native.creates).toBe(1);
    expect(native.sends).toHaveLength(0);
  });

  it.each(["started", "store-get", "store-set-before-commit", "store-set-after-commit"])(
    "allows retry without a creation ambiguity fence when cancelled during %s",
    async (phase) => {
      const native = new FakeSession();
      const store = new InMemorySessionStore();
      const reached = deferred();
      const release = deferred();
      const get = store.get.bind(store);
      const set = store.set.bind(store);
      let pause = true;
      if (phase === "store-get") {
        store.get = async (key) => {
          if (pause) { pause = false; reached.resolve(); await release.promise; }
          return get(key);
        };
      } else if (phase.startsWith("store-set")) {
        store.set = async (key, record) => {
          if (pause) {
            pause = false;
            if (phase === "store-set-after-commit") await set(key, record);
            reached.resolve();
            await release.promise;
          }
          await set(key, record);
        };
      }
      const agent = agentFor(native, { sessionStore: store });
      const events: BaseEvent[] = [];
      const running = new Promise<void>((resolve) => {
        agent.run(input()).subscribe({
          next: (event) => {
            events.push(event);
            if (phase === "started" && event.type === EventType.RUN_STARTED) { agent.abortRun(); reached.resolve(); }
          },
          complete: resolve,
        });
      });
      await reached.promise;
      agent.abortRun();
      release.resolve();
      await running;
      expect(finished(events)?.outcome).toEqual({ type: "cancelled" });
      expect(native.creates).toBe(0);
      expect(native.sends).toHaveLength(0);
      const key = fingerprint(["authenticated-user", "agent-test", "thread-1"]);
      const pending = await get(key);
      if (phase.startsWith("store-set")) expect(pending).toMatchObject({ creationPending: true, creationAttempted: false });
      else expect(pending).toBeUndefined();
      expect(finished(await collect(agent.clone()))?.outcome).toEqual({ type: "success" });
      expect(native.creates).toBe(1);
      expect(native.sends).toHaveLength(1);
    },
  );

  it("keeps legacy pending creation records fenced without an attempted flag", async () => {
    const native = new FakeSession();
    const store = new InMemorySessionStore();
    native.createSession = async () => { native.creates += 1; throw new Error("Lost receipt"); };
    const agent = agentFor(native, { sessionStore: store });
    await collect(agent);
    const key = fingerprint(["authenticated-user", "agent-test", "thread-1"]);
    const record = (await store.get(key))!;
    delete record.creationAttempted;
    await store.set(key, record);
    expect((await collect(agent.clone())).at(-1)?.code).toBe("SESSION_CREATION_AMBIGUOUS");
    expect(native.creates).toBe(1);
  });

  it("preserves the creation ambiguity fence when cancellation follows an actual transport invocation", async () => {
    const native = new FakeSession();
    const store = new InMemorySessionStore();
    const submitted = deferred();
    const release = deferred();
    native.createSession = async () => {
      native.creates += 1;
      submitted.resolve();
      await release.promise;
      throw new Error("Creation receipt unavailable");
    };
    const agent = agentFor(native, { sessionStore: store });
    const running = collect(agent);
    await submitted.promise;
    agent.abortRun();
    release.resolve();
    const events = await running;
    expect(events.at(-1)?.code).toBe("CANCELLATION_DURING_DELIVERY");
    expect(finished(events)).toBeUndefined();
    const record = await store.get(fingerprint(["authenticated-user", "agent-test", "thread-1"]));
    expect(record).toMatchObject({ sessionId: "", creationPending: true, creationAttempted: true });
    expect((await collect(agent.clone())).at(-1)?.code).toBe("SESSION_CREATION_AMBIGUOUS");
    expect(native.creates).toBe(1);
    expect(native.sends).toHaveLength(0);
  });

  it("clears stale idle on a recovered uncertain user echo and waits for its later terminal", async () => {
    const native = new FakeSession();
    const store = new InMemorySessionStore();
    const agent = agentFor(native, { sessionStore: store });
    const first = await collect(agent);
    const send = native.sendEvents.bind(native);
    let uncertain: NativeEvent | undefined;
    native.sendEvents = async (id, events) => {
      uncertain = native.emit(events[0]!, false);
      native.sends.push(structuredClone(events));
      throw new Error("Receipt unavailable before status_running");
    };
    const retry = input([...snapshot(first), user("user-2", "Continue")]);
    expect((await collect(agent.clone(), retry)).at(-1)?.type).toBe(EventType.RUN_ERROR);
    // Recovery must not submit another prompt using the previous turn's idle.
    expect((await collect(agent.clone(), input([...retry.messages, user("user-3", "Too soon")]))).at(-1)?.code)
      .toBe("SESSION_REQUIRES_CONTINUATION");
    native.sendEvents = send;
    const recovered = deferred();
    const events: BaseEvent[] = [];
    let completed = false;
    const running = new Promise<void>((resolve) => {
      agent.clone().run(retry).subscribe({
        next: (event) => { events.push(event); if (event.type === EventType.MESSAGES_SNAPSHOT) recovered.resolve(); },
        complete: () => { completed = true; resolve(); },
      });
    });
    await recovered.promise;
    const record = await store.get(fingerprint(["authenticated-user", "agent-test", "thread-1"]));
    expect(record?.messageLedger["user-2"]).toMatchObject({ status: "accepted", event: { id: uncertain!.id } });
    expect(record?.active).toBe(true);
    expect(record?.lastIdle).toBeUndefined();
    expect(completed).toBe(false);
    expect(finished(events)).toBeUndefined();
    native.emit({ type: "agent.message", content: [{ type: "text", text: "Later answer" }] });
    native.idle();
    await running;
    expect(finished(events)?.outcome).toEqual({ type: "success" });
    expect(native.sends).toHaveLength(2);
    expect(snapshot(events).find((message) => message.content === "Later answer")).toBeDefined();
  });

  it("blocks new work until history confirms an uncertain user-message write", async () => {
    const native = new FakeSession();
    const send = native.sendEvents.bind(native);
    let uncertain: NativeEvent | undefined;
    native.sendEvents = async (id, events) => {
      if (!uncertain) {
        uncertain = structuredClone(events[0]);
        throw new Error("User-message acceptance unknown");
      }
      return send(id, events);
    };
    const agent = agentFor(native);
    expect((await collect(agent)).at(-1)?.type).toBe(EventType.RUN_ERROR);
    const next = input([user(), user("user-2", "Continue")]);
    expect((await collect(agent.clone(), next)).at(-1)?.code).toBe("USER_MESSAGE_DELIVERY_AMBIGUOUS");
    expect(native.creates).toBe(1);
    expect(native.sends).toHaveLength(0);

    // A late persisted echo confirms the original write, without resubmission.
    native.emit(uncertain!, false);
    native.emit({ type: "session.status_idle", stop_reason: { type: "end_turn" } }, false);
    expect(finished(await collect(agent.clone(), next))?.outcome).toEqual({ type: "success" });
    expect(native.sends.flat().filter((event) => event.type === "user.message")).toHaveLength(1);
    expect(native.sends[0]?.[0]?.content).toEqual([{ type: "text", text: "Continue" }]);
  });
});
