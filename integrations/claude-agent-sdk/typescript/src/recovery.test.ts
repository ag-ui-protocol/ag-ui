import {
  getSessionMessages,
  type SessionStore,
} from "@anthropic-ai/claude-agent-sdk";
import { describe, it, expect } from "vitest";
import {
  RecoveryRun,
  clearStaleChildren,
  historicalToolResults,
  unresolvedToolUses,
} from "./recovery";
import type { SessionBinding } from "./recovery";
import type { RunAgentInput } from "@ag-ui/core";
const pending = {
  id: "call-original",
  name: "Bash",
  input: { command: "echo test" },
};
const input = (behavior?: "allow" | "deny"): RunAgentInput => ({
  threadId: "thread",
  runId: "run",
  messages: [],
  tools: [],
  context: [],
  state: {},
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
const hookInput = {
  hook_event_name: "PreToolUse" as const,
  tool_use_id: pending.id,
  tool_name: pending.name,
  tool_input: pending.input,
  session_id: "native",
  transcript_path: "/test",
  cwd: "/test",
};
describe("durable SDK deferral", () => {
  for (const behavior of ["allow", "deny"] as const)
    it(`resumes original call with ${behavior} after restart`, async () => {
      const first = new RecoveryRun(undefined, input());
      first.observe("native", "original-profile", {
        stop_reason: "tool_deferred",
        deferred_tool_use: pending,
      });
      const restored = new RecoveryRun(
        structuredClone(first.binding),
        input(behavior),
      );
      expect(
        await restored.hook(hookInput, pending.id, {
          signal: new AbortController().signal,
        }),
      ).toMatchObject({ hookSpecificOutput: { permissionDecision: behavior } });
      expect(restored.binding?.pending?.id).toBe(pending.id);
      restored.observe("native", "original-profile", {});
      expect(restored.binding).toEqual({
        sessionId: "native",
        profile: "original-profile",
      });
      expect(() => new RecoveryRun(restored.binding, input(behavior))).toThrow(
        "No saved SDK deferral matches this approval; historical callbacks cannot be recovered.",
      );
    });
  it("keeps unanswered deferrals actionable and rejects changed UUID", () => {
    const run = new RecoveryRun(
      { sessionId: "native", profile: "original", pending },
      input(),
    );
    expect(run.awaitingDecision).toBe(true);
    expect(run.interrupts[0].id).toBe(pending.id);
    expect(() => run.observe("replacement", "original")).toThrow("UUID");
  });
  it("does not recover callback history or parallel approvals", () => {
    expect(
      () =>
        new RecoveryRun(
          { sessionId: "native", profile: "original" },
          input("allow"),
        ),
    ).toThrow(
      "No saved SDK deferral matches this approval; historical callbacks cannot be recovered.",
    );
    const request = input("allow");
    request.resume!.push(request.resume![0]);
    expect(
      () =>
        new RecoveryRun(
          { sessionId: "native", profile: "original", pending },
          request,
        ),
    ).toThrow("one tool call");
  });
  it("does not consume a mismatched tool or unavailable tool", async () => {
    const run = new RecoveryRun(
      { sessionId: "native", profile: "original", pending },
      input("allow"),
    );
    expect(
      await run.hook({ ...hookInput, tool_input: {} }, pending.id, {
        signal: new AbortController().signal,
      }),
    ).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    expect(() => run.observe("native", "original", {})).toThrow(
      "does not match",
    );
    const unavailable = new RecoveryRun(
      { sessionId: "native", profile: "original", pending },
      input("allow"),
    );
    expect(() =>
      unavailable.observe("native", "original", {
        stop_reason: "tool_deferred_unavailable",
        is_error: true,
      }),
    ).toThrow("unavailable");
    // Neither failure consumes the saved deferral.
    expect(unavailable.binding?.pending).toEqual(pending);
    expect(run.binding?.pending).toEqual(pending);
  });
});
it("does not reopen an answered approval if the model subsequently fails", async () => {
  const run = new RecoveryRun(
    { sessionId: "native", profile: "profile", pending },
    input("allow"),
  );
  await run.hook(hookInput, pending.id, {
    signal: new AbortController().signal,
  });
  expect(run.observeToolResult(pending.id)).toBe(true);
  run.observe("native", "profile", { is_error: true });
  expect(run.binding?.pending).toBeUndefined();
});

it("restores middleware error metadata with the original payload after client reduction", async () => {
  const deferred = { id: "mcp-call", name: "mcp__ag_ui__draw", input: {} };
  const run = new RecoveryRun(
    { sessionId: "native", profile: "profile", pending: deferred },
    {
      ...input(),
      messages: [
        {
          id: "result",
          role: "tool",
          toolCallId: deferred.id,
          content: "original MCP error",
          metadata: { "ag-ui:tool-result": { error: "" } },
        },
      ],
    },
  );
  await run.hook(
    {
      ...hookInput,
      tool_use_id: deferred.id,
      tool_name: deferred.name,
      tool_input: {},
    },
    deferred.id,
    { signal: new AbortController().signal },
  );
  expect(run.resolveFrontendResult("draw", {})).toEqual({
    content: "original MCP error",
    error: "",
  });
  expect(() => run.resolveFrontendResult("draw", {})).toThrow(
    "no matching resumed result",
  );
});
const stateResult = {
  id: "state-call-result",
  role: "tool" as const,
  toolCallId: "state-call",
  content: "State updated successfully",
};
function mixedInput(behavior?: "allow" | "deny"): RunAgentInput {
  return {
    ...input(behavior),
    state: { todos: [{ title: "Persist across reload" }] },
    // Captured input order: the state call is hidden, so its result follows
    // the pending Bash call.
    messages: [
      {
        id: "native-call",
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
      stateResult,
    ],
  };
}
for (const behavior of ["allow", "deny"] as const)
  it(`accepts verified historical state results with native ${behavior}`, async () => {
    const request = mixedInput(behavior);
    const before = structuredClone(request);
    const run = new RecoveryRun(
      {
        sessionId: "native",
        profile: "original",
        pending: structuredClone(pending),
      },
      request,
      [],
      [stateResult],
    );
    expect(
      await run.hook(hookInput, pending.id, {
        signal: new AbortController().signal,
      }),
    ).toMatchObject({ hookSpecificOutput: { permissionDecision: behavior } });
    expect(run.observeToolResult(pending.id)).toBe(true);
    expect(run.observeToolResult(pending.id)).toBe(false);
    run.observe("native", "original", { is_error: true });
    expect(run.binding).toEqual({ sessionId: "native", profile: "original" });
    expect(request).toEqual(before);
    const reloaded = new RecoveryRun(
      structuredClone(run.binding),
      mixedInput(),
      [],
      [stateResult],
    );
    expect(reloaded.binding).toEqual({
      sessionId: "native",
      profile: "original",
    });
    // Only the verified native history accepts the trailing state result.
    expect(
      () => new RecoveryRun(structuredClone(run.binding), mixedInput()),
    ).toThrow("No saved SDK deferral matches this frontend result.");
    expect(
      () => new RecoveryRun(run.binding, request, [], [stateResult]),
    ).toThrow(
      "No saved SDK deferral matches this approval; historical callbacks cannot be recovered.",
    );
  });

it("rejects unverified, changed, duplicate and conflicting results in mixed history", () => {
  const binding = { sessionId: "native", profile: "original", pending };
  for (const result of [
    stateResult,
    { ...stateResult, content: "changed" },
    { ...stateResult, error: "changed" },
  ]) {
    const request = mixedInput("allow");
    request.messages[1] = result;
    expect(
      () =>
        new RecoveryRun(
          binding,
          request,
          [],
          result === stateResult ? [] : [stateResult],
        ),
    ).toThrow("No saved SDK deferral matches this frontend result.");
  }
  const duplicate = mixedInput("allow");
  duplicate.messages.push(stateResult);
  expect(() => new RecoveryRun(binding, duplicate, [], [stateResult])).toThrow(
    "Multiple results",
  );
  const conflicting = mixedInput("allow");
  conflicting.messages.push({ ...stateResult, toolCallId: pending.id });
  expect(
    () => new RecoveryRun(binding, conflicting, [], [stateResult]),
  ).toThrow("either a native decision");
  const wrong = mixedInput("allow");
  wrong.resume![0].interruptId = "wrong";
  expect(() => new RecoveryRun(binding, wrong, [], [stateResult])).toThrow(
    "No saved SDK deferral matches this approval",
  );
});

it("cold-restores legacy bindings using trusted transcript results, including pending reloads", async () => {
  const binding = { sessionId: "native", profile: "original", pending };
  let reads = 0;
  const loadHistory = async () => {
    reads++;
    return [stateResult];
  };
  const waiting = await RecoveryRun.restore(
    binding,
    mixedInput(),
    [],
    loadHistory,
  );
  expect(waiting.awaitingDecision).toBe(true);
  const approved = await RecoveryRun.restore(
    binding,
    mixedInput("allow"),
    [],
    loadHistory,
  );
  expect(approved.resuming).toBe(true);
  expect(reads).toBe(2);
  const wrong = mixedInput("allow");
  wrong.resume![0].interruptId = "wrong";
  await expect(
    RecoveryRun.restore(binding, wrong, [], loadHistory),
  ).rejects.toThrow("matches this approval");
  expect(reads).toBe(2);
  await expect(
    RecoveryRun.restore(binding, mixedInput("allow"), [], async () => []),
  ).rejects.toThrow("matches this frontend result");
  await expect(
    RecoveryRun.restore(binding, mixedInput("allow"), [], async () => {
      throw new Error("unreadable transcript");
    }),
  ).rejects.toThrow("unreadable transcript");
});

it("verifies legacy state history through the real SDK session-store reader", async () => {
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const store: SessionStore = {
    append: async () => {
      throw new Error("History verification must not write");
    },
    load: async (key) => {
      expect(key).toEqual({ projectKey: "-original", sessionId });
      return [
        {
          type: "user",
          uuid: "user",
          parentUuid: null,
          sessionId,
          message: { role: "user", content: "Update state then read" },
        },
        {
          type: "assistant",
          uuid: "state",
          parentUuid: "user",
          sessionId,
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "state-call",
                name: "mcp__ag_ui__ag_ui_update_state",
                input: {},
              },
            ],
          },
        },
        {
          type: "user",
          uuid: "result",
          parentUuid: "state",
          sessionId,
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "state-call",
                content: [{ type: "text", text: "State updated successfully" }],
              },
            ],
          },
        },
      ];
    },
  };
  const run = await RecoveryRun.restore(
    { sessionId, profile: "original", pending },
    mixedInput("allow"),
    [],
    async () =>
      historicalToolResults(
        await getSessionMessages(sessionId, {
          dir: "/original",
          sessionStore: store,
        }),
      ),
  );
  expect(run.resuming).toBe(true);
  expect(run.binding?.sessionId).toBe(sessionId);
});

it("accepts a verified native historical error carried only in client metadata", async () => {
  const history = historicalToolResults([
    {
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "state-call",
            content: "Permission denied",
            is_error: true,
          },
        ],
      },
    },
  ]);
  const request = mixedInput("allow");
  const result = {
    ...history[0],
    error: undefined,
    metadata: { "ag-ui:tool-result": { error: "Tool execution failed" } },
  };
  request.messages[1] = result;
  const binding = { sessionId: "native", profile: "original", pending };
  const run = await RecoveryRun.restore(
    binding,
    request,
    [],
    async () => history,
  );
  expect(
    await run.hook(hookInput, pending.id, {
      signal: new AbortController().signal,
    }),
  ).toMatchObject({ hookSpecificOutput: { permissionDecision: "allow" } });
  for (const invalid of [
    { ...result, content: "changed" },
    { ...result, error: "different explicit error" },
    {
      ...result,
      metadata: { "ag-ui:tool-result": { error: "different metadata error" } },
    },
    { ...result, metadata: { "ag-ui:tool-result": { error: true } } },
    { ...result, metadata: { "ag-ui:tool-result": null } },
  ]) {
    await expect(
      RecoveryRun.restore(
        binding,
        { ...request, messages: [invalid] },
        [],
        async () => history,
      ),
    ).rejects.toThrow("matches this frontend result");
  }
});

it.each([false, true])(
  "requires native results for parallel siblings (completed=%s)",
  async (completed) => {
    const meeting = {
      id: "meeting",
      name: "mcp__ag_ui__scheduleTime",
      input: { duration: 30 },
    };
    const binding = {
      sessionId: "native",
      profile: "original",
      pending: meeting,
    };
    const savedBinding = structuredClone(binding);
    const request: RunAgentInput = {
      ...input(),
      messages: [
        { id: "pie-result", role: "tool", toolCallId: "pie", content: "" },
        { id: "bar-result", role: "tool", toolCallId: "bar", content: "" },
        {
          id: "meeting-result",
          role: "tool",
          toolCallId: "meeting",
          content: "Meeting declined",
        },
      ],
    };
    const history = historicalToolResults([
      {
        message: {
          content: [
            {
              type: "tool_use",
              id: "pie",
              name: "mcp__ag_ui__pieChart",
              input: {},
            },
            {
              type: "tool_use",
              id: "bar",
              name: "mcp__ag_ui__barChart",
              input: {},
            },
            {
              type: "tool_use",
              id: meeting.id,
              name: meeting.name,
              input: meeting.input,
            },
            ...(completed
              ? ["pie", "bar"].map((id) => ({
                  type: "tool_result",
                  tool_use_id: id,
                  content: [{ type: "text", text: "" }],
                }))
              : []),
          ],
        },
      },
    ]);
    const restored = RecoveryRun.restore(
      binding,
      request,
      [],
      async () => history,
    );
    if (!completed) {
      // Native tool_use records alone do not prove that sibling replies were delivered.
      await expect(restored).rejects.toThrow("matches this frontend result");
      // A rejected restore leaves the saved binding untouched.
      expect(binding).toEqual(savedBinding);
      return;
    }
    const run = await restored;
    await run.hook(
      {
        ...hookInput,
        tool_use_id: meeting.id,
        tool_name: meeting.name,
        tool_input: meeting.input,
      },
      meeting.id,
      { signal: new AbortController().signal },
    );
    expect(run.resolveFrontendResult("scheduleTime", meeting.input)).toEqual({
      content: "Meeting declined",
    });
    expect(() =>
      run.resolveFrontendResult("scheduleTime", meeting.input),
    ).toThrow("no matching resumed result");
    expect(run.observeToolResult(meeting.id)).toBe(true);
    expect(run.binding?.pending).toBeUndefined();
  },
);
it("restores middleware error metadata with the original payload after client reduction", async () => {
  const deferred = { id: "mcp-call", name: "mcp__ag_ui__draw", input: {} };
  const run = new RecoveryRun(
    { sessionId: "native", profile: "profile", pending: deferred },
    {
      ...input(),
      messages: [
        {
          id: "result",
          role: "tool",
          toolCallId: deferred.id,
          content: "original MCP error",
          metadata: { "ag-ui:tool-result": { error: "" } },
        },
      ],
    },
  );
  await run.hook(
    {
      ...hookInput,
      tool_use_id: deferred.id,
      tool_name: deferred.name,
      tool_input: {},
    },
    deferred.id,
    { signal: new AbortController().signal },
  );
  expect(run.resolveFrontendResult("draw", {})).toEqual({
    content: "original MCP error",
    error: "",
  });
  expect(() => run.resolveFrontendResult("draw", {})).toThrow(
    "no matching resumed result",
  );
});

it("retains every deferred sibling and refuses cold batch continuation", async () => {
  const run = new RecoveryRun(undefined, input(), ["Bash"]);
  const calls = [0, 1, 2].map((n) => ({
    ...pending,
    id: `batch-${n}`,
    input: { command: `echo ${n}` },
  }));
  for (const call of calls)
    await run.hook(
      { ...hookInput, tool_use_id: call.id, tool_input: call.input },
      call.id,
      { signal: new AbortController().signal },
    );
  run.observe("native", "profile", {
    stop_reason: "tool_deferred",
    deferred_tool_use: calls[2],
  });
  expect(run.binding?.unsupportedPendingTools).toEqual(calls);
  expect(() => run.assertSupported()).toThrow("multiple pending tool calls");
  const saved = structuredClone(run.binding);
  expect(() => new RecoveryRun(saved, input())).toThrow(
    "multiple pending tool calls",
  );
  expect(saved).toEqual(run.binding);
});

it("finds unresolved native siblings without treating completed empty results as pending", async () => {
  const calls = [0, 1, 2].map((i) => ({
    type: "tool_use",
    ...pending,
    id: `call-${i}`,
  }));
  const history = [
    { message: { content: calls } },
    {
      message: {
        content: [{ type: "tool_result", tool_use_id: "call-0", content: "" }],
      },
    },
  ];
  expect(unresolvedToolUses(history).map((call) => call.id)).toEqual([
    "call-1",
    "call-2",
  ]);
  history.push({
    message: {
      content: [{ type: "tool_result", tool_use_id: "call-1", content: "" }],
    },
  });
  expect(unresolvedToolUses(history).map((call) => call.id)).toEqual([
    "call-2",
  ]);
});

it("retains an unresolved batch even when the SDK returns an error", async () => {
  const run = new RecoveryRun(undefined, input(), ["Bash"]);
  for (const id of ["first", "second"])
    await run.hook({ ...hookInput, tool_use_id: id }, id, {
      signal: new AbortController().signal,
    });
  run.observe("native", "profile", { is_error: true });
  expect(run.binding?.unsupportedPendingTools?.map((call) => call.id)).toEqual([
    "first",
    "second",
  ]);
  expect(() => run.assertSupported()).toThrow("multiple pending tool calls");
});

const newUserTurn = (): RunAgentInput => ({
  ...input(),
  messages: [{ id: "next", role: "user", content: "new user turn" }],
});

it.each([false, true])(
  "drops an unresolved non-deferred child at parent completion (parent deferral=%s)",
  (parentDeferred) => {
    const run = new RecoveryRun(undefined, input());
    run.observeChildTool(pending, "parent-agent");
    run.observeToolResult("parent-agent"); // Async launch/completion is not the child result.
    run.observe(
      "native",
      "profile",
      parentDeferred
        ? {
            stop_reason: "tool_deferred",
            deferred_tool_use: { ...pending, id: "parent-read" },
          }
        : {},
    );
    // The parent session never resumes a child inside a subagent transcript;
    // only a genuinely deferred child is retained as unsupported.
    expect(run.binding?.unsupportedPendingTools).toBeUndefined();
    expect(run.binding?.pending?.id).toBe(
      parentDeferred ? "parent-read" : undefined,
    );
    expect(() => run.assertSupported()).not.toThrow();
    // The saved binding round-trips with no child left to clear, and a new
    // user turn is accepted; a parent deferral stays actionable.
    const saved = JSON.parse(JSON.stringify(run.binding));
    expect(clearStaleChildren(saved, newUserTurn())).toBe(false);
    const restored = new RecoveryRun(saved, newUserTurn());
    expect(restored.awaitingDecision).toBe(parentDeferred);
    expect(restored.interrupts.map((interrupt) => interrupt.id)).toEqual(
      parentDeferred ? ["parent-read"] : [],
    );
  },
);

it.each(["parent-agent", "wrong-parent"])(
  "resolves a deferred child only by a result under its own parent (%s)",
  async (resultParent) => {
    const run = new RecoveryRun(undefined, input(), ["Bash"]);
    run.observeChildTool(pending, "parent-agent");
    expect(
      await run.hook(hookInput, pending.id, {
        signal: new AbortController().signal,
      }),
    ).toMatchObject({ hookSpecificOutput: { permissionDecision: "defer" } });
    const changed = run.observeToolResult(pending.id, resultParent);
    run.observe("native", "profile", {});
    if (resultParent === "parent-agent") {
      // The correlated result resolves the deferred child. Nothing was saved
      // yet, so there is nothing to persist; the effect shows at turn end.
      expect(changed).toBe(false);
      expect(run.binding?.unsupportedPendingTools).toBeUndefined();
      expect(() => run.assertSupported()).not.toThrow();
      return;
    }
    // A result under another parent is a different call: the deferred child
    // stays retained and keeps blocking.
    expect(changed).toBe(false);
    expect(run.binding?.unsupportedPendingTools).toEqual([
      { ...pending, parentToolUseId: "parent-agent", deferred: true },
    ]);
    expect(() => run.assertSupported()).toThrow(
      "child deferral recovery is unsupported",
    );
  },
);

it("does not let an abandoned child hold back batch completion", async () => {
  // A batch retained at turn end is cleared once all its calls resolve; an
  // abandoned child dropped at that turn end must not keep it retained.
  const run = new RecoveryRun(undefined, input(), ["Bash"]);
  run.observeChildTool({ ...pending, id: "abandoned-child" }, "parent-agent");
  for (const id of ["first", "second"])
    await run.hook({ ...hookInput, tool_use_id: id }, id, {
      signal: new AbortController().signal,
    });
  run.observe("native", "profile", { is_error: true });
  expect(run.binding?.unsupportedPendingTools?.map((call) => call.id)).toEqual([
    "first",
    "second",
  ]);
  expect(run.observeToolResult("first")).toBe(false);
  expect(run.observeToolResult("second")).toBe(true);
  expect(run.binding?.unsupportedPendingTools).toBeUndefined();
});

it("forwards an approval's message and updated input to the hook", async () => {
  const run = new RecoveryRun(
    { sessionId: "native", profile: "original", pending },
    {
      ...input(),
      resume: [
        {
          interruptId: pending.id,
          status: "resolved",
          payload: {
            behavior: "allow",
            message: "edited",
            updatedInput: { command: "echo edited" },
          },
        },
      ],
    },
  );
  expect(
    await run.hook(hookInput, pending.id, {
      signal: new AbortController().signal,
    }),
  ).toEqual({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      permissionDecisionReason: "edited",
      updatedInput: { command: "echo edited" },
    },
  });
});

it("does not retain children when an error result ends the turn mid-subagent", () => {
  const run = new RecoveryRun(undefined, input());
  run.observeChildTool(pending, "parent-agent");
  run.observe("native", "profile", { is_error: true });
  expect(run.binding?.unsupportedPendingTools).toBeUndefined();
  expect(() => run.assertSupported()).not.toThrow();
  expect(
    () => new RecoveryRun(structuredClone(run.binding), newUserTurn()),
  ).not.toThrow();
});

const legacyChild = {
  ...pending,
  id: "legacy-child",
  parentToolUseId: "parent-agent",
};

it("clears a legacy child-only binding for a new user message", () => {
  const binding: SessionBinding = {
    sessionId: "native",
    profile: "profile",
    unsupportedPendingTools: [structuredClone(legacyChild)],
  };
  expect(clearStaleChildren(binding, newUserTurn())).toBe(true);
  expect(binding.unsupportedPendingTools).toBeUndefined();
  const run = new RecoveryRun(binding, newUserTurn());
  expect(() => run.assertSupported()).not.toThrow();
  expect(run.awaitingDecision).toBe(false);
});

it("never clears children in the RecoveryRun constructor", () => {
  // Clearing has a single owner: the adapter clears and saves before it
  // restores. The constructor must neither clear nor mutate the binding.
  const binding: SessionBinding = {
    sessionId: "native",
    profile: "profile",
    unsupportedPendingTools: [structuredClone(legacyChild)],
  };
  const before = structuredClone(binding);
  expect(() => new RecoveryRun(binding, newUserTurn())).toThrow(
    "child tool calls remain unresolved",
  );
  expect(binding).toEqual(before);
});

it("accepts input without a tools list", () => {
  const { tools: _omitted, ...rest } = input();
  const run = new RecoveryRun(undefined, rest as RunAgentInput);
  expect(run.tools).toEqual([]);
  run.observe("native", "profile", {});
  expect(run.binding).toEqual({ sessionId: "native", profile: "profile" });
});

it.each([
  "resume",
  "tool-result",
  "pending-child",
  "parent-entry",
  "deferred-marker",
  "empty-history",
  "assistant-last",
])("keeps a legacy child binding blocking for %s", (kind) => {
  const binding: SessionBinding = {
    sessionId: "native",
    profile: "profile",
    unsupportedPendingTools: [structuredClone(legacyChild)],
  };
  let incoming = newUserTurn();
  if (kind === "resume")
    incoming = {
      ...incoming,
      resume: [
        {
          interruptId: legacyChild.id,
          status: "resolved",
          payload: { behavior: "allow" },
        },
      ],
    };
  else if (kind === "tool-result")
    incoming.messages.push({
      id: "late",
      role: "tool",
      toolCallId: legacyChild.id,
      content: "late",
    });
  else if (kind === "pending-child")
    binding.pending = {
      id: legacyChild.id,
      name: legacyChild.name,
      input: legacyChild.input,
    };
  else if (kind === "parent-entry")
    binding.unsupportedPendingTools!.push({ ...pending, id: "parent" });
  else if (kind === "empty-history") incoming.messages = [];
  else if (kind === "assistant-last")
    incoming.messages.push({
      id: "reply",
      role: "assistant",
      content: "no new user turn",
    });
  else binding.unsupportedPendingTools![0].deferred = true;
  const before = structuredClone(binding);
  expect(clearStaleChildren(binding, incoming)).toBe(false);
  expect(binding).toEqual(before);
  // Every case keeps a child entry, so the child check (which runs before
  // the batch check) is the one that refuses, even with a parent entry.
  expect(() => new RecoveryRun(binding, incoming)).toThrow(
    /^Claude SDK child tool calls remain unresolved/,
  );
  expect(binding).toEqual(before);
});

it("keeps a retained batch until its open child call has a correlated result", async () => {
  const run = new RecoveryRun(undefined, input(), ["Bash"]);
  for (const id of ["first", "second"])
    await run.hook({ ...hookInput, tool_use_id: id }, id, {
      signal: new AbortController().signal,
    });
  expect(run.checkpointDeferred("native", "profile")).toBe(true);
  run.observeChildTool({ ...pending, id: "child" }, "parent-agent");
  expect(run.observeToolResult("first")).toBe(false);
  expect(run.observeToolResult("second")).toBe(false);
  expect(run.binding?.unsupportedPendingTools?.map((call) => call.id)).toEqual([
    "first",
    "second",
  ]);
  expect(run.observeToolResult("child", "parent-agent")).toBe(true);
  expect(run.binding?.unsupportedPendingTools).toBeUndefined();
});

it("never promotes an unresolved child deferral into a parent approval", async () => {
  const run = new RecoveryRun(undefined, input(), ["Bash"]);
  run.observeChildTool(pending, "parent-agent");
  run.observe("native", "profile", {
    stop_reason: "tool_deferred",
    deferred_tool_use: pending,
  });
  expect(run.binding?.pending).toBeUndefined();
  expect(run.binding?.unsupportedPendingTools).toEqual([
    { ...pending, parentToolUseId: "parent-agent", deferred: true },
  ]);
  expect(() => run.assertSupported()).toThrow(
    "child deferral recovery is unsupported",
  );
  // A genuinely deferred child keeps blocking later turns, even a new user message.
  expect(
    () => new RecoveryRun(structuredClone(run.binding), newUserTurn()),
  ).toThrow("child deferral recovery is unsupported");
});

it("retains only host-deferred child calls on parent completion", () => {
  const ordinary = {
    id: "child-ordinary",
    name: "Read",
    input: { file_path: "/ordinary" },
  };
  const deferred = {
    id: "child-deferred",
    name: "Read",
    input: { file_path: "/deferred" },
  };
  const run = new RecoveryRun(undefined, input(), ["AskUserQuestion"]);
  expect(run.observeChildTool(ordinary, "parent-agent")).toBe(false);
  run.observeHostDeferral(deferred, "child-agent");
  expect(run.observeChildTool(deferred, "parent-agent", "child-agent")).toBe(
    true,
  );
  run.observe("native", "profile", {});
  expect(run.binding?.unsupportedPendingTools).toEqual([
    { ...deferred, parentToolUseId: "parent-agent", deferred: true },
  ]);
  expect(run.binding?.pending).toBeUndefined();
  expect(() => run.assertSupported()).toThrow(
    "child deferral recovery is unsupported",
  );
});

it("records a host-deferred child from hook identity before its assistant record", () => {
  const deferred = {
    id: "child-deferred",
    name: "Read",
    input: { file_path: "/deferred" },
  };
  const run = new RecoveryRun(undefined, input(), ["AskUserQuestion"]);
  run.observeHostDeferral(deferred, "child-agent");
  run.observe("native", "profile", {});
  expect(run.binding?.unsupportedPendingTools).toEqual([
    { ...deferred, parentToolUseId: "", deferred: true },
  ]);
  expect(run.binding?.pending).toBeUndefined();
  expect(() => run.assertSupported()).toThrow(
    "child deferral recovery is unsupported",
  );
});

it("promotes a hook-first host-deferred child when its assistant record arrives", () => {
  const deferred = {
    id: "child-deferred",
    name: "Read",
    input: { file_path: "/deferred" },
  };
  const run = new RecoveryRun(undefined, input(), ["AskUserQuestion"]);
  run.observeHostDeferral(deferred, "child-agent");
  run.observe("native", "profile");
  expect(run.observeChildTool(deferred, "parent-agent", "child-agent")).toBe(
    true,
  );
  run.observe("native", "profile");
  expect(run.binding?.unsupportedPendingTools).toEqual([
    { ...deferred, parentToolUseId: "parent-agent", deferred: true },
  ]);
});

it.each([
  { resultParent: null, clears: false },
  { resultParent: "other-parent", clears: false },
  { resultParent: "parent-agent", clears: true },
])(
  "reconciles an early child result only when its parent binds ($resultParent)",
  ({ resultParent, clears }) => {
    const child = {
      id: "shared-read",
      name: "Read",
      input: { file_path: "/shared" },
    };
    const run = new RecoveryRun(undefined, input(), ["AskUserQuestion"]);
    run.observeHostDeferral(child, "child-agent");
    run.observe("native", "profile");
    expect(run.observeToolResult(child.id, resultParent, "child-agent")).toBe(
      false,
    );
    expect(run.binding?.unsupportedPendingTools).toEqual([
      { ...child, parentToolUseId: "", deferred: true },
    ]);
    expect(run.observeChildTool(child, "parent-agent", "child-agent")).toBe(
      true,
    );
    run.observe("native", "profile");
    if (clears) {
      expect(run.binding?.unsupportedPendingTools).toBeUndefined();
      expect(() => run.assertSupported()).not.toThrow();
      return;
    }
    expect(run.binding?.unsupportedPendingTools).toEqual([
      { ...child, parentToolUseId: "parent-agent", deferred: true },
    ]);
    expect(run.binding?.pending).toBeUndefined();
    expect(() => run.assertSupported()).toThrow(
      "child deferral recovery is unsupported",
    );
  },
);

it("keeps sibling host-deferred child diagnostics separate by agent", () => {
  const child = {
    id: "shared-read",
    name: "Read",
    input: { file_path: "/shared" },
  };
  const run = new RecoveryRun(undefined, input(), ["AskUserQuestion"]);
  run.observeHostDeferral(child, "agent-b");
  run.observe("native", "profile");
  expect(run.observeChildTool(child, "parent-a", "agent-a")).toBe(false);
  run.observe("native", "profile");
  expect(run.binding?.unsupportedPendingTools).toEqual([
    { ...child, parentToolUseId: "", deferred: true },
  ]);
  // A result without an agent identity cannot choose between two siblings.
  expect(run.observeToolResult(child.id, "parent-a")).toBe(false);
  expect(run.binding?.unsupportedPendingTools).toEqual([
    { ...child, parentToolUseId: "", deferred: true },
  ]);
  expect(run.observeToolResult(child.id, "parent-a", "agent-a")).toBe(false);
  expect(run.binding?.unsupportedPendingTools).toEqual([
    { ...child, parentToolUseId: "", deferred: true },
  ]);
  expect(run.observeChildTool(child, "parent-b", "agent-b")).toBe(true);
  run.observe("native", "profile");
  expect(run.binding?.unsupportedPendingTools).toEqual([
    { ...child, parentToolUseId: "parent-b", deferred: true },
  ]);
  expect(run.binding?.pending).toBeUndefined();
});

it("does not let a buffered top-level result erase a host-deferred child", () => {
  const child = {
    id: "shared-read",
    name: "Read",
    input: { file_path: "/shared" },
  };
  const run = new RecoveryRun(undefined, input(), ["AskUserQuestion"]);
  run.observeHostDeferral(child, "child-agent");
  run.observe("native", "profile");
  expect(run.observeToolResult(child.id, null)).toBe(false);
  expect(run.binding?.unsupportedPendingTools).toEqual([
    { ...child, parentToolUseId: "", deferred: true },
  ]);
});

it.each([
  { bDeferred: false, blocks: false },
  { bDeferred: true, blocks: true },
])(
  "saves a resolved deferred child while an ordinary sibling is open (B deferred=$bDeferred)",
  ({ bDeferred, blocks }) => {
    const a = {
      id: "child-a",
      name: "Read",
      input: { file_path: "/a" },
    };
    const b = {
      id: "child-b",
      name: "Read",
      input: { file_path: "/b" },
    };
    const run = new RecoveryRun(undefined, input(), ["AskUserQuestion"]);
    run.observeHostDeferral(a, "agent-a");
    run.observe("native", "profile");
    expect(run.observeChildTool(a, "parent-a", "agent-a")).toBe(true);
    run.observe("native", "profile");
    expect(run.observeChildTool(b, "parent-b", "agent-b")).toBe(false);
    if (bDeferred) run.observeHostDeferral(b, "agent-b");
    expect(run.observeToolResult(a.id, "parent-a", "agent-a")).toBe(true);
    if (blocks) {
      expect(run.binding?.unsupportedPendingTools).toEqual([
        { ...b, parentToolUseId: "parent-b", deferred: true },
      ]);
      expect(() => run.assertSupported()).toThrow(
        "child deferral recovery is unsupported",
      );
      expect(
        () => new RecoveryRun(structuredClone(run.binding), newUserTurn()),
      ).toThrow("child deferral recovery is unsupported");
      return;
    }
    expect(run.binding?.unsupportedPendingTools).toBeUndefined();
    expect(() => run.assertSupported()).not.toThrow();
    expect(
      () => new RecoveryRun(structuredClone(run.binding), newUserTurn()),
    ).not.toThrow();
  },
);

it("persists both resolutions before the ordinary child finishes", async () => {
  const run = new RecoveryRun(undefined, input(), [pending.name]);
  const a = { id: "a", name: "Read", input: { file_path: "/a" } };
  const b = { id: "b", name: "Read", input: { file_path: "/b" } };
  run.observeHostDeferral(a, "agent-a");
  run.observeChildTool(a, "parent-a", "agent-a");
  run.observe("native", "profile");
  run.observeChildTool(b, "parent-b", "agent-b");
  await run.hook(hookInput, pending.id, {
    signal: new AbortController().signal,
  });

  // Mirror the adapter's save-on-change behavior.
  let saved = structuredClone(run.binding);
  if (run.observeToolResult(a.id, "parent-a", "agent-a"))
    saved = structuredClone(run.binding);
  const afterA = saved;
  if (run.observeToolResult(pending.id, null))
    saved = structuredClone(run.binding);

  // Stop before the parent result can repair a stale checkpoint.
  expect(saved?.unsupportedPendingTools).toBeUndefined();
  expect(() => new RecoveryRun(saved, newUserTurn())).not.toThrow();
  expect(afterA?.unsupportedPendingTools).toEqual([pending]);
});

it("keeps a partial batch blocked across a later child checkpoint", async () => {
  const run = new RecoveryRun(undefined, input(), [pending.name]);
  for (const id of ["first", "second"])
    await run.hook({ ...hookInput, tool_use_id: id }, id, {
      signal: new AbortController().signal,
    });
  expect(run.checkpointDeferred("native", "profile")).toBe(true);
  run.observeToolResult("first", null);

  const child = { id: "child", name: "Read", input: { file_path: "/a" } };
  run.observeChildTool(child, "parent", "agent");
  run.observeHostDeferral(child, "agent");
  run.observe("native", "profile");
  let saved = structuredClone(run.binding);
  if (run.observeToolResult(child.id, "parent", "agent"))
    saved = structuredClone(run.binding);

  // Interrupt before the terminal result, with "second" still unresolved.
  expect(saved?.pending).toBeUndefined();
  expect(saved?.unsupportedPendingTools).toContainEqual({
    ...pending,
    id: "second",
  });
  expect(() => new RecoveryRun(saved, newUserTurn())).toThrow(
    /child tool calls remain unresolved|multiple pending tool calls/,
  );

  expect(run.observeToolResult("second", null)).toBe(true);
  expect(run.binding?.unsupportedPendingTools).toBeUndefined();
  expect(
    () => new RecoveryRun(structuredClone(run.binding), newUserTurn()),
  ).not.toThrow();
});

it("does not record a top-level host deferral as a child diagnostic", () => {
  const run = new RecoveryRun(undefined, input(), ["AskUserQuestion"]);
  run.observeHostDeferral(pending);
  run.observe("native", "profile");
  expect(run.binding?.unsupportedPendingTools).toBeUndefined();
  expect(() => run.assertSupported()).not.toThrow();
});

it("keeps a host-deferred child diagnostic across a later batch checkpoint", async () => {
  const child = {
    id: "child-deferred",
    name: "Read",
    input: { file_path: "/deferred" },
  };
  const run = new RecoveryRun(undefined, input(), ["AskUserQuestion"]);
  expect(run.observeChildTool(child, "parent-agent", "child-agent")).toBe(
    false,
  );
  run.observeHostDeferral(child, "child-agent");
  for (const id of ["first", "second"])
    await run.hook(
      {
        ...hookInput,
        tool_use_id: id,
        tool_name: "AskUserQuestion",
        tool_input: { question: id },
      },
      id,
      { signal: new AbortController().signal },
    );
  expect(run.checkpointDeferred("native", "profile")).toBe(true);
  expect(run.binding?.unsupportedPendingTools).toEqual([
    { id: "first", name: "AskUserQuestion", input: { question: "first" } },
    { id: "second", name: "AskUserQuestion", input: { question: "second" } },
    { ...child, parentToolUseId: "parent-agent", deferred: true },
  ]);
});

it("preserves stored child diagnostics when current deferTools differ", () => {
  const binding = {
    sessionId: "native",
    profile: "profile",
    unsupportedPendingTools: [
      {
        id: "legacy-child-read",
        name: "Read",
        input: { file_path: "/fixture" },
        parentToolUseId: "parent-agent",
      },
    ],
  };
  const saved = structuredClone(binding);
  expect(() => new RecoveryRun(binding, input(), ["AskUserQuestion"])).toThrow(
    "child deferral recovery is unsupported",
  );
  expect(binding).toEqual(saved);
});

describe("guards on the saved call: each fails closed instead of losing the call", () => {
  const frontend = {
    id: "frontend-call",
    name: "mcp__ag_ui__confirm",
    input: { ok: true },
  };
  const frontendBinding = (): SessionBinding => ({
    sessionId: "native",
    profile: "profile",
    pending: structuredClone(frontend),
  });
  const frontendResultTurn = (
    ...extra: RunAgentInput["messages"]
  ): RunAgentInput => ({
    ...input(),
    messages: [
      {
        id: "result",
        role: "tool",
        toolCallId: frontend.id,
        content: "confirmed",
      },
      ...extra,
    ],
  });
  const frontendHook = {
    ...hookInput,
    tool_use_id: frontend.id,
    tool_name: frontend.name,
    tool_input: { ...frontend.input },
  };
  const savedBash = (): SessionBinding => ({
    sessionId: "native",
    profile: "profile",
    pending: structuredClone(pending),
  });
  const signal = () => ({ signal: new AbortController().signal });
  const approval = (
    status: "resolved" | "cancelled",
    payload?: unknown,
  ): RunAgentInput => ({
    ...input(),
    resume: [{ interruptId: pending.id, status, payload } as never],
  });

  it("refuses duplicate frontend results even before a user message", () => {
    expect(
      () =>
        new RecoveryRun(
          frontendBinding(),
          frontendResultTurn(
            {
              id: "again",
              role: "tool",
              toolCallId: frontend.id,
              content: "confirmed",
            },
            { id: "next", role: "user", content: "next" },
          ),
        ),
    ).toThrow(/^Multiple results for one deferred tool call\.$/);
  });

  it("denies a cancelled approval with a reason", async () => {
    const run = new RecoveryRun(savedBash(), approval("cancelled"));
    expect(await run.hook(hookInput, pending.id, signal())).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "Cancelled by user",
      },
    });
  });

  it.each([
    { payload: undefined, label: "no payload" },
    { payload: {}, label: "no behavior" },
    { payload: { behavior: "maybe" }, label: "an unknown behavior" },
  ])("requires allow or deny on a resolved approval: $label", ({ payload }) => {
    expect(
      () => new RecoveryRun(savedBash(), approval("resolved", payload)),
    ).toThrow("requires behavior: allow or deny");
  });

  it("refuses a result for the saved call that skipped its hook", () => {
    const run = new RecoveryRun(savedBash(), input("allow"));
    expect(() => run.observeToolResult(pending.id)).toThrow(
      "without applying its approval hook",
    );
    expect(run.binding?.pending).toEqual(pending);
  });

  it("refuses completion that did not replay the saved call", () => {
    const run = new RecoveryRun(savedBash(), input("allow"));
    expect(() => run.observe("native", "profile", {})).toThrow(
      "did not replay the saved deferred tool call",
    );
    expect(run.binding?.pending).toEqual(pending);
  });

  it("requires the frontend result to reach the original tool", async () => {
    const run = new RecoveryRun(frontendBinding(), frontendResultTurn());
    await run.hook(frontendHook, frontend.id, signal());
    expect(() => run.observe("native", "profile", {})).toThrow(
      "did not deliver the submitted frontend result",
    );
    expect(() => run.observeToolResult(frontend.id)).toThrow(
      "omitted the submitted frontend result",
    );
    expect(run.binding?.pending).toEqual(frontend);
  });

  it("matches a frontend result only to the saved arguments", async () => {
    const run = new RecoveryRun(frontendBinding(), frontendResultTurn());
    await run.hook(frontendHook, frontend.id, signal());
    expect(() => run.resolveFrontendResult("confirm", { ok: false })).toThrow(
      "no matching resumed result",
    );
    expect(run.resolveFrontendResult("confirm", { ok: true })).toEqual({
      content: "confirmed",
    });
    expect(run.observeToolResult(frontend.id)).toBe(true);
    expect(run.binding?.pending).toBeUndefined();
  });

  it("clears a resolved single retained call on a new turn", () => {
    const binding: SessionBinding = {
      sessionId: "native",
      profile: "profile",
      unsupportedPendingTools: [structuredClone(pending)],
    };
    new RecoveryRun(binding, newUserTurn()).observe("native", "profile", {});
    expect(binding.unsupportedPendingTools).toBeUndefined();
  });

  it("keeps the tools a resumed call was deferred with", () => {
    const savedTools = [
      {
        name: "confirm",
        description: "Confirm",
        parameters: { type: "object" },
      },
    ];
    const current: RunAgentInput = {
      ...input(),
      tools: [
        { name: "other", description: "Other", parameters: { type: "object" } },
      ],
    };
    const binding = { ...frontendBinding(), frontendTools: savedTools };
    const run = new RecoveryRun(binding, current);
    expect(run.tools).toEqual(savedTools);
    run.observe("native", "profile");
    expect(binding.frontendTools).toEqual(savedTools);
    // Without a pending call the run takes the tools it was sent.
    const fresh = new RecoveryRun(
      { sessionId: "native", profile: "profile", frontendTools: savedTools },
      current,
    );
    expect(fresh.tools.map((tool) => tool.name)).toEqual(["other"]);
  });

  it.each([
    { deferred: { name: "Bash", input: {} }, label: "no id" },
    { deferred: { id: "call", input: {} }, label: "no name" },
    { deferred: { id: "call", name: "Bash" }, label: "no input" },
    {
      deferred: { id: "call", name: "Bash", input: "not an object" },
      label: "a non-object input",
    },
  ])("refuses a deferral with $label", ({ deferred }) => {
    const run = new RecoveryRun(undefined, input());
    expect(() =>
      run.observe("native", "profile", {
        stop_reason: "tool_deferred",
        deferred_tool_use: deferred as never,
      }),
    ).toThrow("missing its original tool identity/input");
  });
});
