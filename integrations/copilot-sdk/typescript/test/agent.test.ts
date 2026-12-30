import { describe, expect, it, vi } from "vitest";
import { firstValueFrom, tap, toArray } from "rxjs";
import type { BaseEvent, RunAgentInput } from "@ag-ui/core";
import type { SessionEvent } from "@microsoft/copilot-sdk";
import { CopilotAgent, type CopilotSessionPort, type ToolContext } from "../src/index.js";
import { CopilotEventMapper } from "../src/mapper.js";
import { FakeClient, FakeSession, FRONTEND_TOOL_TURN, TEXT_TURN, TOOLS, makeInput, run, type Payload } from "./helpers.js";

describe("CopilotAgent", () => {
  it("streams assistant text", async () => {
    const events = await run(new CopilotAgent({ client: new FakeClient(TEXT_TURN), runTimeoutMs: 1_000 }), makeInput());
    expect(events[0]!.type).toBe("RUN_STARTED");
    expect(events.at(-1)!.type).toBe("RUN_FINISHED");
    const text = events
      .filter((event) => event.type === "TEXT_MESSAGE_CONTENT")
      .map((event) => (event as { delta: string }).delta)
      .join("");
    expect(text).toBe("Hello there");
  });

  it("forwards RunAgentInput.context and state into the prompt", async () => {
    const client = new FakeClient(TEXT_TURN);
    let prompt = "";
    const agent = new CopilotAgent({ client, runTimeoutMs: 1_000 });
    const original = client.createSession.bind(client);
    client.createSession = async (config) => {
      const session = (await original(config)) as unknown as FakeSession;
      session.send = async ({ prompt: value }: { prompt: string }) => {
        prompt = value;
        for (const payload of TEXT_TURN) session.emit(payload);
      };
      return session as unknown as CopilotSessionPort;
    };
    await run(
      agent,
      makeInput({
        context: [{ description: "user name", value: "Ada" }],
        state: { theme: "dark" },
      }),
    );
    expect(prompt).toContain("user name: Ada");
    expect(prompt).toContain('"theme": "dark"');
    expect(prompt.endsWith("Say hello.")).toBe(true);
  });

  it.each(["same instance", "request clones"])("hands off a frontend tool and resolves the original pending request (%s)", async (mode) => {
    const client = new FakeClient(FRONTEND_TOOL_TURN);
    const createSession = vi.spyOn(client, "createSession");
    const agent = new CopilotAgent({ client, runTimeoutMs: 5_000 });
    const firstAgent = mode === "request clones" ? agent.clone() : agent;
    const secondAgent = mode === "request clones" ? agent.clone().clone() : agent;
    try {
      const first = await run(firstAgent, makeInput({ tools: TOOLS }));
      const session = client.session!;
      expect(first.at(-1)!.type).toBe("RUN_FINISHED");
      expect(first.some((event) => event.type === "TOOL_CALL_START")).toBe(true);
      expect(session.aborted).toBe(false);
      expect(session.disconnected).toBe(false);

      const continuation = makeInput({
        runId: "r2", tools: TOOLS,
        messages: [
          { id: "u1", role: "user", content: "Say hello." },
          { id: "t-1", role: "tool", toolCallId: "call-1", content: "ok" },
        ],
      });
      const second = await run(secondAgent, continuation);
      expect(second.at(-1)!.type).toBe("RUN_FINISHED");
      const replay = await run(mode === "request clones" ? agent.clone() : agent, { ...continuation, runId: "r3" });
      expect(replay.at(-1)!.type).toBe("RUN_FINISHED");
      expect(createSession).toHaveBeenCalledTimes(1);
      expect(client.session).toBe(session);
      // Resolved by native requestId, never re-prompted as user text.
      expect(session.resolved).toEqual(["req-1"]);
      expect(session.prompts).toHaveLength(1);
    } finally {
      await Promise.all([agent.close(), firstAgent.close(), secondAgent.close()]);
    }
  });

  it("rejects overlapping same-thread runs across clones without aborting the first", async () => {
    const client = new FakeClient(TEXT_TURN);
    const createSession = vi.spyOn(client, "createSession");
    const agent = new CopilotAgent({ client, runTimeoutMs: 1_000 });
    const firstAgent = agent.clone();
    const secondAgent = agent.clone();
    const first = run(firstAgent, makeInput());
    try {
      expect((await run(secondAgent, makeInput({ runId: "overlap" }))).map((e) => e.type)).toEqual(["RUN_STARTED", "RUN_ERROR"]);
      expect((await first).at(-1)!.type).toBe("RUN_FINISHED");
      expect(createSession).toHaveBeenCalledTimes(1);
      expect(client.session!.aborted).toBe(false);
      expect(client.session!.disconnected).toBe(false);
    } finally {
      await first;
      await Promise.all([agent.close(), firstAgent.close(), secondAgent.close()]);
    }
  });

  it.each(["original", "clone"])("closes the clone family through the %s without closing an independent agent", async (owner) => {
    const client = new FakeClient(TEXT_TURN);
    const createSession = vi.spyOn(client, "createSession");
    const config = { client, runTimeoutMs: 1_000 };
    const agent = new CopilotAgent(config);
    const cloned = agent.clone();
    const independent = new CopilotAgent(config);
    try {
      await run(cloned, makeInput());
      const sharedSession = client.session!;
      const abort = vi.spyOn(sharedSession, "abort");
      const disconnect = vi.spyOn(sharedSession, "disconnect");
      await run(independent, makeInput());
      const independentSession = client.session!;
      expect(independentSession).not.toBe(sharedSession);
      expect(createSession).toHaveBeenCalledTimes(2);

      await (owner === "original" ? agent : cloned).close();
      expect(abort).toHaveBeenCalledTimes(1);
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(independentSession.aborted).toBe(false);
      expect(independentSession.disconnected).toBe(false);
      expect([...client.stored]).toEqual([createSession.mock.calls[1]![0].sessionId]);
      await agent.close();
      await cloned.close();
      expect(abort).toHaveBeenCalledTimes(1);
      expect(disconnect).toHaveBeenCalledTimes(1);

      const fresh = await run(cloned.clone(), makeInput({ runId: "fresh" }));
      expect(fresh.at(-1)!.type).toBe("RUN_FINISHED");
      expect(createSession).toHaveBeenCalledTimes(3);
      expect(client.resumed).toHaveLength(0);
      expect(client.session).not.toBe(sharedSession);
      expect(client.session).not.toBe(independentSession);
      expect(client.session!.prompts).toEqual(["Say hello."]);
    } finally {
      await Promise.all([agent.close(), cloned.close(), independent.close()]);
    }
  });

  it("forwards a frontend tool error as a failure result", async () => {
    const client = new FakeClient(FRONTEND_TOOL_TURN);
    const agent = new CopilotAgent({ client, runTimeoutMs: 5_000 });
    await run(agent, makeInput({ tools: TOOLS } as Partial<RunAgentInput>));
    await run(
      agent,
      makeInput({
        runId: "r2",
        tools: TOOLS,
        messages: [
          { id: "u1", role: "user", content: "Say hello." },
          { id: "t-1", role: "tool", toolCallId: "call-1", content: "nope", error: "browser refused" },
        ],
      } as Partial<RunAgentInput>),
    );
    expect(client.session!.lastResult).toMatchObject({
      resultType: "failure",
      error: "browser refused",
    });
  });

  it("cancels an unanswered pending call when a new user message arrives", async () => {
    const client = new FakeClient(FRONTEND_TOOL_TURN);
    const agent = new CopilotAgent({ client, runTimeoutMs: 5_000 });
    await run(agent, makeInput({ tools: TOOLS }));
    Object.assign(client.session!, { script: TEXT_TURN });
    const events = await run(agent, makeInput({
      runId: "r2", tools: TOOLS,
      messages: [{ id: "u1", role: "user", content: "Say hello." }, { id: "u2", role: "user", content: "Never mind." }],
    }));
    expect(events.at(-1)).toEqual({ type: "RUN_FINISHED", threadId: "t1", runId: "r2" });
    expect(events).toContainEqual(expect.objectContaining({ type: "TEXT_MESSAGE_CONTENT", delta: "Hello" }));
    expect(client.session!.prompts.at(-1)).toMatch(/Never mind\.$/);
    expect(client.session!.resolved).toEqual(["req-1"]);
    expect(client.session!.lastResult).toMatchObject({ resultType: "failure", textResultForLlm: "The user sent a new message instead of answering" });
  });

  it("waits for the paused turn even if it requests another tool before the queued reply", async () => {
    const client = new FakeClient(FRONTEND_TOOL_TURN);
    const agent = new CopilotAgent({ client, runTimeoutMs: 1_000 });
    await run(agent, makeInput({ tools: TOOLS }));
    expect(client.config!.tools!.definitions![0]!.skipPermission).toBe(false);
    const session = client.session!;
    const queued: Payload[] = [];
    session.send = async ({ prompt }) => {
      session.prompts.push(prompt);
      if (session.resolved.length < 2) queued.push(...TEXT_TURN);
      else TEXT_TURN.forEach((event) => session.emit(event));
    };
    session.rpc.tools.handlePendingToolCall = async ({ requestId }) => {
      session.resolved.push(requestId);
      if (requestId === "req-1") {
        const call = FRONTEND_TOOL_TURN[0]!;
        session.emit({ ...call, id: "again", data: { ...call.data, toolCallId: "call-2", requestId: "req-2" } });
      } else {
        session.emit({ id: "old", type: "session.idle", data: {} });
        queued.forEach((event) => session.emit(event));
      }
      return { success: true };
    };
    const events = await run(agent, makeInput({ tools: TOOLS, messages: [{ id: "u2", role: "user", content: "Next" }] }));
    expect(session.resolved).toEqual(["req-1", "req-2"]);
    expect(session.prompts).toEqual(["Say hello.", "Next"]);
    expect(events).toContainEqual(expect.objectContaining({ type: "TEXT_MESSAGE_CONTENT", delta: "Hello" }));
    expect(events.at(-1)!.type).toBe("RUN_FINISHED");
  });

  it("sends a user message that arrives together with a tool result", async () => {
    const client = new FakeClient(FRONTEND_TOOL_TURN);
    const agent = new CopilotAgent({ client, runTimeoutMs: 5_000 });
    await run(agent, makeInput({ tools: TOOLS }));
    Object.assign(client.session!, { script: TEXT_TURN });
    const events = await run(agent, makeInput({
      runId: "r2", tools: TOOLS,
      messages: [
        { id: "u1", role: "user", content: "Say hello." },
        { id: "t-1", role: "tool", toolCallId: "call-1", content: "ok" },
        { id: "u2", role: "user", content: "Now blue." },
      ],
    }));
    expect(client.session!.lastResult).toBe("ok");
    expect(client.session!.prompts.at(-1)).toMatch(/Now blue\.$/);
    expect(events).toContainEqual(expect.objectContaining({ type: "TEXT_MESSAGE_CONTENT", delta: "Hello" }));
    expect(events.at(-1)!.type).toBe("RUN_FINISHED");
  });

  it("settles every cancellation before reporting one that failed", async () => {
    const second = { ...FRONTEND_TOOL_TURN[0]!, id: "2", data: { ...FRONTEND_TOOL_TURN[0]!.data, toolCallId: "call-2", requestId: "req-2" } };
    const client = new FakeClient([...FRONTEND_TOOL_TURN, second]);
    const agent = new CopilotAgent({ client, runTimeoutMs: 5_000 });
    await run(agent, makeInput({ tools: TOOLS }));
    let settled = false;
    client.session!.rpc.tools.handlePendingToolCall = async ({ requestId }) => {
      if (requestId === "req-1") throw new Error("rpc failed");
      await new Promise((resolve) => setTimeout(resolve, 50));
      settled = true;
      return { success: true };
    };
    const events = await run(agent, makeInput({
      runId: "r2", tools: TOOLS,
      messages: [{ id: "u1", role: "user", content: "Say hello." }, { id: "u2", role: "user", content: "Never mind." }],
    }));
    expect(events.at(-1)).toMatchObject({ type: "RUN_ERROR", message: "SDK session failed" });
    expect(settled).toBe(true);
  });

  it.each([5_000, 100])("waits for a slower server tool before handing off a frontend tool (timeout %d)", async (runTimeoutMs) => {
    const client = new FakeClient(FRONTEND_TOOL_TURN);
    const create = client.createSession.bind(client);
    client.createSession = async (config) => {
      const session = await create(config);
      const send = session.send.bind(session);
      const slow = config.tools!.definitions!.find((tool) => tool.name === "slow")!;
      session.send = async (options) => {
        void slow.handler!({}, { sessionId: session.sessionId, toolCallId: "b-1", toolName: "slow", arguments: {} });
        return send(options);
      };
      return session;
    };
    const agent = new CopilotAgent({
      client, runTimeoutMs,
      tools: [{
        name: "slow", description: "Slow",
        handler: async (_args, context) => {
          await new Promise((resolve) => setTimeout(resolve, 200));
          context.setState({ done: true });
          return "ok";
        },
      }],
    });
    const events = await run(agent, makeInput({ tools: TOOLS }));
    if (runTimeoutMs < 200) {
      // The deadline cut the server tool off: an error, never a successful handoff.
      expect(events.at(-1)).toMatchObject({ type: "RUN_ERROR", message: "Run timed out" });
      return;
    }
    expect(events.at(-1)!.type).toBe("RUN_FINISHED");
    expect(events).toContainEqual({ type: "STATE_SNAPSHOT", snapshot: { done: true } });
  });

  it("pauses a handler-less configured tool and resolves it on the next run", async () => {
    const client = new FakeClient(FRONTEND_TOOL_TURN);
    const agent = new CopilotAgent({
      client, runTimeoutMs: 1_000,
      tools: [{ name: "change_background", description: "change it", parameters: { type: "object" } }],
    });
    const first = await run(agent, makeInput());
    expect(first.at(-1)).toEqual({ type: "RUN_FINISHED", threadId: "t1", runId: "r1" });
    await run(agent, makeInput({
      runId: "r2",
      messages: [...makeInput().messages, { id: "t-1", role: "tool", toolCallId: "call-1", content: "ok" }],
    } as Partial<RunAgentInput>));
    expect(client.session!.resolved).toEqual(["req-1"]);
  });

  it("does not treat inherited names like toString as interrupt handlers", async () => {
    const turn = FRONTEND_TOOL_TURN.map((event) => ({ ...event, data: { ...event.data, toolName: "toString" } }));
    const client = new FakeClient(turn);
    const agent = new CopilotAgent({ client, interrupts: { other: (answer) => answer }, runTimeoutMs: 5_000 });
    const tools = [{ ...TOOLS[0]!, name: "toString" }];
    const first = await run(agent, makeInput({ tools } as Partial<RunAgentInput>));
    expect(first.at(-1)).toEqual({ type: "RUN_FINISHED", threadId: "t1", runId: "r1" });
    await run(agent, makeInput({
      runId: "r2", tools,
      messages: [...makeInput().messages, { id: "t-1", role: "tool", toolCallId: "call-1", content: "ok" }],
    } as Partial<RunAgentInput>));
    expect(client.session!.lastResult).toBe("ok");
  });

  it("does not report success for a turn consumed after the run deadline", async () => {
    const client = new FakeClient(TEXT_TURN);
    const create = client.createSession.bind(client);
    client.createSession = async (config) => {
      const session = await create(config);
      const send = session.send.bind(session);
      session.send = async (options) => {
        await send(options);
        // The whole turn is queued, then the clock passes the deadline before it is consumed.
        const now = Date.now();
        vi.spyOn(Date, "now").mockReturnValue(now + 10_000);
        return undefined as never;
      };
      return session;
    };
    const agent = new CopilotAgent({ client, runTimeoutMs: 1_000 });
    try {
      const events = await run(agent, makeInput());
      expect(events.at(-1)).toMatchObject({ type: "RUN_ERROR", message: "Run timed out" });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("ends the run instead of awaiting a wedged native call", async () => {
    const client = new FakeClient(TEXT_TURN, true);
    const agent = new CopilotAgent({ client, runTimeoutMs: 100 });
    const events = await run(agent, makeInput());
    expect(events.at(-1)!.type).toBe("RUN_ERROR");
    expect(client.session!.aborted).toBe(true);
  });

  it.each(["before waiting", "while waiting", "after event wake"])(
    "cancels the event wait and allows a fresh same-thread run (%s)",
    async (timing) => {
      vi.useFakeTimers();
      const client = new FakeClient([]);
      const agent = new CopilotAgent({ client });
      const subscription = agent.run(makeInput()).subscribe();
      try {
        if (timing === "before waiting") subscription.unsubscribe();
        await vi.advanceTimersByTimeAsync(0);
        const cancelledSession = client.session!;
        expect(cancelledSession.prompts).toHaveLength(timing === "before waiting" ? 0 : 1);

        if (timing !== "before waiting") {
          expect(vi.getTimerCount()).toBe(1);
          if (timing === "after event wake") {
            cancelledSession.emit({ id: "idle", type: "session.idle", data: {} });
          }
          subscription.unsubscribe();
          await vi.advanceTimersByTimeAsync(0);
        }

        expect(cancelledSession.aborted).toBe(true);
        expect(cancelledSession.disconnected).toBe(true);
        expect(vi.getTimerCount()).toBe(0);

        let settled = false;
        const retry = run(
          agent,
          makeInput({ runId: "r2", messages: [{ id: "u2", role: "user", content: "Again." }] }),
        ).finally(() => (settled = true));
        await vi.advanceTimersByTimeAsync(0);
        expect(client.session).not.toBe(cancelledSession);
        expect(client.session!.prompts).toHaveLength(1);
        expect(settled).toBe(false);
        client.session!.emit({ id: "retry-idle", type: "session.idle", data: {} });
        expect((await retry).at(-1)!.type).toBe("RUN_FINISHED");
        expect(client.session!.aborted).toBe(false);
        expect(client.session!.disconnected).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        subscription.unsubscribe();
        await vi.runAllTimersAsync();
        await agent.close();
        vi.useRealTimers();
      }
    },
  );

  it.each([
    ["tool.execution_start", true], ["external_tool.requested", true],
    ["tool.execution_start", false], ["external_tool.requested", false],
  ] as const)(
    "streams args once before %s, with a no-stream fallback (name first: %s)",
    (type, nameFirst) => {
      const mapper = new CopilotEventMapper();
      const chunks = ['{"color":', '"red"}'];
      const streamed = chunks.flatMap((inputDelta, index) => {
        const events = mapper.mapEvent({
          id: `delta-${index}`, type: "assistant.tool_call_delta",
          data: { toolCallId: "call-1", ...(index === (nameFirst ? 0 : 1) ? { toolName: "paint" } : {}), inputDelta },
        } as SessionEvent);
        if (!nameFirst && index === 0) expect(events).toEqual([]);
        return events;
      });
      expect(streamed).toEqual([
        { type: "TOOL_CALL_START", toolCallId: "call-1", toolCallName: "paint" },
        ...(nameFirst ? chunks : [chunks.join("")]).map((delta) => ({ type: "TOOL_CALL_ARGS", toolCallId: "call-1", delta })),
      ]);
      const data = { toolCallId: "call-1", toolName: "paint", requestId: "req-1", arguments: { color: "red" } };
      expect(mapper.mapEvent({ id: "end", type, data } as SessionEvent)).toEqual([
        { type: "TOOL_CALL_END", toolCallId: "call-1" },
      ]);
      expect(mapper.mapEvent({
        id: "final-message", type: "assistant.message",
        data: { messageId: "m1", content: "", toolRequests: [{ toolCallId: "call-1", name: "paint", arguments: data.arguments }] },
      } as SessionEvent)).toEqual([]);
      expect(mapper.mapEvent({
        id: "fallback", type, data: { ...data, toolCallId: "call-2", requestId: "req-2" },
      } as SessionEvent)).toEqual([
        { type: "TOOL_CALL_START", toolCallId: "call-2", toolCallName: "paint" },
        { type: "TOOL_CALL_ARGS", toolCallId: "call-2", delta: '{"color":"red"}' },
        { type: "TOOL_CALL_END", toolCallId: "call-2" },
      ]);
      expect(mapper.finish()).toEqual([]);
    },
  );

  it("maps subagent lifecycle and tags its message and tool events", async () => {
    const child = { toolCallId: "spawn-1", agentName: "research", agentDisplayName: "Research", agentDescription: "Find facts", parentId: "parent-agent" };
    const script: Payload[] = [
      { type: "subagent.started", agentId: "parent-agent", data: { toolCallId: "spawn-parent", agentName: "coordinator", agentDisplayName: "Coordinator", agentDescription: "Coordinate", parentId: "unknown-task-registry-id" } },
      { type: "subagent.started", data: child },
      { type: "session.idle", data: {} },
      { type: "assistant.message_delta", data: { messageId: "child-message", deltaContent: "Found it" } },
      { type: "assistant.message", data: { messageId: "child-message", content: "Found it", toolRequests: [] } },
      { type: "assistant.tool_call_delta", data: { toolCallId: "child-tool", toolName: "lookup", inputDelta: "{}" } },
      { type: "tool.execution_start", data: { toolCallId: "child-tool", toolName: "lookup", arguments: {} } },
      { type: "tool.execution_complete", data: { toolCallId: "child-tool", success: true, result: { content: "found" } } },
      { type: "subagent.completed", data: child },
      { type: "subagent.started", agentId: "child-2", data: { ...child, toolCallId: "spawn-2" } },
      { type: "subagent.failed", agentId: "child-2", data: { ...child, toolCallId: "spawn-2", error: "Lookup failed" } },
      { type: "subagent.completed", agentId: "parent-agent", data: { toolCallId: "spawn-parent", agentName: "coordinator", agentDisplayName: "Coordinator" } },
    ].map((event, index) => ({ id: String(index), agentId: "child-1", ...event }));
    script.push({ id: "root-idle", type: "session.idle", data: {} });
    const events = await run(new CopilotAgent({ client: new FakeClient(script), runTimeoutMs: 1_000 }), makeInput());
    const lifecycle = events.filter((event) => event.type.startsWith("SUBAGENT_"));
    expect(lifecycle).toMatchObject([
      { type: "SUBAGENT_STARTED", subagentRunId: "parent-agent", parentToolCallId: "spawn-parent" },
      { type: "SUBAGENT_STARTED", subagentRunId: "child-1", parentToolCallId: "spawn-1", parentSubagentRunId: "parent-agent", name: "Research" },
      { type: "SUBAGENT_FINISHED", subagentRunId: "child-1", outcome: { type: "success" } },
      { type: "SUBAGENT_STARTED", subagentRunId: "child-2", parentToolCallId: "spawn-2" },
      { type: "SUBAGENT_ERROR", subagentRunId: "child-2", message: "Lookup failed" },
      { type: "SUBAGENT_FINISHED", subagentRunId: "parent-agent", outcome: { type: "success" } },
    ]);
    expect(lifecycle[1]).not.toHaveProperty("toolCallId");
    expect(lifecycle[0]).not.toHaveProperty("parentSubagentRunId", "unknown-task-registry-id");
    const tagged = events.filter((event) => /^(TEXT_MESSAGE_|TOOL_CALL_)/.test(event.type));
    expect(tagged).toHaveLength(7);
    for (const event of tagged) expect(event).toHaveProperty("subagentRunId", "child-1");
    expect(events.at(-1)!.type).toBe("RUN_FINISHED");

    const mapper = new CopilotEventMapper();
    const started = mapper.mapEvent({
      id: "paused-child", type: "subagent.started", agentId: "child-1", data: child,
    } as SessionEvent);
    expect(mapper.suspend()).toEqual([
      { type: "SUBAGENT_FINISHED", subagentRunId: "child-1", outcome: { type: "suspended" } },
    ]);
    expect(mapper.resume()).toEqual(started);
    expect(mapper.resume()).toEqual([]);
    expect(mapper.mapEvent({
      id: "completed-child", type: "subagent.completed", agentId: "child-1", data: child,
    } as SessionEvent)).toEqual([
      { type: "SUBAGENT_FINISHED", subagentRunId: "child-1", outcome: { type: "success" } },
    ]);
    expect(mapper.suspend()).toEqual([]);
  });

  it.each([true, false])("sends inline media parts as blobs (with text: %s)", async (withText) => {
    const client = new FakeClient(TEXT_TURN);
    const events = await run(new CopilotAgent({ client, runTimeoutMs: 1_000 }), makeInput({
      messages: [{
        id: "image-user", role: "user", content: [
          ...(withText ? [{ type: "text" as const, text: "Describe these." }] : []),
          { type: "image", source: { type: "data", value: "data:image/png;base64,aGVsbG8=", mimeType: "image/png" } },
          { type: "document", source: { type: "data", value: "d29ybGQ=", mimeType: "application/pdf" } },
        ],
      }],
    }));
    expect(client.session!.sent).toHaveLength(1);
    expect(client.session!.sent[0]!.attachments).toEqual([
      { type: "blob", data: "aGVsbG8=", mimeType: "image/png" },
      { type: "blob", data: "d29ybGQ=", mimeType: "application/pdf" },
    ]);
    if (withText) expect(client.session!.sent[0]!.prompt).toBe("Describe these.");
    else expect(client.session!.sent[0]!.prompt).toBe("Describe the attached media.");
    expect(events.at(-1)!.type).toBe("RUN_FINISHED");
  });

  it("keeps the session when a no-op replay is cancelled", async () => {
    const client = new FakeClient([{ id: "idle", type: "session.idle", data: {} }]);
    const agent = new CopilotAgent({ client, runTimeoutMs: 1_000 });
    await run(agent, makeInput());
    agent.run(makeInput({ runId: "r2" })).subscribe().unsubscribe();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(client.session!.aborted).toBe(false);
    await agent.close();
  });

  it("ignores a retained handler context once its run has ended", async () => {
    let kept: ToolContext | undefined;
    const client = new FakeClient([{ id: "idle", type: "session.idle", data: {} }]);
    const create = client.createSession.bind(client);
    client.createSession = async (config) => {
      const session = await create(config);
      const send = session.send.bind(session);
      session.send = async (options) => {
        if (kept) {
          kept.setState({ stale: true });
          kept.emit({ type: "CUSTOM", name: "stale", value: null } as BaseEvent);
        } else {
          await config.tools!.definitions![0]!.handler!({}, {
            sessionId: session.sessionId, toolCallId: "backend-1", toolName: "keep", arguments: {},
          });
        }
        return send(options);
      };
      return session;
    };
    const agent = new CopilotAgent({
      client, runTimeoutMs: 1_000,
      tools: [{ name: "keep", description: "Keep context", handler: (_args, context) => { kept = context; return "ok"; } }],
    });
    // Also call it while run 1 delivers RUN_FINISHED, before its teardown.
    await firstValueFrom(agent.run(makeInput()).pipe(
      tap((event) => event.type === "RUN_FINISHED" && kept!.emit({ type: "CUSTOM", name: "late", value: null } as BaseEvent)),
      toArray(),
    ));
    const events = await run(agent, makeInput({
      runId: "r2", state: { fresh: true },
      messages: [{ id: "u1", role: "user", content: "Say hello." }, { id: "u2", role: "user", content: "Again." }],
    }));
    expect(events.map((event) => event.type)).toEqual(["RUN_STARTED", "RUN_FINISHED"]);
    expect((agent as unknown as { threads: Map<string, { state: unknown }> }).threads.values().next().value!.state)
      .toEqual({ fresh: true });
  });

  it("emits PredictState and immutable snapshots across mutable backend handler steps", async () => {
    const predictState = [{ state_key: "theme", tool: "set_theme", tool_argument: "theme" }];
    const seenStates: unknown[] = [];
    const client = new FakeClient([{ id: "idle", type: "session.idle", data: {} }]);
    const create = client.createSession.bind(client);
    client.createSession = async (config) => {
      const session = await create(config);
      const send = session.send.bind(session);
      session.send = async (options) => {
        for (const theme of ["light", "contrast"]) {
          const args = { theme };
          await config.tools!.definitions![0]!.handler!(args, {
            sessionId: session.sessionId, toolCallId: `backend-${theme}`, toolName: "set_theme", arguments: args,
          });
        }
        return send(options);
      };
      return session;
    };
    const agent = new CopilotAgent({
      client, predictState, runTimeoutMs: 1_000,
      tools: [{
        name: "set_theme", description: "Update theme", parameters: { type: "object" },
        handler: (args, context) => {
          const state = context.state as { theme: { history: string[] } };
          seenStates.push(structuredClone(state));
          state.theme.history.push(args.theme);
          context.setState(state);
          state.theme.history.push("unpublished");
          return "updated";
        },
      }],
    });
    const events = await run(agent, makeInput({ state: { theme: { history: ["dark"] } } }));
    expect(client.config!.tools!.definitions![0]!.skipPermission ?? false).toBe(false);
    expect(seenStates).toEqual([
      { theme: { history: ["dark"] } },
      { theme: { history: ["dark", "light"] } },
    ]);
    expect(events).toEqual([
      { type: "RUN_STARTED", threadId: "t1", runId: "r1" },
      { type: "CUSTOM", name: "PredictState", value: predictState },
      { type: "STATE_SNAPSHOT", snapshot: { theme: { history: ["dark", "light"] } } },
      { type: "STATE_SNAPSHOT", snapshot: { theme: { history: ["dark", "light", "contrast"] } } },
      { type: "RUN_FINISHED", threadId: "t1", runId: "r1" },
    ]);
  });

  it.each(["tool", "resume", "error"])("resumes an interrupt through the original native request (%s)", async (mode) => {
    const client = new FakeClient(FRONTEND_TOOL_TURN.map((event) => ({ ...event, agentId: "approval-agent" })));
    const resume = vi.fn((answer: unknown, args: unknown) => ({ answer, args }));
    const agent = new CopilotAgent({
      client, tools: TOOLS, interrupts: { change_background: resume }, runTimeoutMs: 5_000,
    });
    const first = await run(agent, makeInput());
    expect(client.config!.tools!.definitions![0]!.handler).toBeUndefined();
    expect(client.config!.tools!.definitions![0]!.skipPermission).not.toBe(true);
    expect(first.at(-1)).toMatchObject({
      type: "RUN_FINISHED",
      outcome: { type: "interrupt", interrupts: [{
        id: "call-1", reason: "tool_call", toolCallId: "call-1",
        subagentRunId: "approval-agent", metadata: { reason: { color: "red" } },
      }] },
    });
    const answer = { approved: true };
    const second = await run(agent, makeInput({
      runId: "r2",
      ...(mode === "resume"
        ? { resume: [{ interruptId: "call-1", status: "resolved", payload: answer }] }
        : { messages: [
          ...makeInput().messages,
          { id: "answer", role: "tool", toolCallId: "call-1",
            content: mode === "error" ? "unavailable" : JSON.stringify(answer),
            ...(mode === "error" ? { error: "browser refused" } : {}) },
        ] }),
    }));
    expect(second.at(-1)!.type).toBe("RUN_FINISHED");
    expect(client.session!.resolved).toEqual(["req-1"]);
    expect(client.session!.prompts).toHaveLength(1);
    if (mode === "error") {
      expect(client.session!.lastResult).toEqual({
        textResultForLlm: "unavailable", resultType: "failure", error: "browser refused",
      });
    } else {
      expect(resume).toHaveBeenCalledExactlyOnceWith(answer, { color: "red" });
      expect(JSON.parse(client.session!.lastResult as string)).toEqual({ answer, args: { color: "red" } });
    }
  });
});

it.each([undefined, "my-model"])("uses the BYOK environment model only as fallback (%s)", async (model) => {
  vi.stubEnv("OPENAI_BASE_URL", "https://example.invalid/v1");
  vi.stubEnv("OPENAI_CHAT_MODEL_ID", "env-model");
  try {
    const client = new FakeClient(TEXT_TURN);
    const createSession = vi.spyOn(client, "createSession");
    await run(new CopilotAgent({ client, model, runTimeoutMs: 5_000 }), makeInput());
    expect(createSession.mock.calls[0]![0]).toMatchObject({
      model: model ?? "env-model",
      inference: { defaultProvider: "gateway", providers: [{ baseUrl: "https://example.invalid/v1" }] },
    });

  } finally {
    vi.unstubAllEnvs();
  }
});

it("rejects conflicting instructions", () => {
  expect(() => new CopilotAgent({
    client: new FakeClient([]), instructions: "one", sessionConfig: { systemMessage: { mode: "append", content: "two" } },
  })).toThrow("systemMessage");
});

it("rejects oversized UTF-8 input before opening a session", async () => {
  const client = new FakeClient([]);
  const events = await run(new CopilotAgent({ client }), makeInput({ state: { text: "é".repeat(4 * 1024 ** 2) } }));
  expect(events.at(-1)).toMatchObject({ type: "RUN_ERROR", message: "Run input too large" });
  expect(client.stored.size).toBe(0);
});

it("isolates callers using the same thread id through request clones", async () => {
  const client = new FakeClient(TEXT_TURN);
  const agent = new CopilotAgent({ client });
  for (const caller of ["alice", "bob"]) {
    const events = await run(agent.clone(caller).clone(), makeInput());
    expect(events.some((event) => event.type === "TEXT_MESSAGE_CONTENT")).toBe(true);
  }
  expect(client.stored.size).toBe(2);
  expect((await run(agent.clone("bob"), makeInput())).map((e) => e.type)).toEqual(["RUN_STARTED", "RUN_FINISHED"]);
  await agent.close();
});
