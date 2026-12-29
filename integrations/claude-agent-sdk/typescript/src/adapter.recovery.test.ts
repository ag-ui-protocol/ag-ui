import { A2UIMiddleware } from "../../../../middlewares/a2ui-middleware/src";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { from, lastValueFrom, toArray, Subscriber } from "rxjs";
import { defaultApplyEvents, type AbstractAgent } from "@ag-ui/client";
import { buildAguiToolMessage } from "./utils";
import type { RunAgentInput, BaseEvent, Message } from "@ag-ui/core";
const sdk = vi.hoisted(() => ({
  query: vi.fn(),
  getSessionInfo: vi.fn(),
  getSessionMessages: vi.fn(),
}));
vi.mock("@anthropic-ai/claude-agent-sdk", async (original) => ({
  ...(await original<object>()),
  ...sdk,
}));
import { ClaudeAgentAdapter } from "./adapter";
import { NATIVE_CLI_VERSION, NativeHistory } from "./native-history";
import { ABANDONED_CHILD_TOOL_RESULT } from "./recovery";
import type { SessionBinding } from "./recovery";
const pending = {
  id: "original-call",
  name: "Bash",
  input: { command: "echo test" },
};
const request = (behavior?: string): RunAgentInput => ({
  threadId: "public",
  runId: "run",
  messages: [],
  tools: [],
  state: {},
  context: [],
  forwardedProps: {},
  ...(behavior
    ? {
        resume: [
          {
            interruptId: pending.id,
            status: "resolved",
            payload: { behavior },
          },
        ],
      }
    : {}),
});
const collect = (
  adapter: ClaudeAgentAdapter,
  input: RunAgentInput,
): Promise<BaseEvent[]> => lastValueFrom(adapter.run(input).pipe(toArray()));
beforeEach(() => {
  vi.clearAllMocks();
  sdk.getSessionMessages.mockResolvedValue([]);
  sdk.getSessionInfo.mockResolvedValue({ sessionId: "original-session" });
});
for (const behavior of ["allow", "deny"])
  it(`restores original session/profile after restart and ${behavior}s original call`, async () => {
    let saved: SessionBinding | undefined;
    const decisions: string[] = [];
    // Recorded here and asserted after the run: an expect() inside the mocked
    // SDK stream would surface only as a RUN_ERROR, hiding the real diff.
    const resumed: unknown[] = [];
    const store = {
      load: async () => structuredClone(saved),
      save: async (_id: string, value: SessionBinding) => {
        saved = structuredClone(value);
      },
    };
    sdk.query.mockImplementation(({ options, prompt }) =>
      (async function* () {
        yield {
          type: "system",
          subtype: "init",
          session_id: "original-session",
        };
        if (options.resume) {
          resumed.push({
            resume: options.resume,
            forkSession: options.forkSession,
            cwd: options.cwd,
            promptIsStream: typeof prompt[Symbol.asyncIterator] === "function",
          });
          const result = await options.hooks.PreToolUse[
            options.hooks.PreToolUse.length - 1
          ].hooks[0]({
            hook_event_name: "PreToolUse",
            tool_use_id: pending.id,
            tool_name: pending.name,
            tool_input: pending.input,
          });
          decisions.push(result.hookSpecificOutput.permissionDecision);
        }
        yield {
          type: "result",
          subtype: "success",
          session_id: "original-session",
          is_error: false,
          ...(options.resume
            ? {}
            : { stop_reason: "tool_deferred", deferred_tool_use: pending }),
        };
      })(),
    );
    const config = {
      sessionRecovery: {
        store,
        profile: "original-profile",
        resolveProfile: vi.fn(async () => ({ cwd: "/original" })),
      },
    };
    const first = await collect(new ClaudeAgentAdapter(config), request());
    expect(first[first.length - 1]).toMatchObject({
      type: "RUN_FINISHED",
      outcome: { type: "interrupt", interrupts: [{ id: pending.id }] },
    });
    const second = await collect(
      new ClaudeAgentAdapter(config),
      request(behavior),
    );
    expect(second[second.length - 1]).toMatchObject({ type: "RUN_FINISHED" });
    expect(resumed).toEqual([
      {
        resume: "original-session",
        forkSession: false,
        cwd: "/original",
        promptIsStream: true,
      },
    ]);
    expect(decisions).toEqual([behavior]);
    expect(saved).toEqual({
      sessionId: "original-session",
      profile: "original-profile",
    });
    expect(config.sessionRecovery.resolveProfile).toHaveBeenCalledWith(
      "original-profile",
    );
  });
it("does not spawn a replacement for a missing imported session", async () => {
  sdk.getSessionInfo.mockResolvedValue(undefined);
  const events = await collect(new ClaudeAgentAdapter(), {
    ...request(),
    forwardedProps: { resume: "missing-session" },
  });
  expect(sdk.query).not.toHaveBeenCalled();
  expect(events[events.length - 1]).toMatchObject({
    type: "RUN_ERROR",
    message: expect.stringContaining("unavailable"),
  });
});
it("keeps pending recovery actionable without re-running the SDK", async () => {
  const config = {
    sessionRecovery: {
      profile: "profile",
      resolveProfile: async () => ({}),
      store: {
        load: async () => ({
          sessionId: "original-session",
          profile: "profile",
          pending,
        }),
        save: vi.fn(),
      },
    },
  };
  const events = await collect(new ClaudeAgentAdapter(config), request());
  expect(sdk.query).not.toHaveBeenCalled();
  expect(events[events.length - 1]).toMatchObject({
    type: "RUN_FINISHED",
    outcome: { type: "interrupt" },
  });
});
it("keeps a frontend deferral pending without re-running the SDK", async () => {
  const deferred = {
    id: "frontend-original",
    name: "mcp__ag_ui__confirm",
    input: {},
  };
  const adapter = new ClaudeAgentAdapter({
    sessionRecovery: {
      profile: "profile",
      resolveProfile: async () => ({}),
      store: {
        load: async () => ({
          sessionId: "original-session",
          profile: "profile",
          pending: deferred,
        }),
        save: vi.fn(),
      },
    },
  });
  const events = await collect(adapter, {
    ...request(),
    tools: [
      { name: "confirm", description: "", parameters: { type: "object" } },
    ],
  });
  expect(sdk.query).not.toHaveBeenCalled();
  expect(events[events.length - 1]).toMatchObject({
    type: "RUN_FINISHED",
    outcome: { type: "success", pendingToolCallIds: [deferred.id] },
  });
});

for (const eviction of ["clear", "ttl", "capacity"] as const)
  it(`drops the in-memory recovery binding on ${eviction}`, async () => {
    let now = 1000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const resumes: (string | undefined)[] = [];
    sdk.query.mockImplementation(({ options }) =>
      (async function* () {
        resumes.push(options.resume);
        yield {
          type: "system",
          subtype: "init",
          session_id: `session-${resumes.length}`,
        };
        yield {
          type: "result",
          subtype: "success",
          session_id: `session-${resumes.length}`,
          is_error: false,
        };
      })(),
    );
    const adapter = new ClaudeAgentAdapter({
      sessionTtlMs: 100,
      maxSessions: 1,
    });
    const initial = { ...request(), state: null };
    try {
      await collect(adapter, initial);
      if (eviction === "clear") adapter.clearSession(initial.threadId);
      if (eviction === "ttl") now += 101;
      if (eviction === "capacity") {
        now += 1;
        await collect(adapter, { ...initial, threadId: "other" });
        expect(Reflect.get(adapter, "bindings").size).toBe(1);
      }
      await collect(adapter, initial);
      expect(resumes.at(-1)).toBeUndefined();
      expect(Reflect.get(adapter, "bindings").size).toBeLessThanOrEqual(1);
    } finally {
      clock.mockRestore();
    }
  });

it("resumes the session of the adapter it was cloned from", async () => {
  const resumes: (string | undefined)[] = [];
  sdk.query.mockImplementation(({ options }) =>
    (async function* () {
      resumes.push(options.resume);
      const sessionId = options.resume ?? "session-1";
      yield { type: "system", subtype: "init", session_id: sessionId };
      yield {
        type: "result",
        subtype: "success",
        session_id: sessionId,
        is_error: false,
      };
    })(),
  );
  const adapter = new ClaudeAgentAdapter();
  const initial = { ...request(), state: null };

  await collect(adapter.clone(), initial);
  const events = await collect(adapter.clone(), initial);

  expect(events[events.length - 1]).toMatchObject({ type: "RUN_FINISHED" });
  expect(resumes).toEqual([undefined, "session-1"]);
});

it("refuses a run on a clone while the same thread runs on another clone", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  sdk.query.mockImplementation(() =>
    (async function* () {
      yield { type: "system", subtype: "init", session_id: "session-1" };
      await held;
      yield {
        type: "result",
        subtype: "success",
        session_id: "session-1",
        is_error: false,
      };
    })(),
  );
  const adapter = new ClaudeAgentAdapter();
  const initial = { ...request(), state: null };

  const first = collect(adapter.clone(), initial);
  await vi.waitFor(() => expect(sdk.query).toHaveBeenCalled());
  const second = await collect(adapter.clone(), initial);
  release();
  await first;

  expect(second).toEqual([
    expect.objectContaining({
      type: "RUN_ERROR",
      message: "A run is already active for this thread.",
    }),
  ]);
});

for (const isError of [false, true])
  for (const fullHistory of [false, true])
    it(`reconciles frontend snapshot echo: error=${isError}, history=${fullHistory}`, async () => {
      const history: RunAgentInput["messages"] = fullHistory
        ? [
            { id: "user", role: "user", content: "Confirm" },
            {
              id: "assistant",
              role: "assistant",
              toolCalls: [
                {
                  id: "original",
                  type: "function",
                  function: { name: "confirm", arguments: "{}" },
                },
              ],
            },
          ]
        : [];
      const input: RunAgentInput = {
        ...request(),
        messages: [
          ...history,
          {
            id: "answer",
            role: "tool",
            toolCallId: "original",
            content: "submitted",
            ...(isError ? { error: "failed" } : {}),
          },
        ],
      };
      const events: BaseEvent[] = [];
      // Captured, not rethrown: RxJS reports a throw from an observer
      // callback asynchronously, so it would land in some later test.
      const errors: unknown[] = [];
      const adapter = new ClaudeAgentAdapter();
      const stream = (async function* () {
        yield {
          type: "user",
          message: {
            content: [
              {
                type: "tool_result",
                tool_use_id: "original",
                content: "native saved result",
                is_error: isError,
              },
            ],
          },
        };
      })();
      await Reflect.get(adapter, "streamMessages").call(
        adapter,
        stream,
        input.threadId,
        input.runId,
        input,
        new Set(),
        new Subscriber<BaseEvent>({
          next: (e: BaseEvent) => {
            events.push(e);
          },
          error: (error: unknown) => {
            errors.push(error);
          },
          complete: () => {},
        }),
        { currentState: null },
      );
      expect(errors).toEqual([]);
      const snapshot = events.find((e) => e.type === "MESSAGES_SNAPSHOT");
      expect(snapshot).toMatchObject({
        messages: [
          ...history,
          {
            ...buildAguiToolMessage("original", "native saved result", isError),
            id: "answer",
          },
        ],
      });
      expect(Reflect.get(snapshot!, "messages")).toHaveLength(
        history.length + 1,
      );
    });

for (const newInput of [false, true])
  it(`retains new user input after durable recovery, newInput=${newInput}`, async () => {
    const received: unknown[] = [];
    let receivedBeforeResult: unknown[] | undefined;
    sdk.query.mockImplementation(({ options, prompt }) =>
      (async function* () {
        const incoming = (async () => {
          for await (const message of prompt)
            received.push(message.message.content);
        })();
        await options.hooks.PreToolUse.at(-1).hooks[0]({
          hook_event_name: "PreToolUse",
          tool_use_id: pending.id,
          tool_name: pending.name,
          tool_input: pending.input,
        });
        receivedBeforeResult = [...received];
        yield {
          type: "result",
          subtype: "success",
          session_id: "original-session",
          is_error: false,
        };
        await incoming;
        if (newInput)
          yield {
            type: "result",
            subtype: "success",
            session_id: "original-session",
            is_error: false,
          };
      })(),
    );
    const adapter = new ClaudeAgentAdapter({
      sessionRecovery: {
        profile: "profile",
        resolveProfile: async () => ({}),
        store: {
          load: async () => ({
            sessionId: "original-session",
            profile: "profile",
            pending: structuredClone(pending),
          }),
          save: async () => {},
        },
      },
    });
    const events = await collect(adapter, {
      ...request("allow"),
      messages: [
        { id: "old", role: "user", content: "Old instruction" },
        {
          id: "call",
          role: "assistant",
          toolCalls: [
            {
              id: pending.id,
              type: "function",
              function: {
                name: pending.name,
                arguments: JSON.stringify(pending.input),
              },
            },
          ],
        },
        ...(newInput
          ? [{ id: "new", role: "user" as const, content: "New instruction" }]
          : []),
      ],
    });
    expect(events.at(-1)?.type).toBe("RUN_FINISHED");
    // New input waits until the resumed call's turn has finished.
    expect(receivedBeforeResult).toEqual([]);
    expect(received).toEqual(newInput ? ["New instruction"] : []);
    expect(sdk.query).toHaveBeenCalledTimes(1);
  });

it("completes an A2UI call through the actual SDK loopback tool with its native ID", async () => {
  const original = {
    id: "native-render",
    name: "mcp__ag_ui__render_a2ui",
    input: {
      surfaceId: "card",
      components: [{ id: "root", component: "Text", text: "Hello" }],
    },
  };
  const delivered: unknown[] = [];
  const decisions: unknown[] = [];
  let extraPrompts: unknown[] | undefined;
  let runs = 0;
  sdk.query.mockImplementation(({ options, prompt }) =>
    (async function* () {
      const resumed = runs++ > 0;
      yield { type: "system", subtype: "init", session_id: "original-session" };
      const decision = await options.hooks.PreToolUse.at(-1).hooks[0]({
        hook_event_name: "PreToolUse",
        tool_use_id: original.id,
        tool_name: original.name,
        tool_input: original.input,
      });
      decisions.push(decision.hookSpecificOutput.permissionDecision);
      if (!resumed) {
        yield {
          type: "assistant",
          uuid: "assistant-uuid",
          session_id: "original-session",
          message: {
            id: "assistant",
            role: "assistant",
            content: [{ type: "tool_use", ...original }],
          },
        };
        yield {
          type: "result",
          subtype: "success",
          session_id: "original-session",
          is_error: false,
          stop_reason: "tool_deferred",
          deferred_tool_use: original,
        };
        return;
      }
      const client = new Client({ name: "provider-free-sdk", version: "1" });
      const config = options.mcpServers.ag_ui;
      try {
        await client.connect(
          new StreamableHTTPClientTransport(new URL(config.url), {
            requestInit: { headers: config.headers },
          }),
        );
        const result = await client.callTool({
          name: "render_a2ui",
          arguments: original.input,
        });
        delivered.push(result);
        yield {
          type: "user",
          session_id: "original-session",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: original.id,
                content: result.content,
                is_error: result.isError,
              },
            ],
          },
        };
      } finally {
        await client.close();
      }
      yield {
        type: "result",
        subtype: "success",
        session_id: "original-session",
        is_error: false,
        result: "Here is your card",
      };
      const extra = [];
      for await (const message of prompt) extra.push(message);
      extraPrompts = extra;
    })(),
  );
  const adapter = new ClaudeAgentAdapter();
  const input = {
    ...request(),
    messages: [{ id: "user", role: "user" as const, content: "Show a card" }],
  };
  const events = await lastValueFrom(
    new A2UIMiddleware({
      injectA2UITool: true,
      schema: {
        catalogId: "test",
        components: { Text: { type: "object", required: ["text"] } },
      },
    })
      .run(input, adapter)
      .pipe(toArray()),
  );
  expect(events.filter((event) => event.type === "RUN_ERROR")).toEqual([]);
  expect(runs).toBe(2);
  expect(decisions).toEqual(["defer", "allow"]);
  // The resumed run's prompt stream ends with no queued user turn.
  expect(extraPrompts).toEqual([]);
  expect(delivered).toEqual([
    { content: [{ type: "text", text: '{"status":"rendered"}' }] },
  ]);
  expect(
    new Set(
      events
        .filter((event) => event.type === "TOOL_CALL_RESULT")
        .map((event) => event.messageId),
    ).size,
  ).toBe(1);
  expect(events.filter((event) => event.type === "RUN_STARTED")).toHaveLength(
    1,
  );
  expect(events.filter((event) => event.type === "RUN_FINISHED")).toHaveLength(
    1,
  );
});

it("closes the SDK query when the consumer unsubscribes", async () => {
  let started!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  let stopped!: () => void;
  const closed = new Promise<void>((resolve) => {
    stopped = resolve;
  });
  const close = vi.fn(() => stopped());
  sdk.query.mockImplementation(() =>
    Object.assign(
      (async function* () {
        started();
        await closed;
      })(),
      { close },
    ),
  );
  const adapter = new ClaudeAgentAdapter();
  const subscription = adapter.run({ ...request(), state: null }).subscribe();
  await ready;
  subscription.unsubscribe();
  expect(close).toHaveBeenCalledOnce();
});

for (const native of [false, true])
  it(`rejects legacy ${native ? "native" : "frontend"} batches before consuming the surviving call`, async () => {
    const calls = [0, 1, 2].map((i) => ({
      ...pending,
      id: `batch-${i}`,
      name: native ? "Bash" : "mcp__ag_ui__confirm",
    }));
    let saved: SessionBinding = {
      sessionId: "original-session",
      profile: "original",
      pending: calls[2],
    };
    sdk.getSessionMessages.mockResolvedValue([
      {
        message: {
          content: calls.map((call) => ({ type: "tool_use", ...call })),
        },
      },
    ]);
    const adapter = new ClaudeAgentAdapter({
      sessionRecovery: {
        profile: "original",
        resolveProfile: async () => ({ cwd: "/original" }),
        store: {
          load: async () => structuredClone(saved),
          save: async (_id, value) => {
            saved = structuredClone(value);
          },
        },
      },
    });
    const submitted: RunAgentInput = {
      ...request(),
      messages: [
        ...(native
          ? []
          : [
              {
                id: "answer",
                role: "tool" as const,
                toolCallId: calls[2].id,
                content: "actual result",
              },
            ]),
        { id: "next-user", role: "user", content: "Keep this next message" },
      ],
      ...(native
        ? {
            resume: [
              {
                interruptId: calls[2].id,
                status: "resolved" as const,
                payload: { behavior: "allow" },
              },
            ],
          }
        : {}),
    };
    const before = structuredClone(submitted);
    const events = await collect(adapter, submitted);
    expect(events.at(-1)).toMatchObject({
      type: "RUN_ERROR",
      message: expect.stringContaining("multiple pending tool calls"),
    });
    expect(saved.unsupportedPendingTools).toEqual(calls);
    expect(saved.pending).toEqual(calls[2]);
    expect(saved.sessionId).toBe("original-session");
    expect(submitted).toEqual(before);
    expect(sdk.query).not.toHaveBeenCalled();
  });

for (const cancelled of [false, true])
  it(`retains a batch before a result on ${cancelled ? "cancellation" : "exception"} across fresh adapters`, async () => {
    let saved: SessionBinding | undefined;
    let ready!: () => void, release!: () => void;
    const deferred = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const closed = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls = [0, 1].map((n) => ({ ...pending, id: `interrupted-${n}` }));
    sdk.query.mockImplementation(({ options }) =>
      Object.assign(
        (async function* () {
          yield {
            type: "system",
            subtype: "init",
            session_id: "original-session",
          };
          for (const call of calls)
            await options.hooks.PreToolUse.at(-1).hooks[0]({
              hook_event_name: "PreToolUse",
              session_id: "original-session",
              tool_use_id: call.id,
              tool_name: call.name,
              tool_input: call.input,
            });
          ready();
          if (cancelled) await closed;
          else throw new Error("transport disconnected before result");
        })(),
        { close: release },
      ),
    );
    const config = {
      sessionRecovery: {
        profile: "original",
        deferTools: ["Bash"],
        resolveProfile: async () => ({}),
        store: {
          load: async () => saved && JSON.parse(JSON.stringify(saved)),
          save: async (_id: string, value: SessionBinding) => {
            saved = JSON.parse(JSON.stringify(value));
          },
        },
      },
    };
    const initial = {
      ...request(),
      state: null,
      messages: [{ id: "user", role: "user" as const, content: "start" }],
    };
    if (cancelled) {
      const subscription = new ClaudeAgentAdapter(config)
        .run(initial)
        .subscribe();
      await deferred;
      subscription.unsubscribe();
    } else {
      const first = await collect(new ClaudeAgentAdapter(config), initial);
      expect(first.at(-1)).toMatchObject({
        type: "RUN_ERROR",
        message: expect.stringContaining("transport disconnected"),
      });
    }
    expect(saved?.unsupportedPendingTools).toEqual(calls);
    const before = structuredClone(saved);
    const events = await collect(new ClaudeAgentAdapter(config), {
      ...initial,
      runId: "fresh",
      messages: [{ id: "next", role: "user", content: "do not consume" }],
    });
    expect(events.at(-1)).toMatchObject({
      type: "RUN_ERROR",
      message: expect.stringContaining("multiple pending tool calls"),
    });
    expect(saved).toEqual(before);
    expect(sdk.query).toHaveBeenCalledOnce();
  });

for (const childOrder of ["none", "first", "last"] as const)
  for (const ending of ["success", "sdk-error", "exception"] as const)
    it(`does not retain completed batch calls after ${ending} (child=${childOrder})`, async () => {
      let saved: string | undefined;
      const calls = [0, 1].map((n) => ({ ...pending, id: `completed-${n}` }));
      const child = {
        id: "completed-child",
        name: "Read",
        input: { file_path: "example.txt" },
      };
      const childResult = {
        type: "user",
        session_id: "original-session",
        parent_tool_use_id: "parent-agent",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: child.id,
              content: "Child completed",
              is_error: false,
            },
          ],
        },
      };
      sdk.query.mockImplementation(({ options }) =>
        (async function* () {
          yield {
            type: "system",
            subtype: "init",
            session_id: "original-session",
          };
          if (sdk.query.mock.calls.length === 1) {
            for (const call of calls)
              await options.hooks.PreToolUse.at(-1).hooks[0]({
                hook_event_name: "PreToolUse",
                session_id: "original-session",
                tool_use_id: call.id,
                tool_name: call.name,
                tool_input: call.input,
              });
            if (childOrder !== "none")
              yield {
                type: "assistant",
                session_id: "original-session",
                parent_tool_use_id: "parent-agent",
                message: {
                  id: "child-message",
                  content: [{ type: "tool_use", ...child }],
                },
              };
            if (childOrder === "first") yield childResult;
            yield {
              type: "user",
              session_id: "original-session",
              message: {
                role: "user",
                content: calls.map((call) => ({
                  type: "tool_result",
                  tool_use_id: call.id,
                  content: "Actually completed",
                  is_error: false,
                })),
              },
            };
            if (childOrder === "last") yield childResult;
            if (ending === "exception")
              throw new Error("transport disconnected after completion");
          }
          yield {
            type: "result",
            subtype: "success",
            session_id: "original-session",
            is_error:
              sdk.query.mock.calls.length === 1 && ending === "sdk-error",
          };
        })(),
      );
      const config = {
        sessionRecovery: {
          profile: "original",
          deferTools: ["Bash"],
          resolveProfile: async () => ({}),
          store: {
            load: async () =>
              saved ? (JSON.parse(saved) as SessionBinding) : undefined,
            save: async (_id: string, value: SessionBinding) => {
              saved = JSON.stringify(value);
            },
          },
        },
      };
      const input = {
        ...request(),
        state: null,
        messages: [{ id: "start", role: "user" as const, content: "start" }],
      };
      await collect(new ClaudeAgentAdapter(config), input);
      expect(saved).toBeDefined();
      const restored = JSON.parse(saved!) as SessionBinding;
      expect(restored.pending).toBeUndefined();
      expect(restored.unsupportedPendingTools).toBeUndefined();
      const events = await collect(new ClaudeAgentAdapter(config), {
        ...input,
        runId: "fresh",
        messages: [{ id: "next", role: "user", content: "new user turn" }],
      });
      expect(events.at(-1)?.type).toBe("RUN_FINISHED");
      expect(sdk.query).toHaveBeenCalledTimes(2);
      const after = JSON.parse(saved!) as SessionBinding;
      expect(after.pending).toBeUndefined();
      expect(after.unsupportedPendingTools).toBeUndefined();
    });

it.each([false, true])(
  "waits for each queued recovery turn before sending the next (error=%s)",
  async (isError) => {
    const received: unknown[] = [];
    let beforeFirstResult: unknown[] = [];
    let incoming: Promise<void> | undefined;
    let firstReceived!: () => void;
    const first = new Promise<void>((resolve) => {
      firstReceived = resolve;
    });
    sdk.query.mockImplementation(({ options, prompt }) =>
      (async function* () {
        incoming = (async () => {
          for await (const message of prompt) {
            received.push(message.message.content);
            firstReceived();
          }
        })();
        await options.hooks.PreToolUse.at(-1).hooks[0]({
          hook_event_name: "PreToolUse",
          tool_use_id: pending.id,
          tool_name: pending.name,
          tool_input: pending.input,
        });
        const result = {
          type: "result",
          subtype: "success",
          session_id: "original-session",
          is_error: false,
        };
        yield result;
        await first;
        // Let the SDK prompt consumer request its next item before completing turn one.
        await new Promise<void>((resolve) => setImmediate(resolve));
        beforeFirstResult = [...received];
        yield { ...result, is_error: isError };
        if (!isError) {
          await incoming;
          yield result;
        }
      })(),
    );
    const adapter = new ClaudeAgentAdapter({
      sessionRecovery: {
        profile: "profile",
        resolveProfile: async () => ({}),
        store: {
          load: async () => ({
            sessionId: "original-session",
            profile: "profile",
            pending: structuredClone(pending),
          }),
          save: async () => {},
        },
      },
    });
    const events = await collect(adapter, {
      ...request("allow"),
      messages: [
        { id: "first", role: "user", content: "First queued message" },
        { id: "second", role: "user", content: "Second queued message" },
      ],
    });
    await incoming;
    expect(beforeFirstResult).toEqual(["First queued message"]);
    expect(received).toEqual(
      isError
        ? ["First queued message"]
        : ["First queued message", "Second queued message"],
    );
    expect(events.at(-1)?.type).toBe(isError ? "RUN_ERROR" : "RUN_FINISHED");
    expect(sdk.query).toHaveBeenCalledOnce();
  },
);

it.each([false, true])(
  "completes the parent turn whether or not a background child resolved (resolved=%s)",
  async (resolved) => {
    let saved: SessionBinding | undefined;
    const child = {
      id: "child-read",
      name: "Read",
      input: { file_path: "/fixture" },
    };
    sdk.query.mockImplementation(() =>
      (async function* () {
        yield {
          type: "system",
          subtype: "init",
          session_id: "original-session",
        };
        yield {
          type: "assistant",
          uuid: "child-message",
          parent_tool_use_id: "parent-agent",
          message: {
            id: "child-message",
            content: [{ type: "tool_use", ...child }],
          },
        };
        yield {
          type: "user",
          parent_tool_use_id: null,
          message: {
            content: [
              {
                type: "tool_result",
                tool_use_id: "parent-agent",
                content: "Agent launched",
              },
            ],
          },
        };
        yield {
          type: "system",
          subtype: "task_notification",
          status: "completed",
          tool_use_id: "parent-agent",
        };
        if (resolved)
          yield {
            type: "user",
            parent_tool_use_id: "parent-agent",
            message: {
              content: [
                {
                  type: "tool_result",
                  tool_use_id: child.id,
                  content: "actual result",
                },
              ],
            },
          };
        yield {
          type: "result",
          session_id: "original-session",
          is_error: false,
        };
      })(),
    );
    const config = {
      sessionRecovery: {
        store: {
          load: async () => structuredClone(saved),
          save: async (_id: string, binding: SessionBinding) => {
            saved = structuredClone(binding);
          },
        },
        profile: "test",
        resolveProfile: async () => ({ cwd: "/original" }),
      },
    };
    const events = await collect(new ClaudeAgentAdapter(config), request());
    expect(events.at(-1)?.type).toBe("RUN_FINISHED");
    expect(saved).toBeDefined();
    expect(saved!.sessionId).toBe("original-session");
    expect(saved!.unsupportedPendingTools).toBeUndefined();
    const restarted = await collect(new ClaudeAgentAdapter(config), {
      ...request(),
      runId: "fresh",
      messages: [{ id: "next", role: "user", content: "new user turn" }],
    });
    expect(restarted.at(-1)?.type).toBe("RUN_FINISHED");
    expect(sdk.query).toHaveBeenCalledTimes(2);
  },
);

const subagentStore = (initial?: SessionBinding) => {
  const state = { saved: initial ? JSON.stringify(initial) : undefined };
  return {
    state,
    config: {
      sessionRecovery: {
        profile: "test",
        resolveProfile: async () => ({}),
        store: {
          load: async () =>
            state.saved
              ? (JSON.parse(state.saved) as SessionBinding)
              : undefined,
          save: async (_id: string, binding: SessionBinding) => {
            state.saved = JSON.stringify(binding);
          },
        },
      },
    },
  };
};
const newUserTurn = (id: string): RunAgentInput => ({
  ...request(),
  runId: id,
  messages: [{ id, role: "user", content: `turn ${id}` }],
});

it("lets the next message run after an error result ends the turn mid-subagent", async () => {
  sdk.query.mockImplementation(() =>
    (async function* () {
      yield { type: "system", subtype: "init", session_id: "original-session" };
      if (sdk.query.mock.calls.length === 1) {
        yield {
          type: "assistant",
          parent_tool_use_id: null,
          message: {
            id: "parent-message",
            content: [
              {
                type: "tool_use",
                id: "parent-agent",
                name: "Agent",
                input: { prompt: "work" },
              },
            ],
          },
        };
        yield {
          type: "assistant",
          parent_tool_use_id: "parent-agent",
          message: {
            id: "child-message",
            content: [{ type: "tool_use", ...pending, id: "child-read" }],
          },
        };
      }
      yield {
        type: "result",
        subtype:
          sdk.query.mock.calls.length === 1
            ? "error_during_execution"
            : "success",
        session_id: "original-session",
        is_error: sdk.query.mock.calls.length === 1,
      };
    })(),
  );
  const { state, config } = subagentStore();
  const failed = await collect(
    new ClaudeAgentAdapter(config),
    newUserTurn("first"),
  );
  expect(failed.at(-1)?.type).toBe("RUN_ERROR");
  expect(
    (JSON.parse(state.saved!) as SessionBinding).unsupportedPendingTools,
  ).toBeUndefined();
  const next = await collect(
    new ClaudeAgentAdapter(config),
    newUserTurn("next"),
  );
  expect(next.at(-1)?.type).toBe("RUN_FINISHED");
  expect(sdk.query).toHaveBeenCalledTimes(2);
});

it("still checks pending siblings after clearing a legacy child binding", async () => {
  // Older releases could save a parent pending call next to child-only
  // entries. Clearing the children leaves a single pending call, which must
  // still get the native-history sibling check.
  const calls = ["call-original", "sibling"].map((id) => ({
    ...pending,
    id,
    name: "mcp__ag_ui__confirm",
  }));
  let saved: SessionBinding = {
    sessionId: "original-session",
    profile: "original",
    pending: calls[0],
    unsupportedPendingTools: [
      { ...pending, id: "legacy-child", parentToolUseId: "parent-agent" },
    ],
  };
  sdk.getSessionMessages.mockResolvedValue([
    {
      message: {
        content: calls.map((call) => ({ type: "tool_use", ...call })),
      },
    },
  ]);
  const adapter = new ClaudeAgentAdapter({
    sessionRecovery: {
      profile: "original",
      resolveProfile: async () => ({ cwd: "/original" }),
      store: {
        load: async () => structuredClone(saved),
        save: async (_id, value) => {
          saved = structuredClone(value);
        },
      },
    },
  });
  const events = await collect(adapter, {
    ...request(),
    messages: [
      {
        id: "answer",
        role: "tool",
        toolCallId: calls[0].id,
        content: "actual result",
      },
      { id: "next-user", role: "user", content: "Keep this next message" },
    ],
  });
  expect(events.at(-1)).toMatchObject({
    type: "RUN_ERROR",
    message: expect.stringContaining("multiple pending tool calls"),
  });
  expect(saved.unsupportedPendingTools).toEqual(calls);
  expect(saved.pending).toEqual(calls[0]);
  expect(sdk.query).not.toHaveBeenCalled();
});

it("clears a legacy child-only binding when a new user message arrives", async () => {
  let atSdkStart: string | undefined;
  sdk.query.mockImplementation(() =>
    (async function* () {
      atSdkStart = state.saved;
      yield { type: "system", subtype: "init", session_id: "original-session" };
      yield {
        type: "result",
        subtype: "success",
        session_id: "original-session",
        is_error: false,
      };
    })(),
  );
  const { state, config } = subagentStore({
    sessionId: "original-session",
    profile: "test",
    unsupportedPendingTools: [
      { ...pending, id: "legacy-child", parentToolUseId: "parent-agent" },
    ],
  });
  const events = await collect(
    new ClaudeAgentAdapter(config),
    newUserTurn("next"),
  );
  expect(events.at(-1)?.type).toBe("RUN_FINISHED");
  expect(sdk.query).toHaveBeenCalledOnce();
  // Cleared and persisted before the SDK starts.
  expect(
    (JSON.parse(atSdkStart!) as SessionBinding).unsupportedPendingTools,
  ).toBeUndefined();
  expect(
    (JSON.parse(state.saved!) as SessionBinding).unsupportedPendingTools,
  ).toBeUndefined();
});

it.each(["empty", "assistant-last"] as const)(
  "keeps a legacy child-only binding without a new user turn (%s)",
  async (history) => {
    const { state, config } = subagentStore({
      sessionId: "original-session",
      profile: "test",
      unsupportedPendingTools: [
        { ...pending, id: "legacy-child", parentToolUseId: "parent-agent" },
      ],
    });
    const before = state.saved;
    const events = await collect(new ClaudeAgentAdapter(config), {
      ...request(),
      messages:
        history === "empty"
          ? []
          : [
              { id: "start", role: "user", content: "start" },
              { id: "reply", role: "assistant", content: "no new user turn" },
            ],
    });
    expect(events.at(-1)).toMatchObject({
      type: "RUN_ERROR",
      message: expect.stringContaining("child tool calls remain unresolved"),
    });
    expect(sdk.query).not.toHaveBeenCalled();
    expect(state.saved).toBe(before);
  },
);

it.each([
  { texts: [] as string[], label: "no assistant" },
  { texts: ["FINAL"], label: "one matching assistant" },
  { texts: ["OTHER"], label: "one non-matching assistant" },
  { texts: ["FINAL", "FINAL"], label: "two matching assistants" },
])(
  "reuses only the latest matching unstreamed assistant for result fallback: $label",
  async ({ texts }) => {
    sdk.query.mockImplementation(() =>
      (async function* () {
        for (const [i, text] of texts.entries())
          yield {
            type: "assistant",
            uuid: `row-${i}`,
            message: {
              id: `canonical-${i}`,
              role: "assistant",
              content: [{ type: "text", text }],
            },
          };
        yield {
          type: "result",
          subtype: "success",
          is_error: false,
          result: "FINAL",
          session_id: "original-session",
        };
      })(),
    );
    const events: any[] = await collect(new ClaudeAgentAdapter(), request());
    const assistants = events
      .find((e) => e.type === "MESSAGES_SNAPSHOT")
      .messages.filter((m: { role: string }) => m.role === "assistant");
    const matches = texts.length && texts.at(-1) === "FINAL";
    expect(assistants).toHaveLength(texts.length + (matches ? 0 : 1));
    const start = events.find((e) => e.type === "TEXT_MESSAGE_START");
    expect(start.messageId).toBe(assistants.at(-1).id);
    if (matches) expect(start.messageId).toBe(`canonical-${texts.length - 1}`);
  },
);

/** Pending tool calls as the real AG-UI client reducer computes them. */
const clientPendingToolCalls = async (
  input: RunAgentInput,
  events: BaseEvent[],
): Promise<string[] | undefined> => {
  let pendingIds: string[] | undefined;
  const agent = { messages: [], state: {} } as unknown as AbstractAgent;
  await lastValueFrom(
    defaultApplyEvents(input, from(events), agent, [
      {
        onRunFinishedEvent: (params) => {
          if (params.outcome === "success")
            pendingIds = params.pendingToolCallIds;
        },
      },
    ]).pipe(toArray()),
  );
  return pendingIds;
};

describe("SDK-only subagent child calls in the client's tool-call stream", () => {
  const frontend = {
    id: "frontend-call",
    name: "mcp__ag_ui__confirm",
    input: { ok: true },
  };
  const child = {
    id: "child-read",
    name: "Read",
    input: { file_path: "/fixture" },
  };
  const parentLaunch = {
    type: "assistant",
    parent_tool_use_id: null,
    message: {
      id: "parent-message",
      content: [
        {
          type: "tool_use",
          id: "parent-agent",
          name: "Agent",
          input: { prompt: "work", run_in_background: true },
        },
      ],
    },
  };
  const childCall = (call: typeof child = child) => ({
    type: "assistant",
    parent_tool_use_id: "parent-agent",
    message: {
      id: `${call.id}-message`,
      content: [{ type: "tool_use", ...call }],
    },
  });
  const childStream = (call: typeof child = child) =>
    [
      { type: "message_start", message: { id: `${call.id}-message` } },
      {
        type: "content_block_start",
        content_block: { type: "tool_use", ...call, input: {} },
      },
      {
        type: "content_block_delta",
        delta: {
          type: "input_json_delta",
          partial_json: JSON.stringify(call.input),
        },
      },
      { type: "content_block_stop" },
      { type: "message_stop" },
    ].map((event) => ({
      type: "stream_event",
      parent_tool_use_id: "parent-agent",
      event,
    }));
  const childResult = {
    type: "user",
    parent_tool_use_id: "parent-agent",
    message: {
      content: [
        { type: "tool_result", tool_use_id: child.id, content: "child done" },
      ],
    },
  };
  const parentResult = {
    type: "user",
    parent_tool_use_id: null,
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: "parent-agent",
          content: "Agent launched",
        },
      ],
    },
  };
  const turn = (): RunAgentInput => ({
    ...request(),
    tools: [
      { name: "confirm", description: "", parameters: { type: "object" } },
    ],
    messages: [{ id: "start", role: "user", content: "start" }],
  });
  const toolEventsFor = (events: BaseEvent[], id: string) =>
    events.filter(
      (event) =>
        (event as { toolCallId?: string }).toolCallId === id &&
        event.type.startsWith("TOOL_CALL"),
    );
  const indexOf = (events: BaseEvent[], type: string, id: string) =>
    events.findIndex(
      (event) =>
        event.type === type &&
        (event as { toolCallId?: string }).toolCallId === id,
    );

  it("streams a child call live, before its result arrives", async () => {
    sdk.query.mockImplementation(() =>
      (async function* () {
        yield { type: "system", subtype: "init", session_id: "s" };
        yield parentLaunch;
        yield childCall();
        yield parentResult;
        yield childResult;
        yield { type: "result", session_id: "s", is_error: false };
      })(),
    );
    const { config } = subagentStore();
    const input = turn();
    const events = await collect(new ClaudeAgentAdapter(config), input);
    expect(toolEventsFor(events, child.id).map((e) => e.type)).toEqual([
      "TOOL_CALL_START",
      "TOOL_CALL_ARGS",
      "TOOL_CALL_END",
      "TOOL_CALL_RESULT",
    ]);
    // Visible before the parent's own result, not held until the child's.
    expect(indexOf(events, "TOOL_CALL_START", child.id)).toBeLessThan(
      indexOf(events, "TOOL_CALL_RESULT", "parent-agent"),
    );
    expect(toolEventsFor(events, child.id).at(-1)).toMatchObject({
      content: "child done",
    });
    expect(await clientPendingToolCalls(input, events)).toEqual([]);
  });

  it.each(["streamed", "complete"] as const)(
    "closes an abandoned child once as not finished (%s)",
    async (path) => {
      sdk.query.mockImplementation(() =>
        (async function* () {
          yield { type: "system", subtype: "init", session_id: "s" };
          yield parentLaunch;
          if (path === "streamed") yield* childStream();
          yield childCall();
          yield parentResult;
          yield { type: "result", session_id: "s", is_error: false };
          // A late answer for the closed call is not sent a second time.
          yield childResult;
        })(),
      );
      const { config } = subagentStore();
      const input = turn();
      const events = await collect(new ClaudeAgentAdapter(config), input);
      expect(events.at(-1)).toMatchObject({ type: "RUN_FINISHED" });
      expect(toolEventsFor(events, child.id).map((e) => e.type)).toEqual([
        "TOOL_CALL_START",
        "TOOL_CALL_ARGS",
        "TOOL_CALL_END",
        "TOOL_CALL_RESULT",
      ]);
      expect(indexOf(events, "TOOL_CALL_START", child.id)).toBeLessThan(
        indexOf(events, "TOOL_CALL_RESULT", "parent-agent"),
      );
      const closing = toolEventsFor(events, child.id).at(-1);
      expect(closing).toMatchObject({
        role: "tool",
        content: ABANDONED_CHILD_TOOL_RESULT,
      });
      expect(ABANDONED_CHILD_TOOL_RESULT).toBe(
        "The subagent ended before this call returned a result.",
      );
      const snapshot = [...events]
        .reverse()
        .find((event) => event.type === "MESSAGES_SNAPSHOT") as unknown as {
        messages: Message[];
      };
      expect(
        snapshot.messages.filter(
          (m) => m.role === "tool" && m.toolCallId === child.id,
        ),
      ).toEqual([
        expect.objectContaining({
          content: ABANDONED_CHILD_TOOL_RESULT,
          error: ABANDONED_CHILD_TOOL_RESULT,
        }),
      ]);
      expect(await clientPendingToolCalls(input, events)).toEqual([]);
    },
  );

  it("leaves a deferred frontend call pending next to an abandoned child", async () => {
    sdk.query.mockImplementation(({ options }) =>
      (async function* () {
        yield { type: "system", subtype: "init", session_id: "s" };
        yield parentLaunch;
        yield childCall();
        yield parentResult;
        yield {
          type: "assistant",
          parent_tool_use_id: null,
          message: {
            id: "frontend-message",
            content: [{ type: "tool_use", ...frontend }],
          },
        };
        await options.hooks.PreToolUse.at(-1).hooks[0]({
          hook_event_name: "PreToolUse",
          session_id: "s",
          tool_use_id: frontend.id,
          tool_name: frontend.name,
          tool_input: frontend.input,
        });
        yield {
          type: "result",
          session_id: "s",
          is_error: false,
          stop_reason: "tool_deferred",
          deferred_tool_use: frontend,
        };
      })(),
    );
    const { state, config } = subagentStore();
    const input = turn();
    const events = await collect(new ClaudeAgentAdapter(config), input);
    expect(events.at(-1)).toMatchObject({
      type: "RUN_FINISHED",
      outcome: { type: "success", pendingToolCallIds: [frontend.id] },
    });
    expect(toolEventsFor(events, frontend.id).map((e) => e.type)).toEqual([
      "TOOL_CALL_START",
      "TOOL_CALL_ARGS",
      "TOOL_CALL_END",
    ]);
    expect(toolEventsFor(events, child.id).at(-1)).toMatchObject({
      type: "TOOL_CALL_RESULT",
      content: ABANDONED_CHILD_TOOL_RESULT,
    });
    expect(await clientPendingToolCalls(input, events)).toEqual([frontend.id]);
    expect((JSON.parse(state.saved!) as SessionBinding).pending).toEqual(
      frontend,
    );
  });

  it("gives a deferred child no closing result", async () => {
    const deferredChild = { ...frontend, id: "deferred-child" };
    sdk.query.mockImplementation(({ options }) =>
      (async function* () {
        yield { type: "system", subtype: "init", session_id: "s" };
        yield parentLaunch;
        yield childCall(deferredChild as unknown as typeof child);
        await options.hooks.PreToolUse.at(-1).hooks[0]({
          hook_event_name: "PreToolUse",
          session_id: "s",
          tool_use_id: deferredChild.id,
          tool_name: deferredChild.name,
          tool_input: deferredChild.input,
        });
        yield {
          type: "result",
          session_id: "s",
          is_error: false,
          stop_reason: "tool_deferred",
          deferred_tool_use: deferredChild,
        };
      })(),
    );
    const { state, config } = subagentStore();
    const events = await collect(new ClaudeAgentAdapter(config), turn());
    expect(toolEventsFor(events, deferredChild.id).map((e) => e.type)).toEqual([
      "TOOL_CALL_START",
      "TOOL_CALL_ARGS",
      "TOOL_CALL_END",
    ]);
    expect(
      (JSON.parse(state.saved!) as SessionBinding).unsupportedPendingTools,
    ).toEqual([
      { ...deferredChild, parentToolUseId: "parent-agent", deferred: true },
    ]);
  });
});

it.each([
  {
    name: "result text on API error",
    result: {
      type: "result",
      subtype: "success",
      is_error: true,
      result: "API rate limit exceeded",
      session_id: "11111111-1111-4111-8111-111111111111",
    },
  },
  {
    name: "errors array on SDKResultError",
    result: {
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: ["Execution failed", "Worker exited"],
      session_id: "11111111-1111-4111-8111-111111111111",
    },
  },
])(
  "emits one safe RUN_ERROR without assistant fallback in nativeChildRecovery ($name)",
  async ({ result }) => {
    const childrenSpy = vi
      .spyOn(NativeHistory.prototype, "children")
      .mockResolvedValue([]);
    sdk.query.mockImplementationOnce(() =>
      Object.assign(
        (async function* () {
          yield {
            type: "system",
            subtype: "init",
            claude_code_version: NATIVE_CLI_VERSION,
            session_id: "11111111-1111-4111-8111-111111111111",
          };
          yield result;
        })(),
        { close: vi.fn() },
      ),
    );
    try {
      const adapter = new ClaudeAgentAdapter({
        nativeChildRecovery: {
          directory: "unused",
          tools: ["Read"],
          execute: vi.fn(),
          acquire: async () => async () => {},
        },
      });
      const events = await collect(adapter, {
        ...request(),
        state: null,
        messages: [{ id: "u1", role: "user", content: "hello" }],
      });
      const types = events.map((event) => event.type);
      expect(types).not.toContain("TEXT_MESSAGE_START");
      expect(types).not.toContain("MESSAGES_SNAPSHOT");
      expect(types).not.toContain("RUN_FINISHED");
      expect(types.filter((type) => type === "RUN_ERROR")).toHaveLength(1);
      expect(events.at(-1)).toMatchObject({
        type: "RUN_ERROR",
        message:
          "SDK resume/run failed; check the original files, tools, credentials and execution configuration.",
      });
    } finally {
      childrenSpy.mockRestore();
    }
  },
);
