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
  let mounted!: { handleRequest(req: http.IncomingMessage, res: http.ServerResponse, subPath: string): Promise<boolean> };
  const fake = registerBytePlusManagedAgentsFake({
    mount: (_path, handler) => { mounted = handler; },
  });
  const native = await listen(
    t,
    http.createServer((req, res) => {
      void mounted
        .handleRequest(
          req,
          res,
          new URL(req.url ?? "/", "http://fake.invalid").pathname.slice(BYTEPLUS_FAKE_PREFIX.length) || "/",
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
  const completion = new Promise<void>((resolve, reject) => {
    agent
      .run(
        input([
          { id: "u1", role: "user", content: "Keep running until I stop" },
        ]),
      )
      .subscribe({
        next: (event) => {
          const parsed = EventSchemas.parse(event);
          if (parsed.type === EventType.TEXT_MESSAGE_CONTENT) agent.abortRun();
          if (parsed.type === EventType.RUN_FINISHED)
            assert.equal(parsed.outcome?.type, "cancelled");
        },
        error: reject,
        complete: resolve,
      });
  });
  await completion;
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
