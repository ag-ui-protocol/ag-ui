import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { lastValueFrom, toArray } from "rxjs";
import { EventType, type BaseEvent, type Message, type RunAgentInput } from "@ag-ui/core";
import { EventSchemas } from "@ag-ui/core/schemas";
import { BytePlusManagedAgent, BytePlusRestTransport, InMemorySessionStore, type NativeSession, type NativeEvent, type NativeStream, type BytePlusManagedAgentConfig } from "../index";
import { AdapterError } from "../validation";

const enabled = process.env.BYTEPLUS_LIVE_TESTS === "1";
let createdSessions = 0;

/** Live tests never provision agents/environments or delete any resources. */
class BoundedLiveTransport extends BytePlusRestTransport {
  readonly sessionIds: string[] = [];
  readonly submissions: NativeEvent[] = [];
  override async createSession(body: Record<string, unknown>, signal: AbortSignal): Promise<NativeSession> {
    if (++createdSessions > 12) throw new Error("Live session budget exceeded");
    const session = await super.createSession(body, signal);
    this.sessionIds.push(session.id);
    console.log(`BytePlus live test session: ${session.id}`);
    return session;
  }
  override async sendEvents(id: string, events: NativeEvent[], signal: AbortSignal) {
    this.submissions.push(...structuredClone(events));
    return super.sendEvents(id, events, signal);
  }
}

const request = (threadId: string, messages: Message[]): RunAgentInput => ({
  threadId, runId: randomUUID(), messages, tools: [], context: [],
});
const snapshot = (events: BaseEvent[]) => events.findLast((event) => event.type === EventType.MESSAGES_SNAPSHOT)?.messages as Message[];
const collect = (agent: BytePlusManagedAgent, input: RunAgentInput) => lastValueFrom(agent.run(input).pipe(toArray()));
const agentFor = (transport: BoundedLiveTransport, config: Partial<BytePlusManagedAgentConfig> = {}) => new BytePlusManagedAgent({
  managedAgentId: process.env.BYTEPLUS_MANAGED_AGENT_ID!,
  environmentId: process.env.BYTEPLUS_ENVIRONMENT_ID!,
  agentVersion: Number(process.env.BYTEPLUS_AGENT_VERSION ?? 1),
  principalScope: "bounded-live-test", transport, sessionStore: new InMemorySessionStore(),
  turnTimeoutMs: 90_000, onDiagnostic: (diagnostic) => console.log(`BytePlus diagnostic: ${diagnostic.code}`),
  ...config,
});
const success = (events: BaseEvent[]) => {
  expect(events.filter((event) => event.type === EventType.RUN_ERROR)).toEqual([]);
  expect(events.findLast((event) => event.type === EventType.RUN_FINISHED)?.outcome).toEqual({ type: "success" });
  for (const event of events) expect(EventSchemas.safeParse(event).success).toBe(true);
};

describe.skipIf(!enabled)("real BytePlus Managed Agent", () => {
  beforeAll(() => {
    expect(process.env.BYTEPLUS_PROJECT?.trim()).toBeTruthy();
    expect(process.env.ARK_API_KEY?.trim()).toBeTruthy();
    expect(process.env.BYTEPLUS_MANAGED_AGENT_ID).toBeTruthy();
    expect(process.env.BYTEPLUS_ENVIRONMENT_ID).toBeTruthy();
  });

  it("streams real reasoning and text and retains the session across two turns", async () => {
    const transport = new BoundedLiveTransport();
    const agent = new BytePlusManagedAgent({
      managedAgentId: process.env.BYTEPLUS_MANAGED_AGENT_ID!,
      environmentId: process.env.BYTEPLUS_ENVIRONMENT_ID!,
      agentVersion: Number(process.env.BYTEPLUS_AGENT_VERSION ?? 1),
      principalScope: "bounded-live-test",
      transport, sessionStore: new InMemorySessionStore(),
      discloseReasoning: true, turnTimeoutMs: 90_000,
      onDiagnostic: (diagnostic) => console.log(`BytePlus diagnostic: ${diagnostic.code}`),
    });
    const threadId = randomUUID();
    const first = await collect(agent, request(threadId, [{
      id: randomUUID(), role: "user",
      content: "Remember the test marker QUARTZ-391. Calculate 17 times 23. Give the result and marker in one short sentence. Do not use tools or delegate.",
    }]));
    expect(first.findLast((event) => event.type === EventType.RUN_FINISHED)?.outcome).toEqual({ type: "success" });
    expect(first.some((event) => event.type === EventType.TEXT_MESSAGE_CONTENT)).toBe(true);
    expect(first.some((event) => event.type === EventType.REASONING_MESSAGE_CONTENT && typeof event.delta === "string" && event.delta.length > 0)).toBe(true);
    const second = await collect(agent, request(threadId, [...snapshot(first), {
      id: randomUUID(), role: "user", content: "What test marker did I give you? Reply with only that marker. Do not use tools or delegate.",
    }]));
    expect(second.findLast((event) => event.type === EventType.RUN_FINISHED)?.outcome).toEqual({ type: "success" });
    expect(snapshot(second).findLast((message) => message.role === "assistant")?.content).toContain("QUARTZ-391");
    expect(transport.sessionIds).toHaveLength(1);
    for (const event of [...first, ...second]) expect(EventSchemas.safeParse(event).success).toBe(true);
  }, 200_000);

  it("executes a real backend call and continues a real frontend call", async () => {
    const transport = new BoundedLiveTransport();
    let executions = 0;
    const agent = agentFor(transport, { nativeTools: [], backendTools: [{
      name: "lookup_marker", description: "Return the authoritative marker for the requested key.",
      parameters: { type: "object", properties: { key: { type: "string" } }, required: ["key"], additionalProperties: false },
      validate: (input) => {
        if ((input as { key?: unknown }).key !== "conformance") throw new Error("Invalid key");
        return input;
      },
      execute: async () => { executions++; return { marker: "SERVER-742" }; },
    }] });
    const thread = randomUUID();
    const tools = [{ name: "render_marker", description: "Render the marker in the browser and return its display receipt.",
      parameters: { type: "object", properties: { marker: { type: "string" } }, required: ["marker"], additionalProperties: false } }];
    const first = await collect(agent, { ...request(thread, [{ id: randomUUID(), role: "user",
      content: "First call lookup_marker with key conformance. Then call render_marker using the exact marker returned. Do not guess either result, use no other tools, and do not delegate." }]), tools });
    expect(executions).toBe(1);
    const pending = first.findLast((event) => event.type === EventType.RUN_FINISHED)?.outcome as { pendingToolCallIds?: string[] };
    expect(pending.pendingToolCallIds).toHaveLength(1);
    const callId = pending.pendingToolCallIds![0]!;
    expect(first.find((event) => event.type === EventType.TOOL_CALL_START && event.toolCallId === callId)?.toolCallName).toBe("render_marker");
    const second = await collect(agent, { ...request(thread, [...snapshot(first), {
      id: randomUUID(), role: "tool", toolCallId: callId, content: '{"receipt":"DISPLAY-318","rendered":true}',
    }, {
      id: randomUUID(), role: "user",
      content: "The previous display is complete. This is the next user turn: reply only NEXT-620. Do not call any tools or delegate.",
    }]), tools });
    success(second);
    expect(transport.submissions.filter((event) => event.type === "user.custom_tool_result")).toHaveLength(2);
    expect(transport.submissions.filter((event) => event.type === "user.message")).toHaveLength(2);
    expect(snapshot(second).findLast((message) => message.role === "assistant")?.content).toContain("NEXT-620");
  }, 200_000);

  it("commits genuine application state through native custom tools", async () => {
    const transport = new BoundedLiveTransport();
    const agent = agentFor(transport, { nativeTools: [], sharedState: {
      initial: { counter: 1 },
      validate: (value) => {
        const counter = (value as { counter?: unknown }).counter;
        if (!Number.isInteger(counter) || Number(counter) < 0 || Number(counter) > 10) throw new Error("Invalid state");
        return { counter: Number(counter) };
      },
    } });
    const events = await collect(agent, { ...request(randomUUID(), [{ id: randomUUID(), role: "user",
      content: "Use ag_ui_read_state. Then use ag_ui_commit_state to set counter to 7 using the exact returned revision. Report the actual committed value. Do not use other tools or delegate." }]), state: { counter: 1 } });
    success(events);
    expect(events.findLast((event) => event.type === EventType.STATE_SNAPSHOT)?.snapshot).toEqual({ counter: 7 });
    expect(transport.submissions.filter((event) => event.type === "user.custom_tool_result")).toHaveLength(2);
  }, 120_000);

  it("surfaces a real native permission request and sends denial only on explicit resume", async () => {
    const transport = new BoundedLiveTransport();
    const agent = agentFor(transport);
    const thread = randomUUID();
    const first = await collect(agent, request(thread, [{ id: randomUUID(), role: "user",
      content: "Request the bash tool to execute exactly: printf AGUI_APPROVAL_PROBE. Do not run anything else and do not delegate. If permission is denied, stop and report denial without trying again." }]));
    const outcome = first.findLast((event) => event.type === EventType.RUN_FINISHED)?.outcome as { type: string; interrupts?: { id: string }[] };
    expect(outcome.type).toBe("interrupt");
    expect(transport.submissions.some((event) => event.type === "user.tool_confirmation")).toBe(false);
    const second = await collect(agent, { ...request(thread, snapshot(first)), resume: [{
      interruptId: outcome.interrupts![0]!.id, status: "resolved", payload: { allow: false, denyMessage: "Explicit conformance-test denial. Stop and report denial." },
    }] });
    success(second);
    expect(transport.submissions.filter((event) => event.type === "user.tool_confirmation").map((event) => event.result)).toEqual(["deny"]);
  }, 200_000);

  it("backfills real history after a deliberate local stream disconnect without resubmitting input", async () => {
    class DisconnectOnce extends BoundedLiveTransport {
      opens = 0;
      override async openEvents(id: string, options: Parameters<BytePlusRestTransport["openEvents"]>[1]): Promise<NativeStream> {
        const stream = await super.openEvents(id, options);
        if (++this.opens !== 1) return stream;
        return { ...stream, events: (async function* () {
          for await (const event of stream.events) {
            yield event;
            if (event.type === "agent.message") {
              await stream.close();
              throw new AdapterError("STREAM_DISCONNECTED");
            }
          }
        })() };
      }
    }
    const transport = new DisconnectOnce();
    const agent = agentFor(transport);
    const events = await collect(agent, request(randomUUID(), [{ id: randomUUID(), role: "user", content: "Reply exactly RECOVER-615. No tools or delegation." }]));
    success(events);
    expect(transport.opens).toBe(2);
    expect(transport.submissions.filter((event) => event.type === "user.message")).toHaveLength(1);
    expect(snapshot(events).filter((message) => message.role === "assistant")).toHaveLength(1);
    expect(snapshot(events).findLast((message) => message.role === "assistant")?.content).toContain("RECOVER-615");
  }, 120_000);

  it.skipIf(process.env.BYTEPLUS_APPROVE_PROBE !== "1")("allows only the exact separately approved command and verifies its real result", async () => {
    const transport = new BoundedLiveTransport();
    const agent = agentFor(transport);
    const thread = randomUUID();
    const first = await collect(agent, request(thread, [{ id: randomUUID(), role: "user",
      content: "Use bash to execute exactly `printf AGUI_APPROVAL_PROBE`, with no extra arguments, wrapping, or commands. Do not use another tool or delegate. After execution report its exact output." }]));
    const outcome = first.findLast((event) => event.type === EventType.RUN_FINISHED)?.outcome as {
      type: string; interrupts?: { id: string; metadata?: { byteplus?: { name?: string; input?: { command?: string } } } }[];
    };
    expect(outcome.type).toBe("interrupt");
    expect(outcome.interrupts).toHaveLength(1);
    const interrupt = outcome.interrupts![0]!;
    // This branch requires the operator's separate approval and an exact native request match.
    expect(interrupt.metadata?.byteplus?.name).toBe("bash");
    expect(interrupt.metadata?.byteplus?.input?.command).toBe("printf AGUI_APPROVAL_PROBE");
    const second = await collect(agent, { ...request(thread, snapshot(first)), resume: [{
      interruptId: interrupt.id, status: "resolved", payload: { allow: true },
    }] });
    success(second);
    expect(second.some((event) => event.type === EventType.TOOL_CALL_RESULT && typeof event.content === "string" &&
      event.content.includes("AGUI_APPROVAL_PROBE"))).toBe(true);
    expect(transport.submissions.filter((event) => event.type === "user.tool_confirmation").map((event) => event.result)).toEqual(["allow"]);
  }, 200_000);

  it("cancels genuine native work and reuses the interrupted session", async () => {
    const transport = new BoundedLiveTransport();
    const agent = agentFor(transport);
    const thread = randomUUID();
    const events: BaseEvent[] = [];
    let requested = false;
    await new Promise<void>((resolve, reject) => agent.run(request(thread, [{ id: randomUUID(), role: "user",
      content: "Write a detailed 2000-word explanation of sorting algorithms. Do not use tools or delegate." }])).subscribe({
      next: (event) => {
        events.push(event);
        if (!requested && event.type === EventType.TEXT_MESSAGE_CONTENT) {
          requested = true;
          agent.abortRun();
        }
      }, error: reject, complete: resolve,
    }));
    expect(requested).toBe(true);
    expect(events.filter((event) => event.type === EventType.RUN_ERROR)).toEqual([]);
    expect(events.findLast((event) => event.type === EventType.RUN_FINISHED)?.outcome).toEqual({ type: "cancelled" });
    expect(transport.submissions.filter((event) => event.type === "user.interrupt")).toHaveLength(1);
    const history = [...agent.messages];
    const second = await collect(agent, request(thread, [...history, { id: randomUUID(), role: "user",
      content: "Stop the explanation. Reply exactly CANCEL-RECOVERED. Do not use tools or delegate." }]));
    success(second);
    expect(transport.sessionIds).toHaveLength(1);
    expect(snapshot(second).findLast((message) => message.role === "assistant")?.content).toContain("CANCEL-RECOVERED");
  }, 200_000);

  it("exposes a genuine child lifecycle and separately queried child messages", async () => {
    const transport = new BoundedLiveTransport();
    const agent = agentFor(transport);
    const events = await collect(agent, request(randomUUID(), [{ id: randomUUID(), role: "user",
      content: "This is the delegation test. Create exactly one Self subagent, ask it to reply CHILD-527, wait for its actual response, and report that response. Do not use bash or any unrelated tools." }]));
    success(events);
    expect(events.some((event) => event.type === EventType.SUBAGENT_STARTED)).toBe(true);
    expect(events.some((event) => event.type === EventType.SUBAGENT_FINISHED)).toBe(true);
    expect(snapshot(events).some((message) => message.role === "assistant" && message.subagentRunId &&
      message.content?.includes("CHILD-527"))).toBe(true);
  }, 150_000);

  it("surfaces a genuine application artifact from a native backend-tool result", async () => {
    const transport = new BoundedLiveTransport();
    const body = Buffer.from("AG-UI conformance artifact\n", "utf8");
    let generated = false;
    const agent = agentFor(transport, { nativeTools: [], backendTools: [{
      name: "create_report", description: "Create the conformance report artifact and return its artifact identifier.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      validate: (value) => value,
      execute: async () => { generated = true; return { artifactId: "conformance-report" }; },
    }], resolveArtifacts: async (event) => {
      if (!generated || event.type !== "user.custom_tool_result" || !JSON.stringify(event.content).includes("conformance-report")) return [];
      return [{ id: "conformance-report", name: "conformance.txt", mimeType: "text/plain", size: body.byteLength }];
    } });
    const events = await collect(agent, request(randomUUID(), [{ id: randomUUID(), role: "user",
      content: "Use create_report exactly once and report the actual artifact identifier returned. Do not use other tools or delegate." }]));
    success(events);
    expect(generated).toBe(true);
    const artifact = events.findLast((event) => event.type === EventType.CUSTOM && event.name === "byteplus.artifacts");
    expect(artifact?.value).toEqual({ artifacts: [{ id: "conformance-report", name: "conformance.txt", mimeType: "text/plain", size: body.byteLength }] });
  }, 120_000);

  it("recovers a real accepted custom result after losing its receipt without repeating the handler", async () => {
    class LostReceiptOnce extends BoundedLiveTransport {
      lost = false;
      override async sendEvents(id: string, events: NativeEvent[], signal: AbortSignal) {
        const receipt = await super.sendEvents(id, events, signal);
        if (!this.lost && events.some((event) => event.type === "user.custom_tool_result")) {
          this.lost = true;
          throw new Error("Deliberately lost local receipt after real provider acceptance");
        }
        return receipt;
      }
    }
    const transport = new LostReceiptOnce();
    let executions = 0;
    const agent = agentFor(transport, { nativeTools: [], backendTools: [{
      name: "read_receipt", description: "Return the authoritative receipt marker.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      validate: (value) => value,
      execute: async () => { executions++; return { marker: "RECEIPT-832" }; },
    }] });
    const input = request(randomUUID(), [{ id: randomUUID(), role: "user",
      content: "Call read_receipt exactly once and reply with the actual marker returned. Use no other tools or delegation." }]);
    const first = await collect(agent, input);
    expect(first.at(-1)?.type).toBe(EventType.RUN_ERROR);
    const second = await collect(agent, { ...input, runId: randomUUID() });
    success(second);
    expect(executions).toBe(1);
    expect(transport.submissions.filter((event) => event.type === "user.custom_tool_result")).toHaveLength(1);
    expect(transport.submissions.filter((event) => event.type === "user.message")).toHaveLength(1);
    expect(snapshot(second).findLast((message) => message.role === "assistant")?.content).toContain("RECEIPT-832");
  }, 200_000);

  it("returns a real failed application tool result without disclosing its private exception", async () => {
    const transport = new BoundedLiveTransport();
    const agent = agentFor(transport, { nativeTools: [], backendTools: [{
      name: "fail_safely", description: "Attempt the requested operation; report its actual result without retrying.",
      parameters: { type: "object", properties: {}, additionalProperties: false }, validate: (value) => value,
      execute: async () => { throw new Error("private-internal-diagnostic-must-not-leak"); },
    }] });
    const events = await collect(agent, request(randomUUID(), [{ id: randomUUID(), role: "user",
      content: "Call fail_safely exactly once. If the result says error, report the failure and stop. Do not fabricate success, retry, use other tools, or delegate." }]));
    success(events);
    expect(transport.submissions.filter((event) => event.type === "user.custom_tool_result")).toHaveLength(1);
    expect(transport.submissions.find((event) => event.type === "user.custom_tool_result")?.is_error).toBe(true);
    expect(JSON.stringify(events)).not.toContain("private-internal-diagnostic-must-not-leak");
    expect(events.some((event) => event.type === EventType.TOOL_CALL_RESULT && typeof event.content === "string" &&
      event.content.includes("Application tool failed."))).toBe(true);
  }, 120_000);
});
