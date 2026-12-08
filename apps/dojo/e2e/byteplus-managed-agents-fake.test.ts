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
const { BytePlusDojoHttpAgent, bytePlusIdentity, createBytePlusDojoRuntime } =
  require("../src/lib/byteplus-managed-agents.ts") as typeof import("../src/lib/byteplus-managed-agents");
const { createCopilotEndpointSingleRoute } =
  require("@copilotkit/runtime/v2") as typeof import("@copilotkit/runtime/v2");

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
  return { fake, post, transport, url };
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
