import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { test, type TestContext } from "node:test";
import { EventType, type Message, type RunAgentInput } from "@ag-ui/core";
import { EventSchemas } from "@ag-ui/core/schemas";
import {
  BYTEPLUS_FAKE_AGENT_IDS,
  BYTEPLUS_FAKE_PREFIX,
  registerBytePlusManagedAgentsFake,
} from "./byteplus-managed-agents-fake";

// The Dojo package is CommonJS while its e2e directory is ESM.
const require = createRequire(import.meta.url);
const { BytePlusRestTransport } =
  require("../../../integrations/byteplus-managed-agents/typescript/src/index.ts") as typeof import("../../../integrations/byteplus-managed-agents/typescript/src");
const { authenticatePrincipal, issuePrincipalToken, verifyPrincipalToken } =
  require("../../../integrations/byteplus-managed-agents/typescript/examples/auth.ts") as typeof import("../../../integrations/byteplus-managed-agents/typescript/examples/auth");
const { createExampleServer } =
  require("../../../integrations/byteplus-managed-agents/typescript/examples/server.ts") as typeof import("../../../integrations/byteplus-managed-agents/typescript/examples/server");
const { APPROVAL_NATIVE_TOOLS, DISABLED_NATIVE_TOOLS } =
  require("../../../integrations/byteplus-managed-agents/typescript/examples/agents.ts") as typeof import("../../../integrations/byteplus-managed-agents/typescript/examples/agents");
const { BytePlusDojoHttpAgent, bytePlusIdentity, createBytePlusDojoRuntime } =
  require("../src/lib/byteplus-managed-agents.ts") as typeof import("../src/lib/byteplus-managed-agents");
const { createCopilotEndpointSingleRoute } =
  require("@copilotkit/runtime/v2") as typeof import("@copilotkit/runtime/v2");
const clientRequire = createRequire(require.resolve("@copilotkit/react-core/v2"));
const { HttpAgent: InstalledHttpAgent } =
  clientRequire("@ag-ui/client") as typeof import("@ag-ui/client");

const secret = "byteplus-test-only-application-signing-secret";
async function listen(t: TestContext, server: http.Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const input = (
  messages: Message[] = [{ id: "u1", role: "user", content: "Hello" }],
): RunAgentInput => ({
  threadId: "http-fake-thread",
  runId: "http-run-1",
  messages,
  tools: [],
  context: [],
});

async function setup(t: TestContext) {
  let mountPath!: string;
  let mounted!: { handleRequest(req: http.IncomingMessage, res: http.ServerResponse, subPath: string): Promise<boolean> };
  const fake = registerBytePlusManagedAgentsFake({
    mount: (path, handler) => { mountPath = path; mounted = handler; },
  });
  const native = await listen(
    t,
    http.createServer((req, res) => {
      const pathname = new URL(req.url ?? "/", "http://fake.invalid").pathname;
      if (pathname !== mountPath && !pathname.startsWith(`${mountPath}/`)) {
        res.writeHead(404);
        res.end();
        return;
      }
      void mounted
        .handleRequest(
          req,
          res,
          pathname.slice(mountPath.length) || "/",
        )
        .then((handled) => {
          if (!handled) {
            res.writeHead(404);
            res.end();
          }
        })
        .catch(() => {
          res.destroy();
        });
    }),
  );
  const transport = new BytePlusRestTransport({
    apiKey: "local-fake-only",
    baseUrl: `${native}/byteplus/api/v3`,
  });
  const url = await listen(
    t,
    createExampleServer({
      authenticate: (req) => authenticatePrincipal(req, secret),
      features: Object.fromEntries(
        Object.entries(BYTEPLUS_FAKE_AGENT_IDS).map(([feature, id]) => [
          feature,
          {
            managedAgentId: id,
            environmentId: "env_fake",
            transport,
            turnTimeoutMs: 5000,
            enableSharedState: true,
          },
        ]),
      ),
    }),
  );
  const post = (feature: string, body: unknown) =>
    fetch(`${url}/${feature}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${issuePrincipalToken(secret, "test-browser")}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
  return { fake, post, transport, url, native };
}
async function events(response: Response) {
  assert.equal(response.status, 200);
  const result = (await response.text())
    .split("\n\n")
    .filter((frame) => frame.startsWith("data:"))
    .map((frame) => EventSchemas.parse(JSON.parse(frame.slice(5).trim())));
  assert.equal(
    result.some((event) => event.type === EventType.RUN_ERROR),
    false,
  );
  assert.equal(
    result.find((event) => event.type === EventType.RUN_STARTED)
      ?.protocolVersion,
    "1.0",
  );
  return result;
}

async function nativeSession(
  t: TestContext,
  feature = "agentic_chat",
  customNames: string[] = [],
  builtinTools = DISABLED_NATIVE_TOOLS,
) {
  const fixture = await setup(t);
  const session = await fixture.transport.createSession({
    agent: {
      type: "agent_with_overrides",
      id: BYTEPLUS_FAKE_AGENT_IDS[feature],
      tools: [
        ...builtinTools,
        ...customNames.map((name) => ({
          type: "custom", name, description: "Demo test tool",
          input_schema: { type: "object" },
        })),
      ],
    },
    environment_id: "env_fake",
  }, AbortSignal.timeout(5000));
  const submit = (events: unknown) => fetch(
    `${fixture.native}${BYTEPLUS_FAKE_PREFIX}/${session.id}/events`,
    {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ events }),
    },
  );
  const history = async () => {
    const data: Record<string, unknown>[] = [];
    let page: string | undefined;
    do {
      const response = await fixture.transport.listEvents(session.id, {
        signal: AbortSignal.timeout(5000), page,
      });
      data.push(...response.data);
      page = response.next_page;
    } while (page);
    return data;
  };
  return { ...fixture, session, submit, history };
}
const prompt = (text = "Hello") => ({
  id: "native-prompt", type: "user.message", content: [{ type: "text", text }],
});

test("mounted native fake rejects unrelated paths without creating a session", async (t) => {
  const { native, fake } = await setup(t);
  for (const path of ["/", "/other/api/v3/sessions", `${BYTEPLUS_FAKE_PREFIX}-other`]) {
    const response = await fetch(`${native}${path}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        agent: { type: "agent_with_overrides", id: BYTEPLUS_FAKE_AGENT_IDS.agentic_chat, tools: DISABLED_NATIVE_TOOLS },
        environment_id: "env_fake",
      }),
    });
    assert.equal(response.status, 404);
  }
  assert.equal(fake.sessionsCreated, 0);
});

test("native fake validates session fields before creating a session", async (t) => {
  const { native, fake } = await setup(t);
  const agent = { type: "agent_with_overrides", id: BYTEPLUS_FAKE_AGENT_IDS.agentic_chat, tools: DISABLED_NATIVE_TOOLS };
  for (const body of [
    null, [], {}, { agent: null, environment_id: "env_fake" },
    { agent, environment_id: 1 }, { agent, environment_id: "" },
    { agent: { ...agent, id: 1 }, environment_id: "env_fake" },
  ]) {
    const response = await fetch(`${native}${BYTEPLUS_FAKE_PREFIX}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 400);
    assert.equal(fake.sessionsCreated, 0);
  }
});

test("native fake rejects malformed events and batches before receipts or mutation", async (t) => {
  const { fake, submit, history } = await nativeSession(t);
  for (const batch of [
    undefined, null, {}, [], [null], [1], [{}],
    [{ ...prompt(), id: 1 }], [{ ...prompt(), id: "" }],
    [{ ...prompt(), content: null }], [{ ...prompt(), content: [] }],
    [{ ...prompt(), content: [{ type: "text", text: 42 }] }],
    [{ ...prompt(), content: [{ type: "image", text: "not text" }] }],
    [{ ...prompt(), created_at: "forged" }],
    [prompt(), prompt()],
    [prompt(), { ...prompt(), content: [] }],
    [prompt(), { ...prompt("conflict") }],
  ]) {
    assert.equal((await submit(batch)).status, 400);
    assert.deepEqual(await history(), []);
    assert.deepEqual(fake.submittedEvents, []);
  }
  const first = await submit([prompt()]);
  assert.equal(first.status, 200);
  const receipt = await first.json();
  const before = await history();
  assert.deepEqual(await (await submit([prompt()])).json(), receipt);
  assert.equal((await submit([prompt("changed")])).status, 409);
  assert.deepEqual(await history(), before);
  assert.equal(fake.submittedEvents.length, 1);
});

test("native fake rejects wrong-kind, malformed and conflicting custom results without consuming the pending call", async (t) => {
  const { fake, submit, history } = await nativeSession(t, "agentic_chat", ["change_background"]);
  assert.equal((await submit([prompt("Change the background")])).status, 200);
  const before = await history();
  const callId = before.find((event) => event.type === "agent.custom_tool_use")!.id;
  const result = {
    id: "result", type: "user.custom_tool_result", custom_tool_use_id: callId,
    content: [{ type: "text", text: "Displayed" }],
  };
  for (const batch of [
    [{ id: "confirmation", type: "user.tool_confirmation", tool_use_id: callId, result: "allow" }],
    [{ ...result, custom_tool_use_id: "" }],
    [{ ...result, custom_tool_use_id: 1 }],
    [{ ...result, content: [{ text: "Missing type" }] }],
    [{ ...result, is_error: "false" }],
    [result, result],
    [result, { ...result, id: "other" }],
    [result, { ...result, content: [{ type: "text", text: "Conflict" }] }],
  ]) {
    assert.equal((await submit(batch)).status, 400);
    assert.deepEqual(await history(), before);
    assert.equal(fake.submittedEvents.length, 1);
  }
  const accepted = await submit([result]);
  assert.equal(accepted.status, 200);
  const receipt = await accepted.json();
  const after = await history();
  assert.deepEqual(await (await submit([result])).json(), receipt);
  assert.equal((await submit([{ ...result, is_error: true }])).status, 409);
  assert.equal((await submit([{ ...result, id: "replacement" }])).status, 409);
  assert.deepEqual(await history(), after);
  assert.equal(fake.submittedEvents.length, 2);
  assert.deepEqual(after.at(-1)?.stop_reason, { type: "end_turn" });
});

test("native fake accepts only explicit permission decisions for builtin calls", async (t) => {
  const { submit, history } = await nativeSession(t, "human_in_the_loop", [], APPROVAL_NATIVE_TOOLS);
  assert.equal((await submit([prompt()])).status, 200);
  const before = await history();
  const callId = before.find((event) => event.type === "agent.tool_use")!.id;
  const confirmation = { id: "decision", type: "user.tool_confirmation", tool_use_id: callId, result: "deny" };
  for (const event of [
    { id: "wrong", type: "user.custom_tool_result", custom_tool_use_id: callId, content: [{ type: "text", text: "Approved" }] },
    { ...confirmation, result: true }, { ...confirmation, result: "yes" },
    { ...confirmation, tool_use_id: null }, { ...confirmation, deny_message: 1 },
  ]) {
    assert.equal((await submit([event])).status, 400);
    assert.deepEqual(await history(), before);
  }
  assert.equal((await submit([confirmation])).status, 200);
  const after = await history();
  assert.match(JSON.stringify(after), /Permission denied/);
  assert.equal((await submit([{ ...confirmation, result: "allow" }])).status, 409);
  assert.deepEqual(await history(), after);
});

test("native fake validates shared-state result JSON before accepting it", async (t) => {
  const { submit, history, fake } = await nativeSession(t, "shared_state", ["ag_ui_read_state", "ag_ui_commit_state"]);
  await submit([prompt()]);
  const before = await history();
  const callId = before.find((event) => event.type === "agent.custom_tool_use")!.id;
  const result = (text: string) => ({
    id: "state-result", type: "user.custom_tool_result", custom_tool_use_id: callId,
    content: [{ type: "text", text }],
  });
  for (const text of ["not JSON", "null", "[]", "{}", '{"state":null,"revision":0}',
    '{"state":{"recipe":{}},"revision":-1}', '{"state":{"recipe":{}},"revision":"0"}']) {
    const response = await submit([result(text)]);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "Invalid fake state result" });
    assert.deepEqual(await history(), before);
    assert.equal(fake.submittedEvents.length, 1);
  }
  assert.equal((await submit([result(JSON.stringify({
    state: { recipe: { title: "User recipe", ingredients: ["Keep me"] } }, revision: 3,
  }))])).status, 200);
  const commit = (await history()).find((event) => event.name === "ag_ui_commit_state");
  assert.deepEqual(commit?.input, {
    state: { recipe: { title: "BytePlus Garden Pasta", ingredients: ["Keep me"] } }, revision: 3,
  });
});

test("native fake accepts a failed state read without fabricating a commit", async (t) => {
  const { submit, history } = await nativeSession(t, "shared_state", ["ag_ui_read_state", "ag_ui_commit_state"]);
  await submit([prompt()]);
  const callId = (await history()).find((event) => event.type === "agent.custom_tool_use")!.id;
  assert.equal((await submit([{
    id: "failed-state-read", type: "user.custom_tool_result", custom_tool_use_id: callId,
    content: [{ type: "text", text: "Application state unavailable" }], is_error: true,
  }])).status, 200);
  const after = await history();
  assert.equal(after.some((event) => event.name === "ag_ui_commit_state"), false);
  assert.equal(after.some((event) => event.type === "session.error"), false);
  assert.match(JSON.stringify(after), /The application tool failed/);
  assert.deepEqual(after.at(-1)?.stop_reason, { type: "end_turn" });
});

test("native fake refuses unregistered fixture tools and contains deferred failures", async (t) => {
  for (const feature of ["agentic_chat", "backend_tool_rendering", "tool_based_generative_ui", "shared_state"]) {
    const { submit, history } = await nativeSession(t, feature, ["unrelated_registered_tool"]);
    assert.equal((await submit([prompt("Change the background")])).status, 200);
    const after = await history();
    assert.equal(after.some((event) => event.type === "agent.custom_tool_use"), false);
    assert.deepEqual(after.find((event) => event.type === "session.error")?.error, {
      message: "BytePlus demo fixture failed",
    });
    assert.equal(after.at(-1)?.type, "session.status_terminated");
    assert.equal((await submit([{ ...prompt(), id: "retry" }])).status, 409);
  }
});

test("HTTP snapshots keep each user prompt before its streamed reply across turns", async (t) => {
  const { url, fake } = await setup(t);
  const client = new InstalledHttpAgent({
    url: `${url}/agentic_chat`,
    threadId: "ordered-chat",
    initialMessages: [{ id: "first-user", role: "user", content: "Hi, my name is Alex." }],
    headers: { Authorization: `Bearer ${issuePrincipalToken(secret, "ordered-browser")}` },
  });
  await client.runAgent();
  assert.deepEqual(client.messages.map((message) => message.role), ["user", "assistant"]);
  client.addMessage({ id: "second-user", role: "user", content: "What is my name?" });
  await client.runAgent();
  assert.deepEqual(client.messages.map((message) => message.role), ["user", "assistant", "user", "assistant"]);
  assert.match(String(client.messages.at(-1)?.content), /Alex/);
  assert.equal(fake.sessionsCreated, 1);
});

test("HTTP snapshots place a deferred prompt after tool continuation and before its own reply", async (t) => {
  const { url, fake } = await setup(t);
  const client = new InstalledHttpAgent({
    url: `${url}/agentic_chat`,
    threadId: "ordered-continuation",
    initialMessages: [{ id: "first-user", role: "user", content: "Hi, my name is Alex. Change the background." }],
    headers: { Authorization: `Bearer ${issuePrincipalToken(secret, "ordered-browser")}` },
  });
  const tools = [{
    name: "change_background", description: "Change background",
    parameters: { type: "object", properties: { background: { type: "string" } }, required: ["background"] },
  }];
  await client.runAgent({ tools });
  const call = client.messages.find((message) => message.role === "assistant")?.toolCalls?.[0];
  assert.ok(call);
  client.addMessage({ id: "display-result", role: "tool", toolCallId: call.id, content: "Displayed" });
  client.addMessage({ id: "second-user", role: "user", content: "What is my name?" });
  await client.runAgent({ tools });
  assert.deepEqual(client.messages.map((message) => message.role),
    ["user", "assistant", "tool", "assistant", "user", "assistant"]);
  assert.match(String(client.messages[3]?.content), /Frontend result accepted/);
  assert.match(String(client.messages.at(-1)?.content), /Alex/);
  assert.equal(fake.submittedEvents.filter((event) => event.type === "user.custom_tool_result").length, 1);
  assert.equal(fake.sessionsCreated, 1);
});

test("native HTTP fake disables bash unless explicitly enabled with always_ask", async (t) => {
  const { fake, transport } = await setup(t);
  const policies = [
    { tools: DISABLED_NATIVE_TOOLS, enabled: false },
    {
      tools: [
        {
          ...DISABLED_NATIVE_TOOLS[0],
          configs: [
            {
              name: "bash",
              enabled: false,
              permission_policy: { type: "always_ask" },
            },
          ],
        },
      ],
      enabled: false,
    },
    { tools: APPROVAL_NATIVE_TOOLS, enabled: true },
  ];
  for (const { tools, enabled } of policies) {
    const signal = AbortSignal.timeout(5000);
    const session = await transport.createSession(
      {
        agent: {
          type: "agent_with_overrides",
          id: BYTEPLUS_FAKE_AGENT_IDS.human_in_the_loop,
          tools,
        },
        environment_id: "env_fake",
      },
      signal,
    );
    await transport.sendEvents(
      session.id,
      [
        {
          id: `prompt-${session.id}`,
          type: "user.message",
          content: [
            {
              type: "text",
              text: "Request bash to run exactly: printf AGUI_APPROVAL_PROBE.",
            },
          ],
        },
      ],
      signal,
    );
    const history: Record<string, unknown>[] = [];
    let page: string | undefined;
    do {
      const response = await transport.listEvents(session.id, { signal, page });
      history.push(...response.data);
      page = response.next_page;
    } while (page);
    const calls = history.filter((event) =>
      ["agent.tool_use", "agent.custom_tool_use"].includes(String(event.type)),
    );
    assert.equal(calls.length, enabled ? 1 : 0);
    assert.equal(
      history.some((event) => event.type === "agent.tool_result"),
      false,
    );
    assert.equal(history.at(-1)?.type, "session.status_idle");
    if (enabled) {
      assert.equal(calls[0]!.name, "bash");
      assert.equal(calls[0]!.evaluated_permission, "ask");
      assert.deepEqual(history.at(-1)?.stop_reason, {
        type: "requires_action",
        event_ids: [calls[0]!.id],
      });
    } else {
      assert.deepEqual(history.at(-1)?.stop_reason, { type: "end_turn" });
      assert.match(
        JSON.stringify(history),
        /Bash is disabled. No command was executed/,
      );
    }
  }
  assert.equal(fake.sessionsCreated, policies.length);
  assert.equal(
    fake.submittedEvents.some((event) => event.type === "user.tool_confirmation"),
    false,
    "enabling bash must not fabricate user approval",
  );
});

test("native HTTP fake rejects inherited or unsupported builtin policies before creating sessions", async (t) => {
  const { fake, native } = await setup(t);
  const disabled = DISABLED_NATIVE_TOOLS[0]!;
  const unsupported = [
    { label: "inherited catalog", tools: undefined },
    { label: "empty catalog", tools: [] },
    {
      label: "custom-only catalog",
      tools: [{ type: "custom", name: "generate_haiku" }],
    },
    {
      label: "custom tool without a name",
      tools: [disabled, { type: "custom", description: "Missing name", input_schema: {} }],
    },
    {
      label: "custom tool without an input schema",
      tools: [disabled, { type: "custom", name: "generate_haiku", description: "Missing schema" }],
    },
    {
      label: "enabled default builtins",
      tools: [
        {
          ...disabled,
          default_config: { ...disabled.default_config, enabled: true },
        },
      ],
    },
    {
      label: "missing explicit permission policy",
      tools: [{ ...disabled, configs: [{ name: "bash", enabled: true }] }],
    },
    {
      label: "automatic bash approval",
      tools: [
        {
          ...disabled,
          configs: [
            {
              name: "bash",
              enabled: true,
              permission_policy: { type: "always_allow" },
            },
          ],
        },
      ],
    },
    {
      label: "unsupported builtin",
      tools: [
        {
          ...disabled,
          configs: [
            {
              name: "web_search",
              enabled: true,
              permission_policy: { type: "always_ask" },
            },
          ],
        },
      ],
    },
    {
      label: "conflicting toolsets",
      tools: [disabled, ...APPROVAL_NATIVE_TOOLS],
    },
    {
      label: "unsupported native tool type",
      tools: [disabled, { type: "mcp" }],
    },
    {
      label: "unsupported policy rules",
      tools: [
        {
          ...disabled,
          default_config: {
            enabled: false,
            permission_policy: { type: "always_ask", rules: [] },
          },
        },
      ],
    },
  ];
  for (const { label, tools } of unsupported) {
    const response = await fetch(`${native}${BYTEPLUS_FAKE_PREFIX}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        agent: {
          type: "agent_with_overrides",
          id: BYTEPLUS_FAKE_AGENT_IDS.human_in_the_loop,
          tools,
        },
        environment_id: "env_fake",
      }),
    });
    assert.equal(response.status, 400, label);
    assert.deepEqual(
      await response.json(),
      { error: "Unsupported fake tool policy" },
      label,
    );
    assert.equal(fake.sessionsCreated, 0, label);
  }
  assert.deepEqual(fake.submittedEvents, []);
});

test("native HTTP fake exercises session reuse, inclusive paginated history and browser tool continuation", async (t) => {
  const { fake, post } = await setup(t);
  const tools = [
    {
      name: "change_background",
      description: "Change background",
      parameters: {
        type: "object",
        properties: { background: { type: "string" } },
        required: ["background"],
      },
    },
  ];
  const first = await events(
    await post("agentic_chat", {
      ...input([
        {
          id: "u1",
          role: "user",
          content: "Hi, my name is Alex. Change the background.",
        },
      ]),
      tools,
    }),
  );
  const call = first.find((event) => event.type === EventType.TOOL_CALL_START)!;
  assert.equal(
    fake.submittedEvents.some(
      (event) => event.type === "user.custom_tool_result",
    ),
    false,
  );
  const snapshot = first.findLast(
    (event) => event.type === EventType.MESSAGES_SNAPSHOT,
  )!.messages as Message[];
  const second = await events(
    await post("agentic_chat", {
      ...input([
        ...snapshot,
        {
          id: "tool-result",
          role: "tool",
          toolCallId: call.toolCallId,
          content: '{"rendered":true}',
        },
      ]),
      runId: "http-run-2",
      tools,
    }),
  );
  const history = second.findLast(
    (event) => event.type === EventType.MESSAGES_SNAPSHOT,
  )!.messages as Message[];
  const third = await events(
    await post("agentic_chat", {
      ...input([
        ...history,
        { id: "u2", role: "user", content: "What is my name?" },
      ]),
      runId: "http-run-3",
      tools,
    }),
  );
  assert.match(JSON.stringify(third), /Your name is Alex/);
  assert.equal(fake.sessionsCreated, 1);
  assert.equal(
    fake.submittedEvents.filter((event) => event.type === "user.message")
      .length,
    2,
  );
});

test("native HTTP fake preserves pending approval until an explicit deny resume", async (t) => {
  const { fake, post } = await setup(t);
  const first = await events(await post("human_in_the_loop", input()));
  const terminal = first.findLast(
    (event) => event.type === EventType.RUN_FINISHED,
  )!;
  assert.equal(terminal.outcome?.type, "interrupt");
  if (terminal.outcome?.type !== "interrupt")
    throw new Error("Expected interrupt");
  assert.equal(
    fake.submittedEvents.some(
      (event) => event.type === "user.tool_confirmation",
    ),
    false,
  );
  const history = first.findLast(
    (event) => event.type === EventType.MESSAGES_SNAPSHOT,
  )!.messages as Message[];
  const resumed = await events(
    await post("human_in_the_loop", {
      ...input(history),
      runId: "http-run-2",
      resume: [
        {
          interruptId: terminal.outcome.interrupts[0]!.id,
          status: "resolved",
          payload: { allow: false },
        },
      ],
    }),
  );
  assert.match(JSON.stringify(resumed), /No command was executed/);
  assert.equal(
    fake.submittedEvents.find(
      (event) => event.type === "user.tool_confirmation",
    )?.result,
    "deny",
  );
});

test("Dojo Stop sends an explicit cancel request without aborting local transport first", async (t) => {
  const { fake, url } = await setup(t);
  const agent = new BytePlusDojoHttpAgent({
    url: `${url}/agentic_chat`,
    headers: {
      Authorization: `Bearer ${issuePrincipalToken(secret, "test-browser")}`,
    },
  });
  let cancellation: Promise<void> | undefined;
  const completion = new Promise<void>((resolve, reject) => {
    agent
      .run(
        input([
          { id: "u1", role: "user", content: "Keep running until I stop" },
        ]),
      )
      .subscribe({
        next: (event) => {
          try {
            const parsed = EventSchemas.parse(event);
            if (parsed.type === EventType.TEXT_MESSAGE_CONTENT) {
              cancellation ??= agent.abortRun();
              void cancellation.catch(reject);
            }
            if (parsed.type === EventType.RUN_FINISHED)
              assert.equal(parsed.outcome?.type, "cancelled");
          } catch (error) {
            reject(error);
          }
        },
        error: reject,
        complete: resolve,
      });
  });
  await completion;
  assert.ok(cancellation);
  await cancellation;
  assert.equal(agent.abortController.signal.aborted, false);
  assert.equal(
    fake.submittedEvents.filter((event) => event.type === "user.interrupt")
      .length,
    1,
  );
});

test("application identity rejects forged and expired tokens and isolates browser sessions", (t) => {
  const previous = process.env.BYTEPLUS_DOJO_AUTH_SECRET;
  process.env.BYTEPLUS_DOJO_AUTH_SECRET = secret;
  t.after(() => {
    if (previous === undefined) delete process.env.BYTEPLUS_DOJO_AUTH_SECRET;
    else process.env.BYTEPLUS_DOJO_AUTH_SECRET = previous;
  });
  const first = bytePlusIdentity(
    new Request(
      "http://localhost/api/copilotkit/byteplus-managed-agents-typescript",
    ),
  );
  const second = bytePlusIdentity(
    new Request(
      "http://localhost/api/copilotkit/byteplus-managed-agents-typescript",
    ),
  );
  assert.notEqual(first.principal, second.principal);
  assert.match(first.setCookie!, /HttpOnly; SameSite=Strict/);
  assert.equal(verifyPrincipalToken(secret, first.token), first.principal);
  assert.equal(
    verifyPrincipalToken(secret, `${first.token}tampered`),
    undefined,
  );
  assert.equal(
    verifyPrincipalToken(secret, issuePrincipalToken(secret, "expired", 0)),
    undefined,
  );
});

test("Dojo runtime rejects another principal reading, continuing or stopping an owned thread", async (t) => {
  const { fake, url } = await setup(t);
  const appFor = (principal: string) =>
    createCopilotEndpointSingleRoute({
      runtime: createBytePlusDojoRuntime(url, {
        principal,
        token: issuePrincipalToken(secret, principal),
      }),
      basePath: "/copilotkit",
    });
  const owner = appFor("runtime-owner");
  const other = appFor("runtime-other");
  const invoke = (
    app: typeof owner,
    method: string,
    body: unknown,
    params = {},
  ) =>
    app.fetch(
      new Request("http://localhost/copilotkit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          method,
          params: { agentId: "agentic_chat", ...params },
          body,
        }),
      }),
    );
  const run = { ...input(), threadId: "runtime-owned-thread" };
  await events(await invoke(owner, "agent/run", run));
  const readParams = {
    path: `/threads/${run.threadId}/messages`,
    httpMethod: "GET",
  };
  const read = await invoke(owner, "resource/request", undefined, readParams);
  assert.equal(read.status, 200);
  assert.match(await read.text(), /Hello/);
  assert.deepEqual(
    await (
      await invoke(other, "resource/request", undefined, readParams)
    ).json(),
    { messages: [] },
  );
  assert.equal(
    (await invoke(other, "agent/run", { ...run, runId: "stolen-run" })).status,
    404,
  );
  const running = await invoke(owner, "agent/run", {
    ...run,
    runId: "runtime-running",
    messages: [
      {
        id: "running-user",
        role: "user",
        content: "Keep running until I stop",
      },
    ],
  });
  const reader = running.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (!text.includes("TEXT_MESSAGE_CONTENT")) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false);
    text += decoder.decode(chunk.value, { stream: true });
  }
  const stopParams = { threadId: run.threadId };
  const deniedStop = await invoke(
    other,
    "agent/stop",
    { runId: "runtime-running" },
    stopParams,
  );
  assert.equal((await deniedStop.json()).stopped, false);
  assert.equal(
    fake.submittedEvents.some((event) => event.type === "user.interrupt"),
    false,
  );
  const acceptedStop = await invoke(
    owner,
    "agent/stop",
    { runId: "runtime-running" },
    stopParams,
  );
  assert.equal((await acceptedStop.json()).stopped, true);
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    text += decoder.decode(chunk.value, { stream: true });
  }
  assert.match(text, /"type":"cancelled"/);
  assert.equal(fake.sessionsCreated, 1);
  assert.equal(
    fake.submittedEvents.filter((event) => event.type === "user.interrupt")
      .length,
    1,
  );
});
