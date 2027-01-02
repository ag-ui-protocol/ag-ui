// CAO's interrupt contract, as read from awslabs/cli-agent-orchestrator at the
// release the integration README installs (cli-agent-orchestrator 2.7.0), in
// services/agui/run_plane.py and services/agui/handoff_approval.py:
//
// - Every interrupt the /agui/v1/run run plane reports is built from one place,
//   `AgUiInterrupt(...)` (run_plane.py:403-415), from the single interrupt type
//   `Interrupt(...)` (handoff_approval.py:761).
// - Its `reason` is `<namespace>:<local>`, from `classify_reason`
//   (handoff_approval.py:97-122): the namespace is kiro, claude-code, codex or
//   a kebab-cased provider name. The local part is one of permission_request,
//   trust_prompt, approval_request or unknown_prompt, and for claude-code also
//   plan_approval, bypass_prompt or model_upgrade_prompt (:159-217).
// - Every interrupt's `responseSchema` is `{ approved: boolean }` (required),
//   plus an optional `editedArgs` string only when "edit" is among its options
//   (run_plane.py:159-177). Options come from handoff_approval.py:566-607 and
//   :730-760 and are a subset of approve / deny / edit. They can omit "approve"
//   (bypass_prompt offers deny only; approve is dropped when the cursor is not
//   on the "Yes" row) and can be empty (model_upgrade_prompt). claude-code
//   permission_request offers approve and deny, not edit.
// - A resume entry is read by `_map_resume_payload` (run_plane.py:95-126):
//   `{ approved: true }` approves, `{ approved: false }` denies, a non-blank
//   `editedArgs` means edit, and anything else is an error
//   (run_plane.py:309-320). An entry with status "cancelled" denies
//   (run_plane.py:307-308).
//
// So every CAO interrupt takes `{ approved }`; none asks a question that needs
// a different payload. The fixtures below have the shape run_plane.py:388-415
// puts on the wire (camelCase metadata, empty message).
import assert from "node:assert/strict";
import test from "node:test";

import {
  ApprovalSession,
  batchAtClick,
  collectApprovals,
  type ResumeHost,
} from "./tool-approval";

const schema = (edit: boolean) => ({
  type: "object",
  properties: {
    approved: { type: "boolean", description: "true=approve, false=deny" },
    ...(edit ? { editedArgs: { type: "string" } } : {}),
  },
  required: ["approved"],
});

function caoInterrupt(
  id: string,
  provider: string,
  terminalId: string,
  reason: string,
  options: string[],
) {
  return {
    id,
    reason,
    message: "",
    metadata: { provider, terminalId, sessionName: "cao-demo", options },
    responseSchema: schema(options.includes("edit")),
  };
}

// One fixture per reason CAO can produce for the supported providers.
const FIXTURES = [
  caoInterrupt("i1", "claude_code", "t1", "claude-code:permission_request", [
    "approve",
    "deny",
  ]),
  caoInterrupt("i2", "claude_code", "t2", "claude-code:trust_prompt", [
    "approve",
    "deny",
  ]),
  caoInterrupt("i3", "kiro_cli", "t3", "kiro:permission_request", [
    "approve",
    "deny",
    "edit",
  ]),
  caoInterrupt("i4", "kiro_cli", "t4", "kiro:trust_prompt", [
    "approve",
    "deny",
  ]),
  caoInterrupt("i5", "codex", "t5", "codex:trust_prompt", ["approve", "deny"]),
  caoInterrupt("i6", "codex", "t6", "codex:approval_request", [
    "approve",
    "deny",
    "edit",
  ]),
  caoInterrupt("i7", "claude_code", "t7", "claude-code:unknown_prompt", [
    "approve",
    "deny",
  ]),
];

// Checks a payload against a responseSchema the way CAO's resume reads it.
function satisfies(
  payload: unknown,
  responseSchema: ReturnType<typeof schema>,
): boolean {
  if (!payload || typeof payload !== "object") return false;
  const body = payload as Record<string, unknown>;
  const allowed = Object.keys(responseSchema.properties);
  return (
    responseSchema.required.every((key) => typeof body[key] === "boolean") &&
    Object.keys(body).every((key) => allowed.includes(key))
  );
}

test("every CAO interrupt reason is recognised as an approval, with its terminal", () => {
  for (const interrupt of FIXTURES) {
    const [approval] = collectApprovals(undefined, [interrupt]);
    assert.equal(approval.generic, undefined, interrupt.reason);
    assert.equal(approval.id, interrupt.id);
    assert.equal(
      approval.request.cao?.terminalId,
      interrupt.metadata.terminalId,
    );
  }
});

test("resume entries built for CAO-shaped interrupts satisfy each responseSchema", async () => {
  const sent: { interruptId: string; status: string; payload: unknown }[][] =
    [];
  // The agent reports RUN_FINISHED once the resume run ends, as CAO does.
  const finishers = new Set<(runId: string) => Promise<void> | void>();
  const resumeAgent = {
    agentId: "tool_approval",
    subscribe(subscriber: {
      onRunFinishedEvent?: (p: {
        event: { result?: unknown; runId?: string };
        outcome?: string;
      }) => void | Promise<void>;
    }) {
      const finish = (runId: string) =>
        subscriber.onRunFinishedEvent?.({
          event: { runId },
          outcome: "success",
        });
      finishers.add(finish);
      return { unsubscribe: () => void finishers.delete(finish) };
    },
  };
  const host: ResumeHost = {
    subscribe: () => ({ unsubscribe() {} }),
    async runAgent({ resume, runId }) {
      sent.push(resume as (typeof sent)[number]);
      for (const finish of [...finishers]) await finish(runId);
    },
  };
  const session = new ApprovalSession(host, resumeAgent);
  // Answer the whole batch: approve the even ones, reject the odd ones.
  let outcome: Awaited<ReturnType<typeof session.answer>> = "waiting";
  for (const [index, interrupt] of FIXTURES.entries())
    outcome = await session.answer(FIXTURES, interrupt.id, index % 2 === 0);
  assert.deepEqual(outcome, { ok: true });
  assert.equal(sent.length, 1);
  assert.deepEqual(
    sent[0].map((entry) => entry.interruptId),
    FIXTURES.map((interrupt) => interrupt.id),
  );
  for (const entry of sent[0]) {
    const interrupt = FIXTURES.find((i) => i.id === entry.interruptId);
    assert.ok(interrupt);
    assert.equal(entry.status, "resolved");
    assert.ok(
      satisfies(entry.payload, interrupt.responseSchema),
      `${interrupt.reason}: ${JSON.stringify(entry.payload)} does not satisfy its responseSchema`,
    );
  }
});

test("approved is the only required field; editedArgs is optional and only valid with the edit option", () => {
  for (const interrupt of FIXTURES)
    assert.deepEqual(interrupt.responseSchema.required, ["approved"]);
  assert.equal(
    satisfies({ approved: true, editedArgs: "x" }, schema(false)),
    false,
  );
  assert.equal(satisfies({ approved: true }, schema(true)), true);
  assert.equal(satisfies({ editedArgs: "x" }, schema(true)), false);
});

// The options CAO will accept are on the interrupt (`metadata.options`). The
// page must not send a decision CAO has not offered.

// An interrupt with `metadata.options` set to any value, valid or not, or left
// out when `options` is undefined.
function withOptions(id: string, reason: string, options: unknown) {
  const { metadata, ...rest } = caoInterrupt(id, "claude_code", id, reason, []);
  const { options: _dropped, ...bare } = metadata;
  return {
    ...rest,
    metadata: options === undefined ? bare : { ...bare, options },
  };
}

test("metadata.options is kept on the card; an omitted list stays omitted", () => {
  const read = (options: unknown) =>
    collectApprovals(undefined, [
      withOptions("o", "claude-code:permission_request", options),
    ])[0];
  assert.deepEqual(read(["approve", "deny"]).request.cao?.options, [
    "approve",
    "deny",
  ]);
  assert.deepEqual(read(["deny"]).request.cao?.options, ["deny"]);
  assert.equal(
    "options" in (read(undefined).request.cao ?? {}),
    false,
    "an omitted list must not become an empty one",
  );
  assert.equal(read(undefined).unsupported, undefined);
});

test("a malformed options value never offers a choice", () => {
  for (const options of [
    "approve",
    null,
    5,
    { approve: true },
    [],
    [5, null],
  ]) {
    const [approval] = collectApprovals(undefined, [
      withOptions("m", "claude-code:permission_request", options),
    ]);
    assert.deepEqual(
      approval.request.cao?.options,
      [],
      JSON.stringify(options),
    );
    assert.equal(approval.unsupported, true, JSON.stringify(options));
  }
  // Non-string entries are dropped; a valid string entry still counts.
  const [kept] = collectApprovals(undefined, [
    withOptions("k", "claude-code:permission_request", [5, "deny"]),
  ]);
  assert.deepEqual(kept.request.cao?.options, ["deny"]);
  assert.equal(kept.unsupported, undefined);
});

test("a prompt with neither approve nor deny is unsupported and points to the CAO terminal", () => {
  for (const options of [[], ["edit"]]) {
    const [approval] = collectApprovals(undefined, [
      withOptions("e", "claude-code:model_upgrade_prompt", options),
    ]);
    assert.equal(approval.unsupported, true, JSON.stringify(options));
    assert.equal(approval.resolveInTerminal, true, JSON.stringify(options));
    assert.equal(approval.request.cao?.terminalId, "e");
  }
  // One boolean choice is enough to answer it.
  for (const options of [["deny"], ["approve"], ["approve", "deny", "edit"]]) {
    const [approval] = collectApprovals(undefined, [
      withOptions("a", "claude-code:permission_request", options),
    ]);
    assert.equal(approval.unsupported, undefined, JSON.stringify(options));
    assert.equal(approval.resolveInTerminal, undefined);
  }
});

test("the click-time batch carries each prompt's current options", () => {
  const pending = collectApprovals(undefined, [
    withOptions("x", "claude-code:permission_request", ["deny"]),
    withOptions("y", "claude-code:permission_request", undefined),
  ]);
  const batch = batchAtClick(pending, new Set(), "x");
  assert.deepEqual(batch, [
    { id: "x", answerable: true, options: ["deny"] },
    { id: "y", answerable: true },
  ]);
  assert.equal("options" in batch![1], false);
});

// A session whose runs finish, or fail, as the test asks.
function sessionFor(opts: { fail?: boolean } = {}) {
  const sent: unknown[][] = [];
  const finishers = new Set<(runId: string) => Promise<void> | void>();
  const agent = {
    agentId: "tool_approval",
    subscribe(subscriber: {
      onRunFinishedEvent?: (p: {
        event: { result?: unknown; runId?: string };
        outcome?: string;
      }) => void | Promise<void>;
    }) {
      const finish = (runId: string) =>
        subscriber.onRunFinishedEvent?.({
          event: { runId },
          outcome: "success",
        });
      finishers.add(finish);
      return { unsubscribe: () => void finishers.delete(finish) };
    },
  };
  const host: ResumeHost = {
    subscribe: () => ({ unsubscribe() {} }),
    async runAgent({ resume, runId }) {
      sent.push(resume.map((entry) => entry.payload));
      if (opts.fail) throw new Error("network down");
      for (const finish of [...finishers]) await finish(runId);
    },
  };
  return { session: new ApprovalSession(host, agent), sent };
}

// The batch the page builds when the person clicks on `id`.
const batchOf = (id: string, ...items: ReturnType<typeof withOptions>[]) =>
  batchAtClick(collectApprovals(undefined, items), new Set(), id)!;

test("CAO options constrain dispatch, and a refused click sends and locks nothing", async () => {
  const denied = withOptions("d", "claude-code:permission_request", ["deny"]);
  const empty = withOptions("e", "claude-code:model_upgrade_prompt", []);
  const { session, sent } = sessionFor();
  // A decision CAO has not offered.
  assert.equal(
    await session.answer(batchOf("d", denied), "d", true),
    "blocked",
  );
  // A batch holding a prompt with no supported choice.
  assert.equal(
    await session.answer(batchOf("d", denied, empty), "d", false),
    "blocked",
  );
  assert.equal(session.sentAnswers().size, 0);
  assert.deepEqual(sent, []);
  // Reject is still usable, and is the only thing that was sent.
  assert.deepEqual(await session.answer(batchOf("d", denied), "d", false), {
    ok: true,
  });
  assert.deepEqual(sent, [[{ approved: false }]]);
});

test("an earlier queued answer that CAO stops offering blocks the batch until it is changed", async () => {
  const both = (id: string) =>
    withOptions(id, "claude-code:permission_request", ["approve", "deny"]);
  const { session, sent } = sessionFor();
  assert.equal(
    await session.answer(batchOf("a", both("a"), both("b")), "a", true),
    "waiting",
  );
  // While the batch waits, CAO narrows prompt "a" to deny only.
  const narrowed = withOptions("a", "claude-code:permission_request", ["deny"]);
  assert.equal(
    await session.answer(batchOf("b", narrowed, both("b")), "b", true),
    "blocked",
  );
  assert.deepEqual(sent, []);
  assert.equal(session.sentAnswers().size, 0);
  // The blocked click was not recorded: "b" is still unanswered.
  assert.equal(
    await session.answer(batchOf("a", narrowed, both("b")), "a", false),
    "waiting",
  );
  assert.deepEqual(
    await session.answer(batchOf("b", narrowed, both("b")), "b", true),
    { ok: true },
  );
  assert.deepEqual(sent, [[{ approved: false }, { approved: true }]]);
});

test("the lock after an uncertain delivery still applies when options are given", async () => {
  const both = withOptions("a", "claude-code:permission_request", [
    "approve",
    "deny",
  ]);
  const { session, sent } = sessionFor({ fail: true });
  const first = await session.answer(batchOf("a", both), "a", true);
  assert.equal((first as { ok: boolean }).ok, false);
  assert.equal(session.sentAnswers().get("a"), true);
  // The sent answer cannot change ...
  assert.equal(await session.answer(batchOf("a", both), "a", false), "locked");
  // ... and the same answer can be retried.
  const retry = await session.answer(batchOf("a", both), "a", true);
  assert.equal((retry as { ok: boolean }).ok, false);
  assert.deepEqual(sent, [[{ approved: true }], [{ approved: true }]]);
});

test("a sent answer that CAO no longer offers is not resent", async () => {
  const both = withOptions("a", "claude-code:permission_request", [
    "approve",
    "deny",
  ]);
  const { session, sent } = sessionFor({ fail: true });
  await session.answer(batchOf("a", both), "a", true);
  const denyOnly = withOptions("a", "claude-code:permission_request", ["deny"]);
  assert.equal(
    await session.answer(batchOf("a", denyOnly), "a", true),
    "blocked",
  );
  assert.equal(sent.length, 1);
  // The earlier send stays locked.
  assert.equal(session.sentAnswers().get("a"), true);
});

test("without options every answer is allowed, as before", async () => {
  const bare = withOptions("a", "claude-code:permission_request", undefined);
  const { session, sent } = sessionFor();
  assert.deepEqual(await session.answer(batchOf("a", bare), "a", true), {
    ok: true,
  });
  assert.deepEqual(sent, [[{ approved: true }]]);
});
