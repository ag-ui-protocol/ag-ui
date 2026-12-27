import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { test } from "node:test";
import { of } from "rxjs";
import {
  EventType,
  type BaseEvent,
  type Message,
  type RunAgentInput,
} from "@ag-ui/core";
import { EventSchemas } from "@ag-ui/core/schemas";
import type {
  ManagedAgentsTransport,
  NativeEvent,
} from "../../../integrations/byteplus-managed-agents/typescript/src/types";
import {
  BytePlusManagedAgentsFake,
  BYTEPLUS_FAKE_AGENT_IDS,
  BYTEPLUS_FAKE_PREFIX,
} from "./byteplus-managed-agents-fake";

const require = createRequire(import.meta.url);
const {
  BytePlusDojoHttpAgent,
  BytePlusDojoHandlerCache,
  BytePlusDojoRunner,
  BytePlusIdentityError,
  BYTEPLUS_HANDLER_LIMIT,
  BYTEPLUS_CANCELLATION_LIMIT,
  BYTEPLUS_CANCELLATION_RETENTION_MS,
  BYTEPLUS_IDENTITY_COOKIE,
  BYTEPLUS_IDENTITY_LIMIT,
  bytePlusIdentity,
  bytePlusRequestThreadId,
} =
  require("../src/lib/byteplus-managed-agents.ts") as typeof import("../src/lib/byteplus-managed-agents");
const { observeBytePlusRun, requestBytePlusStop } =
  require("../src/lib/byteplus-stop.ts") as typeof import("../src/lib/byteplus-stop");
const {
  observeBytePlusApproval,
  requestBytePlusApproval,
  reconnectBytePlusApproval,
} =
  require("../src/lib/byteplus-approval.ts") as typeof import("../src/lib/byteplus-approval");
const coreRequire = createRequire(require.resolve("@copilotkit/react-core/v2"));
const { CopilotKitCore } = coreRequire(
  "@copilotkit/core",
) as typeof import("@copilotkit/react-core/v2");
const { HttpAgent: InstalledHttpAgent } = coreRequire(
  "@ag-ui/client",
) as typeof import("@ag-ui/client");
const { issuePrincipalToken } =
  require("../../../integrations/byteplus-managed-agents/typescript/examples/auth.ts") as typeof import("../../../integrations/byteplus-managed-agents/typescript/examples/auth");
const { createExampleAgent, APPROVAL_NATIVE_TOOLS, DISABLED_NATIVE_TOOLS } =
  require("../../../integrations/byteplus-managed-agents/typescript/examples/agents.ts") as typeof import("../../../integrations/byteplus-managed-agents/typescript/examples/agents");
const {
  CopilotRuntime,
  createCopilotEndpointSingleRoute,
  createCopilotEndpoint,
} =
  require("@copilotkit/runtime/v2") as typeof import("@copilotkit/runtime/v2");

const secret = "byteplus-dojo-test-only-application-signing-secret";
const basePath = "/api/copilotkit/byteplus-managed-agents-typescript";
const runInput = (threadId: string): RunAgentInput => ({
  threadId,
  runId: `${threadId}-run`,
  protocolVersion: "1.0",
  messages: [{ id: `${threadId}-user`, role: "user", content: "Hello" }],
  tools: [],
  context: [],
});

function runtimeFixture(
  ownerId: string,
  cancel: () => Promise<Response>,
  runner = new BytePlusDojoRunner(),
) {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let input!: RunAgentInput;
  let signal!: AbortSignal;
  let streams = 0;
  const emit = (event: BaseEvent) =>
    controller.enqueue(
      new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`),
    );
  const agent = new BytePlusDojoHttpAgent({
    url: "http://native.invalid/agentic_chat",
    fetch: async (url, init) => {
      if (String(url).endsWith("/cancel")) return cancel();
      streams++;
      input = JSON.parse(String(init?.body));
      signal = init!.signal!;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(stream) {
            controller = stream;
            emit({
              type: EventType.RUN_STARTED,
              threadId: input.threadId,
              runId: input.runId,
              protocolVersion: "1.0",
            });
            emit({
              type: EventType.TEXT_MESSAGE_START,
              messageId: "m1",
              role: "assistant",
            });
            emit({
              type: EventType.TEXT_MESSAGE_CONTENT,
              messageId: "m1",
              delta: "Still running",
            });
            emit({ type: EventType.TEXT_MESSAGE_END, messageId: "m1" });
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      );
    },
  });
  const runtime = new CopilotRuntime({
    agents: { agentic_chat: agent },
    runner,
    identifyUser: () => ({ id: ownerId, name: "Test visitor" }),
  });
  const app = createCopilotEndpointSingleRoute({ runtime, basePath });
  const invoke = (method: string, body?: unknown, params = {}) =>
    app.fetch(
      new Request(`http://dojo.invalid${basePath}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          method,
          body,
          params: { agentId: "agentic_chat", ...params },
        }),
      }),
    );
  return {
    agent,
    runner,
    runtime,
    app,
    invoke,
    get signal() {
      return signal;
    },
    get streams() {
      return streams;
    },
    close() {
      controller.close();
    },
    fail(error: Error) {
      controller.error(error);
    },
    terminalError() {
      emit({
        type: EventType.RUN_ERROR,
        message: "Native run failed",
        code: "NATIVE_FAILURE",
      });
      controller.close();
    },
    finish(outcome: "success" | "cancelled") {
      emit({
        type: EventType.RUN_FINISHED,
        threadId: input.threadId,
        runId: input.runId,
        outcome: { type: outcome },
      });
      controller.close();
    },
  };
}

async function running(
  fixture: ReturnType<typeof runtimeFixture>,
  threadId: string,
  runId = `${threadId}-run`,
) {
  const input = { ...runInput(threadId), runId };
  const response = await fixture.invoke("agent/run", input);
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (!text.includes("TEXT_MESSAGE_END")) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false);
    text += decoder.decode(chunk.value);
  }
  return {
    input,
    async drain() {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        text += decoder.decode(chunk.value);
      }
      return text;
    },
  };
}

for (const failure of ["http", "network", "lost-accepted-response"] as const) {
  test(`Stop ${failure} failure is observable and explicitly retryable on the original stream`, async () => {
    let attempts = 0;
    let nativeInterrupts = 0;
    let accepted = false;
    const fixture = runtimeFixture(`stop-owner-${failure}`, async () => {
      attempts++;
      if (attempts === 1 && failure === "http")
        return new Response("Unavailable", { status: 503 });
      if (attempts === 1 && failure === "network")
        throw new Error("Network unavailable");
      // The application cancellation endpoint's native abort latch is idempotent.
      if (!accepted) {
        accepted = true;
        nativeInterrupts++;
      }
      if (attempts === 1) throw new Error("Acceptance response lost");
      return new Response("{}", { status: 202 });
    });
    const run = await running(fixture, `stop-${failure}`);
    const stop = () =>
      fixture.invoke(
        "agent/stop",
        { runId: run.input.runId },
        { threadId: run.input.threadId },
      );
    const failed = await stop();
    assert.equal(failed.status, 500);
    assert.match(await failed.text(), /retry Stop/);
    assert.equal(
      await fixture.runner.isRunning({
        threadId: run.input.threadId,
        ownerId: `stop-owner-${failure}`,
      }),
      true,
    );
    assert.equal(fixture.signal.aborted, false);
    assert.equal(attempts, 1, "no automatic retry");
    const retried = await stop();
    assert.equal((await retried.json()).stopped, true);
    assert.equal(attempts, 2);
    assert.equal(nativeInterrupts, 1);
    assert.equal(fixture.streams, 1);
    assert.equal(
      await fixture.runner.isRunning({
        threadId: run.input.threadId,
        ownerId: `stop-owner-${failure}`,
      }),
      true,
      "202 is not native acknowledgement",
    );
    fixture.finish("cancelled");
    const trace = await run.drain();
    assert.equal((trace.match(/"type":"cancelled"/g) ?? []).length, 1);
  });
}

test("Stop coalesces concurrent requests, rejects foreign/stale scope, and never invents cancelled without acknowledgement", async () => {
  let attempts = 0;
  let accept!: (response: Response) => void;
  const fixture = runtimeFixture("stop-concurrent-owner", () => {
    attempts++;
    return new Promise((resolve) => {
      accept = resolve;
    });
  });
  const run = await running(fixture, "stop-concurrent");
  assert.equal(
    await fixture.runner.stop({
      threadId: run.input.threadId,
      runId: run.input.runId,
      ownerId: "other",
    }),
    false,
  );
  assert.equal(
    await fixture.runner.stop({
      threadId: run.input.threadId,
      runId: "stale",
      ownerId: "stop-concurrent-owner",
    }),
    false,
  );
  assert.equal(attempts, 0);
  const stop = () =>
    fixture.runner.stop({
      threadId: run.input.threadId,
      runId: run.input.runId,
      ownerId: "stop-concurrent-owner",
    });
  const first = stop();
  const second = stop();
  assert.equal(attempts, 1);
  accept(new Response("{}", { status: 202 }));
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.equal(await stop(), true);
  assert.equal(attempts, 1, "accepted submission is not resent");
  fixture.close();
  assert.doesNotMatch(await run.drain(), /"type":"cancelled"/);
});

test("browser Stop reports HTTP and rejected-scope failures without retrying or aborting the stream", async () => {
  for (const response of [
    new Response("Unavailable", { status: 500 }),
    Response.json({ stopped: false }),
    Response.json({}),
    Response.json({ stopped: true }),
  ]) {
    const succeeds =
      response.ok && (await response.clone().json()).stopped === true;
    const requests: { url: Parameters<typeof fetch>[0]; init?: RequestInit }[] =
      [];
    const submission = requestBytePlusStop(
      "agentic_chat",
      { threadId: "t", runId: "r" },
      async (url, init) => {
        requests.push({ url, init });
        return response;
      },
    );
    if (succeeds) await submission;
    else
      await assert.rejects(
        submission,
        /Stop (submission failed|was not accepted)/,
      );
    // Assertions must not be swallowed by the expected rejection above.
    assert.equal(requests.length, 1);
    const { url, init } = requests[0]!;
    assert.equal(url, basePath);
    assert.equal(init?.method, "POST");
    assert.equal(init?.credentials, "same-origin");
    assert.equal(
      new Headers(init?.headers).get("Content-Type"),
      "application/json",
    );
    assert.deepEqual(JSON.parse(String(init?.body)), {
      method: "agent/stop",
      params: { agentId: "agentic_chat", threadId: "t" },
      body: { runId: "r" },
    });
  }
});

test("installed runtime releases a definitive pre-start rejection so the same thread can retry", async () => {
  let stops = 0;
  const fixture = runtimeFixture("rejected-owner", async () => {
    stops++;
    return new Response("{}", { status: 202 });
  });
  const fetch = fixture.agent.fetch;
  let requests = 0;
  fixture.agent.fetch = async (url, init) => {
    if (++requests === 1) {
      return Response.json({
        code: "BYTEPLUS_REQUEST_REJECTED",
        error: "Example run limit reached",
      }, { status: 503 });
    }
    return fetch(url, init);
  };
  const input = runInput("rejected-thread");
  const response = await fixture.invoke("agent/run", input);
  assert.equal(response.status, 200);
  const trace = await response.text();
  assert.match(trace, /"type":"RUN_ERROR"/);
  assert.doesNotMatch(trace, /"type":"RUN_FINISHED"/);
  assert.equal(await fixture.runner.stop({
    threadId: input.threadId, runId: input.runId, ownerId: "rejected-owner",
  }), false);
  assert.equal(stops, 0);
  const next = await running(fixture, input.threadId, "accepted-after-rejection");
  fixture.finish("success");
  assert.match(await next.drain(), /"type":"success"/);
  assert.equal(requests, 2);
  assert.equal(fixture.streams, 1);
});

for (const failure of ["network", "untagged-503", "gateway-504"] as const) {
  test(`installed runtime retains Stop when a pre-start ${failure} leaves acceptance unknown`, async (t) => {
    let stops = 0;
    const fixture = runtimeFixture(`uncertain-owner-${failure}`, async () => {
      stops++;
      return new Response("{}", { status: 202 });
    });
    const fetch = fixture.agent.fetch;
    let requests = 0;
    fixture.agent.fetch = async (url, init) => {
      if (String(url).endsWith("/cancel")) return fetch(url, init);
      requests++;
      if (failure === "network") throw new Error("Run response lost");
      return new Response("Gateway unavailable", {
        status: failure === "untagged-503" ? 503 : 504,
      });
    };
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const input = runInput(`uncertain-${failure}`);
    const response = await fixture.invoke("agent/run", input);
    assert.match(await response.text(), /"type":"RUN_ERROR"/);
    const replacement = await fixture.invoke("agent/run", { ...input, runId: "replacement" });
    assert.match(await replacement.text(), /"type":"RUN_ERROR"/);
    assert.equal(requests, 1);
    assert.equal(await fixture.runner.stop({
      threadId: input.threadId, runId: input.runId, ownerId: `uncertain-owner-${failure}`,
    }), true);
    assert.equal(stops, 1);
    t.mock.timers.tick(BYTEPLUS_CANCELLATION_RETENTION_MS);
  });
}

for (const failure of ["network", "abort", "eof", "tagged-error-after-start"] as const) {
  test(`installed runtime retains an owner-scoped Stop target after upstream ${failure} loss`, async (t) => {
    let attempts = 0;
    const fixture = runtimeFixture(`upstream-owner-${failure}`, async () => {
      attempts++;
      if (attempts === 1) return new Response("Unavailable", { status: 503 });
      return new Response("{}", { status: 202 });
    });
    const run = await running(fixture, `upstream-loss-${failure}`);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    if (failure === "eof") fixture.close();
    else
      fixture.fail(
        failure === "abort" ? new DOMException("Upstream connection aborted", "AbortError") :
          failure === "tagged-error-after-start" ? Object.assign(new Error("Stream failed"), {
            status: 503, payload: { code: "BYTEPLUS_REQUEST_REJECTED" },
          }) : new Error("Upstream connection lost"),
      );
    const trace = await run.drain();
    assert.doesNotMatch(trace, /"type":"cancelled"/);
    assert.equal(
      await fixture.runner.isRunning({
        threadId: run.input.threadId,
        ownerId: `upstream-owner-${failure}`,
      }),
      false,
      "installed runner has finalized local delivery",
    );
    for (const scope of [
      {
        threadId: run.input.threadId,
        runId: run.input.runId,
        ownerId: "foreign",
      },
      {
        threadId: "foreign-thread",
        runId: run.input.runId,
        ownerId: `upstream-owner-${failure}`,
      },
      {
        threadId: run.input.threadId,
        runId: "stale",
        ownerId: `upstream-owner-${failure}`,
      },
    ]) {
      assert.equal(await fixture.runner.stop(scope), false);
    }
    assert.equal(attempts, 0);
    const stop = () =>
      fixture.invoke(
        "agent/stop",
        { runId: run.input.runId },
        { threadId: run.input.threadId },
      );
    assert.equal((await stop()).status, 500);
    const accepted = await stop();
    assert.equal(accepted.status, 200);
    assert.equal((await accepted.json()).stopped, true);
    assert.equal(attempts, 2);
    assert.equal((await (await stop()).json()).stopped, true);
    assert.equal(attempts, 2, "accepted Stop is not submitted twice");
    const replay = await fixture.invoke("agent/connect", run.input);
    assert.doesNotMatch(
      await replay.text(),
      /"type":"cancelled"/,
      "202 never creates a native cancelled outcome",
    );
    const replacement = await fixture.invoke("agent/run", {
      ...run.input,
      runId: `${run.input.runId}-replacement`,
    });
    assert.match(await replacement.text(), /"type":"RUN_ERROR"/);
    assert.equal(
      fixture.streams,
      1,
      "a new run cannot overwrite an unresolved Stop target",
    );
    t.mock.timers.tick(BYTEPLUS_CANCELLATION_RETENTION_MS - 1);
    assert.equal((await (await stop()).json()).stopped, true);
    t.mock.timers.tick(1);
    assert.equal((await (await stop()).json()).stopped, false);
    assert.equal(
      attempts,
      2,
      "expiry releases scope without submitting cancellation",
    );
  });
}

test("native terminals release cancellation targets and permit the next run", async () => {
  for (const terminal of ["success", "cancelled", "error"] as const) {
    let attempts = 0;
    const fixture = runtimeFixture(`terminal-owner-${terminal}`, async () => {
      attempts++;
      return new Response("{}", { status: 202 });
    });
    const run = await running(fixture, `terminal-${terminal}`);
    if (terminal === "error") fixture.terminalError();
    else fixture.finish(terminal);
    await run.drain();
    assert.equal(
      await fixture.runner.stop({
        threadId: run.input.threadId,
        runId: run.input.runId,
        ownerId: `terminal-owner-${terminal}`,
      }),
      false,
    );
    const next = await running(
      fixture,
      run.input.threadId,
      `${run.input.runId}-next`,
    );
    assert.equal(
      await fixture.runner.stop({
        threadId: run.input.threadId,
        runId: run.input.runId,
        ownerId: `terminal-owner-${terminal}`,
      }),
      false,
      "a completed run's Stop cannot cancel its successor",
    );
    fixture.finish("success");
    await next.drain();
    assert.equal(attempts, 0);
    assert.equal(fixture.streams, 2);
  }
});

test("unresolved targets are bounded without evicting another run's Stop scope", async (t) => {
  const runner = new BytePlusDojoRunner();
  let attempts = 0;
  const fixture = runtimeFixture(
    "bounded-target-owner",
    async () => {
      attempts++;
      return new Response("{}", { status: 202 });
    },
    runner,
  );
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (let index = 0; index < BYTEPLUS_CANCELLATION_LIMIT; index++) {
    const run = await running(fixture, `bounded-target-${index}`);
    fixture.close();
    await run.drain();
  }
  const overflow = await fixture.invoke(
    "agent/run",
    runInput("bounded-target-overflow"),
  );
  assert.match(await overflow.text(), /"type":"RUN_ERROR"/);
  assert.equal(fixture.streams, BYTEPLUS_CANCELLATION_LIMIT);
  assert.equal(
    await runner.stop({
      ownerId: "bounded-target-owner",
      threadId: "bounded-target-0",
      runId: "bounded-target-0-run",
    }),
    true,
  );
  assert.equal(attempts, 1);
  t.mock.timers.tick(BYTEPLUS_CANCELLATION_RETENTION_MS);
  const next = await running(fixture, "bounded-target-after-expiry");
  fixture.finish("success");
  await next.drain();
});

test("discovery cache uses bounded LRU eviction and recreates handlers without losing ownership or Stop", async (t) => {
  let attempts = 0;
  const fixture = runtimeFixture("cache-run-owner", async () => {
    attempts++;
    return new Response("{}", { status: 202 });
  });
  const cache = new BytePlusDojoHandlerCache<
    ReturnType<typeof createCopilotEndpointSingleRoute>
  >();
  const expires = Date.now() + 60_000;
  let creations = 0;
  const getHandler = (principal: string) => {
    const cached = cache.get(principal);
    if (cached) return cached;
    creations++;
    const handler = createCopilotEndpointSingleRoute({
      basePath,
      runtime: new CopilotRuntime({
        agents: { agentic_chat: fixture.agent },
        runner: fixture.runner,
        identifyUser: () => ({ id: principal, name: "Test visitor" }),
      }),
    });
    cache.set({ principal, expires }, handler);
    return handler;
  };
  const call = (
    principal: string,
    method: string,
    body?: unknown,
    params = {},
  ) =>
    getHandler(principal).fetch(
      new Request(`http://dojo.invalid${basePath}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          method,
          body,
          params: { agentId: "agentic_chat", ...params },
        }),
      }),
    );
  const original = getHandler("cache-run-owner");
  const run = await running(fixture, "cache-owned-thread");
  for (let index = 0; index < BYTEPLUS_HANDLER_LIMIT; index++) {
    const discovery = await call(`discovery-${index}`, "info");
    assert.equal(discovery.status, 200);
  }
  assert.equal(creations, BYTEPLUS_HANDLER_LIMIT + 1);
  assert.equal(cache.get("cache-run-owner"), undefined);
  assert.equal(cache.get("discovery-0"), getHandler("discovery-0"));
  assert.notEqual(getHandler("cache-run-owner"), original);
  assert.equal(
    cache.get("discovery-1"),
    undefined,
    "least recently used handler was evicted",
  );
  assert.ok(cache.get("discovery-0"), "recently accessed handler survived");
  const foreign = await call("cache-foreign-owner", "agent/connect", run.input);
  assert.equal(foreign.status, 200);
  assert.equal(
    await foreign.text(),
    "",
    "foreign connect cannot replay owner events",
  );
  assert.equal(
    (await call("cache-foreign-owner", "agent/run", run.input)).status,
    404,
  );
  assert.equal(
    (
      await (
        await call(
          "cache-foreign-owner",
          "agent/stop",
          { runId: run.input.runId },
          { threadId: run.input.threadId },
        )
      ).json()
    ).stopped,
    false,
  );
  assert.equal(
    (
      await (
        await call(
          "cache-run-owner",
          "agent/stop",
          { runId: run.input.runId },
          { threadId: run.input.threadId },
        )
      ).json()
    ).stopped,
    true,
  );
  assert.equal(attempts, 1);
  fixture.finish("cancelled");
  await run.drain();
  const replay = await call("cache-run-owner", "agent/connect", run.input);
  assert.equal(replay.status, 200);
  assert.match(await replay.text(), /Still running/);
  t.mock.timers.enable({ apis: ["Date"], now: expires });
  assert.equal(
    cache.get("cache-run-owner"),
    undefined,
    "signed identity expiry also evicts handlers",
  );
  assert.equal(
    fixture.runner.isThreadAccessible(run.input.threadId, {
      ownerId: "cache-foreign-owner",
    }),
    false,
  );
});

test("Stop scope survives chat remounts and clears only when the run finishes", async () => {
  const fixture = runtimeFixture(
    "stop-remount-owner",
    async () => new Response("{}", { status: 202 }),
  );
  const observed = observeBytePlusRun(fixture.agent);
  let started!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  const subscription = fixture.agent.subscribe({
    onRunStartedEvent: () => started(),
  });
  const input = runInput("stop-remount");
  fixture.agent.threadId = input.threadId;
  const completion = fixture.agent.runAgent(input);
  await ready;
  subscription.unsubscribe();
  assert.deepEqual(observed.current, {
    threadId: input.threadId,
    runId: input.runId,
  });
  const remounted = observeBytePlusRun(fixture.agent);
  assert.equal(remounted, observed);
  assert.equal(fixture.signal.aborted, false);
  fixture.finish("success");
  await completion;
  assert.equal(remounted.current, undefined);
});

test("a detached browser retains explicit Stop scope while the server drains until native acknowledgement", async () => {
  let cancellations = 0;
  const fixture = runtimeFixture("stop-detached-owner", async () => {
    cancellations++;
    return new Response("{}", { status: 202 });
  });
  class RuntimeClient extends InstalledHttpAgent {
    protected connect(input: RunAgentInput) {
      return new InstalledHttpAgent({
        url: "http://runtime.invalid/connect",
        fetch: async () => fixture.invoke("agent/connect", input),
      }).run(input);
    }
  }
  const input = runInput("stop-detached");
  const client = new RuntimeClient({
    url: "http://runtime.invalid/run",
    agentId: "agentic_chat",
    threadId: input.threadId,
    initialMessages: input.messages,
    fetch: async (_url, init) =>
      fixture.invoke("agent/run", JSON.parse(String(init?.body))),
  });
  const observed = observeBytePlusRun(client);
  let started!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  const subscription = client.subscribe({ onRunStartedEvent: () => started() });
  const completion = client.runAgent({ runId: input.runId });
  await ready;
  await client.detachActiveRun();
  await completion;
  subscription.unsubscribe();
  const remounted = observeBytePlusRun(client);
  assert.equal(remounted, observed);
  assert.deepEqual(remounted.getSnapshot(), {
    current: { threadId: input.threadId, runId: input.runId },
    disconnected: true,
  });
  assert.equal(cancellations, 0, "detach/remount never cancels remote work");
  assert.equal(fixture.signal.aborted, false);
  assert.equal(
    await fixture.runner.isRunning({
      threadId: input.threadId,
      ownerId: "stop-detached-owner",
    }),
    true,
  );
  await requestBytePlusStop(
    "agentic_chat",
    remounted.current!,
    async (_url, init) => {
      const envelope = JSON.parse(String(init?.body));
      return fixture.invoke(envelope.method, envelope.body, envelope.params);
    },
  );
  assert.equal(cancellations, 1);
  assert.ok(remounted.current, "202 acceptance does not clear retained scope");
  fixture.finish("cancelled");
  await client.connectAgent({ runId: input.runId });
  assert.equal(
    remounted.current,
    undefined,
    "native replay completes the recorded run",
  );
});

test("a stream ending without RUN_FINISHED retains disconnected Stop scope", async () => {
  const fixture = runtimeFixture(
    "stop-truncated-owner",
    async () => new Response("{}", { status: 202 }),
  );
  const observed = observeBytePlusRun(fixture.agent);
  const input = runInput("stop-truncated");
  fixture.agent.threadId = input.threadId;
  let started!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  fixture.agent.subscribe({ onRunStartedEvent: () => started() });
  const completion = fixture.agent.runAgent(input);
  await ready;
  fixture.close();
  await completion;
  assert.deepEqual(observeBytePlusRun(fixture.agent).current, {
    threadId: input.threadId,
    runId: input.runId,
  });
  assert.equal(observed.getSnapshot().disconnected, true);
});

test("Stop retains native replay scope when the local connect ID differs and completion is missing", async () => {
  class ReplayAgent extends InstalledHttpAgent {
    protected connect(input: RunAgentInput) {
      assert.equal(input.runId, "local-connect-id");
      return of({
        type: EventType.RUN_STARTED,
        threadId: input.threadId,
        runId: "native-run-id",
      });
    }
  }
  const agent = new ReplayAgent({
    url: "http://runtime.invalid",
    threadId: "stop-replay",
  });
  const observed = observeBytePlusRun(agent);
  await agent.connectAgent({ runId: "local-connect-id" });
  assert.deepEqual(observeBytePlusRun(agent).getSnapshot(), {
    current: { threadId: "stop-replay", runId: "native-run-id" },
    disconnected: true,
  });
  assert.equal(observeBytePlusRun(agent), observed);
});

for (const failure of [
  "http",
  "network",
  "run-error",
  "before-run",
  "detached",
] as const) {
  test(`approval ${failure} failure is visible even when installed CopilotKit fulfills; remount/replay never retries it`, async () => {
    let submissions = 0;
    let replays = 0;
    const interrupt = {
      id: "approval-1",
      reason: "permission",
      metadata: { byteplus: { input: "stale" } },
    };
    class ApprovalAgent extends InstalledHttpAgent {
      protected connect(input: RunAgentInput) {
        replays++;
        return of(
          {
            type: EventType.RUN_STARTED,
            threadId: input.threadId,
            runId: input.runId,
          },
          {
            type: EventType.RUN_FINISHED,
            threadId: input.threadId,
            runId: input.runId,
            outcome: { type: "interrupt", interrupts: [interrupt] },
          },
        );
      }
    }
    const agent = new ApprovalAgent({
      url: "http://approval.invalid",
      agentId: "human_in_the_loop",
      threadId: `approval-${failure}`,
      fetch: async (_url, init) => {
        submissions++;
        const input = JSON.parse(String(init?.body));
        assert.deepEqual(input.resume, [
          {
            interruptId: interrupt.id,
            status: "resolved",
            payload: { allow: false },
          },
        ]);
        if (failure === "http")
          return new Response("Unavailable", { status: 503 });
        if (failure === "network") throw new Error("Response lost");
        return new Response(
          `data: ${JSON.stringify({
            ...(failure === "detached"
              ? {
                  type: EventType.RUN_STARTED,
                  threadId: input.threadId,
                  runId: input.runId,
                }
              : {
                  type: EventType.RUN_ERROR,
                  message: "Native acceptance unknown",
                  code: "APPROVAL_DELIVERY_AMBIGUOUS",
                }),
          })}\n\n`,
          { headers: { "Content-Type": "text/event-stream" } },
        );
      },
    });
    const core = new CopilotKitCore({
      agents__unsafe_dev_only: { human_in_the_loop: agent },
    });
    agent.pendingInterrupts = [interrupt];
    const observer = observeBytePlusApproval(agent);
    const notifications: string[] = [];
    const unsubscribe = observer.subscribe(() => {
      notifications.push(observer.decision(interrupt.id)!);
    });
    let fulfilled = false;
    await assert.rejects(
      requestBytePlusApproval(agent, core, interrupt.id, async () => {
        // A missing resume fails initialization before any native request.
        await core.runAgent({
          agent,
          ...(failure === "before-run"
            ? {}
            : {
                resume: [
                  {
                    interruptId: interrupt.id,
                    status: "resolved",
                    payload: { allow: false },
                  },
                ],
              }),
        });
        fulfilled = true;
      }),
    );
    assert.equal(
      fulfilled,
      true,
      "installed runAgent catches/reports and fulfills",
    );
    assert.equal(observer.decision(interrupt.id), "failed");
    assert.ok(
      notifications.includes("failed"),
      "visible error survives the disappearing interrupt UI",
    );
    unsubscribe();
    const remounted = observeBytePlusApproval(agent);
    assert.equal(remounted, observer);
    let retried = false;
    await assert.rejects(
      requestBytePlusApproval(agent, core, interrupt.id, async () => {
        retried = true;
      }),
    );
    assert.equal(retried, false);
    await reconnectBytePlusApproval(agent, core);
    assert.equal(replays, 1);
    assert.equal(remounted.getSnapshot().recovery, "replayed");
    assert.equal(
      remounted.decision(interrupt.id),
      "failed",
      "retained metadata is not native confirmation",
    );
    assert.equal(
      agent.pendingInterrupts[0]?.id,
      interrupt.id,
      "the stale interrupt may remount",
    );
    await assert.rejects(
      requestBytePlusApproval(agent, core, interrupt.id, async () => {
        retried = true;
      }),
    );
    assert.equal(retried, false);
    assert.equal(
      submissions,
      failure === "before-run" ? 0 : 1,
      "no automatic decision retry",
    );
  });
}

for (const allow of [true, false]) {
  test(`an explicit ${allow ? "allow" : "deny"} remains single-attempt after fulfillment and a new interrupt remains actionable`, async () => {
    let submissions = 0;
    const agent = new InstalledHttpAgent({
      agentId: "human_in_the_loop",
      threadId: `approval-success-${allow}`,
      url: "http://approval.invalid",
      fetch: async (_url, init) => {
        submissions++;
        const input = JSON.parse(String(init?.body));
        assert.deepEqual(input.resume[0].payload, { allow });
        const events = [
          {
            type: EventType.RUN_STARTED,
            threadId: input.threadId,
            runId: input.runId,
          },
          {
            type: EventType.RUN_FINISHED,
            threadId: input.threadId,
            runId: input.runId,
            outcome: { type: "success" },
          },
        ];
        return new Response(
          events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
          {
            headers: { "Content-Type": "text/event-stream" },
          },
        );
      },
    });
    const core = new CopilotKitCore({
      agents__unsafe_dev_only: { human_in_the_loop: agent },
    });
    const submit = (id: string) =>
      requestBytePlusApproval(agent, core, id, () =>
        core.runAgent({
          agent,
          resume: [{ interruptId: id, status: "resolved", payload: { allow } }],
        }),
      );
    await submit("first");
    assert.equal(
      observeBytePlusApproval(agent).decision("first"),
      "submitted",
      "fulfillment is not a local confirmed decision",
    );
    await assert.rejects(submit("first"));
    assert.equal(submissions, 1);
    await submit("next-native-interrupt");
    assert.equal(submissions, 2);
  });
}

test("approval reconnect detects a fulfilled installed lifecycle error without resending a decision", async () => {
  let submissions = 0;
  class FailedConnectAgent extends InstalledHttpAgent {
    protected connect() {
      return of({ type: EventType.RUN_ERROR, message: "Replay unavailable" });
    }
  }
  const agent = new FailedConnectAgent({
    url: "http://approval.invalid",
    agentId: "human_in_the_loop",
    fetch: async () => {
      submissions++;
      throw new Error("Unexpected decision run");
    },
  });
  const core = new CopilotKitCore({
    agents__unsafe_dev_only: { human_in_the_loop: agent },
  });
  await reconnectBytePlusApproval(agent, core);
  assert.equal(observeBytePlusApproval(agent).getSnapshot().recovery, "failed");
  assert.equal(submissions, 0);
});

for (const [nativeRunId, complete] of [
  ["local-connect-id", false],
  ["native-replayed-id", false],
  ["native-replayed-id", true],
] as const) {
  test(`approval replay with ${nativeRunId} ${complete ? "completes" : "fails on EOF"} without resending a decision`, async () => {
    let submissions = 0;
    class ReplayAgent extends InstalledHttpAgent {
      protected connect(input: RunAgentInput) {
        const scope = {
          threadId: input.threadId,
          runId: nativeRunId === "local-connect-id" ? input.runId : nativeRunId,
        };
        return of(
          { type: EventType.RUN_STARTED, ...scope },
          ...(complete
            ? [{ type: EventType.RUN_FINISHED, ...scope, outcome: { type: "success" as const } }]
            : []),
        );
      }
    }
    const agent = new ReplayAgent({
      url: "http://approval.invalid",
      agentId: "human_in_the_loop",
      fetch: async () => {
        submissions++;
        throw new Error("Unexpected decision run");
      },
    });
    const core = new CopilotKitCore({
      agents__unsafe_dev_only: { human_in_the_loop: agent },
    });
    await reconnectBytePlusApproval(agent, core);
    assert.equal(observeBytePlusApproval(agent).getSnapshot().recovery, complete ? "replayed" : "failed");
    assert.equal(submissions, 0);
  });
}

test("concurrent cookie-less bootstraps retain both owners across discovery and single/multi-route thread requests", async (t) => {
  const previous = process.env.BYTEPLUS_DOJO_AUTH_SECRET;
  process.env.BYTEPLUS_DOJO_AUTH_SECRET = secret;
  t.after(() => {
    if (previous === undefined) delete process.env.BYTEPLUS_DOJO_AUTH_SECRET;
    else process.env.BYTEPLUS_DOJO_AUTH_SECRET = previous;
  });
  const request = (path = "", cookie = "", body?: unknown) =>
    new Request(`https://dojo.invalid${basePath}${path}`, {
      headers: { cookie, "Content-Type": "application/json" },
      ...(body === undefined
        ? {}
        : { method: "POST", body: JSON.stringify(body) }),
    });
  const first = bytePlusIdentity(request());
  const second = bytePlusIdentity(request());
  const firstCookie = first.setCookie!.split(";")[0]!;
  const secondCookie = second.setCookie!.split(";")[0]!;
  assert.notEqual(firstCookie.split("=")[0], secondCookie.split("=")[0]);
  assert.match(
    first.setCookie!,
    /HttpOnly; SameSite=Strict; Secure; Max-Age=3600/,
  );
  const jars = [
    `${firstCookie}; ${secondCookie}`,
    `${secondCookie}; ${firstCookie}`,
  ];
  assert.equal(
    bytePlusIdentity(request("", jars[0])).principal,
    bytePlusIdentity(request("", jars[1])).principal,
  );

  for (const [index, identity] of [first, second].entries()) {
    const fixture = runtimeFixture(
      identity.principal,
      async () => new Response("{}", { status: 202 }),
    );
    const run = await running(fixture, `cookie-owned-${index}`);
    fixture.finish("success");
    await run.drain();
    for (const cookie of jars) {
      const calls = [
        request(`/threads/${run.input.threadId}/messages`, cookie),
        request(`/agent/agentic_chat/stop/${run.input.threadId}`, cookie, {
          runId: run.input.runId,
        }),
        request("/agent/agentic_chat/connect", cookie, {
          threadId: run.input.threadId,
        }),
        request("", cookie, { method: "agent/run", body: run.input }),
        request("", cookie, {
          method: "agent/run",
          body: JSON.stringify(run.input),
        }),
        request("", cookie, {
          method: "agent/connect",
          params: { agentId: "agentic_chat" },
          body: JSON.stringify(run.input),
        }),
        request("", cookie, {
          method: "agent/stop",
          params: { threadId: run.input.threadId },
        }),
        request("", cookie, {
          method: "resource/request",
          params: {
            path: `/threads/${run.input.threadId}/messages`,
            httpMethod: "GET",
          },
        }),
        request("", cookie, {
          method: "resource/request",
          params: {
            path: `/agent/agentic_chat/stop/${run.input.threadId}`,
          },
        }),
      ];
      for (const call of calls) {
        const selected = bytePlusIdentity(
          call,
          await bytePlusRequestThreadId(call),
        );
        assert.equal(selected.principal, identity.principal);
        assert.equal(selected.setCookie, undefined);
        assert.equal(selected.expires, identity.expires);
        const runtime = new CopilotRuntime({
          agents: { agentic_chat: fixture.agent },
          runner: fixture.runner,
          identifyUser: () => ({ id: selected.principal, name: "Verified" }),
        });
        const multi = createCopilotEndpoint({ runtime, basePath });
        const read = await multi.fetch(
          request(`/threads/${run.input.threadId}/messages`, cookie),
        );
        assert.equal(read.status, 200);
        assert.match(await read.text(), /Still running/);
        if (call.method === "POST") {
          const envelope = await call.clone().json();
          if (
            envelope.method === "agent/connect" ||
            envelope.params?.path === `/threads/${run.input.threadId}/messages`
          ) {
            const single = createCopilotEndpointSingleRoute({
              runtime,
              basePath,
            });
            const replay = await single.fetch(call);
            assert.equal(replay.status, 200);
            assert.match(await replay.text(), /Still running/);
          }
        }
      }
    }
    const strangerCall = request("", index === 0 ? secondCookie : firstCookie, {
      method: "agent/run",
      params: { agentId: "agentic_chat" },
      body: JSON.stringify(run.input),
    });
    const stranger = bytePlusIdentity(
      strangerCall,
      await bytePlusRequestThreadId(strangerCall),
    );
    assert.notEqual(stranger.principal, identity.principal);
    assert.equal(
      fixture.runner.isThreadAccessible(run.input.threadId, {
        ownerId: stranger.principal,
      }),
      false,
    );
    const foreignRuntime = new CopilotRuntime({
      agents: { agentic_chat: fixture.agent },
      runner: fixture.runner,
      identifyUser: () => ({ id: stranger.principal, name: "Stranger" }),
    });
    const foreign = createCopilotEndpointSingleRoute({
      runtime: foreignRuntime,
      basePath,
    });
    assert.equal(
      (await foreign.fetch(strangerCall)).status,
      404,
      "serialized body never bypasses thread ownership",
    );
  }

  for (const cookie of jars) {
    const defaultPrincipal = bytePlusIdentity(request("", cookie)).principal;
    for (const operation of ["clear", "subscribe"]) {
      for (const call of [
        request(`/threads/${operation}`, cookie),
        request("", cookie, {
          method: "resource/request",
          params: { path: `/threads/${operation}` },
        }),
      ]) {
        const hint = await bytePlusRequestThreadId(call);
        assert.equal(hint, undefined);
        assert.equal(bytePlusIdentity(call, hint).principal, defaultPrincipal);
      }
    }
  }

  const forged = `${firstCookie}tampered`;
  assert.notEqual(
    bytePlusIdentity(request("", forged), "cookie-owned-0").principal,
    first.principal,
  );
  const expired = `${BYTEPLUS_IDENTITY_COOKIE}=${issuePrincipalToken(secret, first.principal, 0)}`;
  const expiredIdentity = bytePlusIdentity(
    request("", expired),
    "cookie-owned-0",
  );
  assert.notEqual(expiredIdentity.principal, first.principal);
  assert.equal(expiredIdentity.clearCookies.length, 1);
  assert.match(expiredIdentity.clearCookies[0]!, /Max-Age=0/);
  assert.throws(
    () =>
      bytePlusIdentity(
        request(
          "",
          Array(BYTEPLUS_IDENTITY_LIMIT + 1)
            .fill(firstCookie)
            .join("; "),
        ),
      ),
    BytePlusIdentityError,
  );
  assert.throws(
    () => bytePlusIdentity(request("", "x".repeat(16 * 1024 + 1))),
    BytePlusIdentityError,
  );
  await assert.rejects(
    bytePlusRequestThreadId(
      request("", "", { padding: "x".repeat(1024 * 1024) }),
    ),
    BytePlusIdentityError,
  );
});

test("serialized envelope hints fail closed for malformed, nested, primitive and oversized JSON", async () => {
  const envelope = (body: unknown) => ({ method: "agent/connect", body });
  for (const body of [
    "{",
    "null",
    "[]",
    "42",
    JSON.stringify(JSON.stringify({ threadId: "t" })),
    null,
    [],
    42,
  ]) {
    const request = new Request(`http://dojo.invalid${basePath}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(envelope(body)),
    });
    await assert.rejects(
      bytePlusRequestThreadId(request),
      (error: unknown) =>
        error instanceof BytePlusIdentityError && error.status === 400,
    );
    assert.deepEqual(
      await request.json(),
      envelope(body),
      "hint extraction never consumes runtime input",
    );
  }
  for (const raw of [
    "{",
    "null",
    "[]",
    JSON.stringify(JSON.stringify(envelope({ threadId: "t" }))),
  ]) {
    await assert.rejects(
      bytePlusRequestThreadId(
        new Request(`http://dojo.invalid${basePath}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: raw,
        }),
      ),
      (error: unknown) =>
        error instanceof BytePlusIdentityError && error.status === 400,
    );
  }
  await assert.rejects(
    bytePlusRequestThreadId(
      new Request(`http://dojo.invalid${basePath}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          envelope(
            JSON.stringify({ threadId: "t", padding: "x".repeat(1024 * 1024) }),
          ),
        ),
      }),
    ),
    (error: unknown) =>
      error instanceof BytePlusIdentityError && error.status === 413,
  );
});

test("direct Stop bounds every POST body while keeping the path authoritative and allowing empty bodies", async () => {
  const threadId = "direct-stop-body";
  const url = `http://dojo.invalid${basePath}/agent/agentic_chat/stop/${threadId}`;
  for (const body of [
    undefined,
    "",
    "  ",
    "{}",
    JSON.stringify({ runId: "r" }),
    JSON.stringify({ threadId: "body-must-not-select-owner" }),
  ]) {
    const request = new Request(url, { method: "POST", body });
    assert.equal(await bytePlusRequestThreadId(request), threadId);
    assert.equal(
      await request.text(),
      body ?? "",
      "runtime body is left intact",
    );
  }
  const withinLimit = " ".repeat(1024 * 1024);
  assert.equal(
    await bytePlusRequestThreadId(
      new Request(url, {
        method: "POST",
        body: withinLimit,
      }),
    ),
    threadId,
  );
  for (const body of [
    " ".repeat(1024 * 1024 + 1),
    JSON.stringify({ runId: "x".repeat(1024 * 1024) }),
  ]) {
    await assert.rejects(
      bytePlusRequestThreadId(
        new Request(url, {
          method: "POST",
          body,
        }),
      ),
      (error: unknown) =>
        error instanceof BytePlusIdentityError && error.status === 413,
    );
  }
  // Streamed/chunked requests have no trustworthy Content-Length.
  const streamed = new Request(url, {
    method: "POST",
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(1024 * 1024));
        controller.enqueue(new Uint8Array(1));
        controller.close();
      },
    }),
    duplex: "half",
  } as RequestInit);
  await assert.rejects(
    bytePlusRequestThreadId(streamed),
    (error: unknown) =>
      error instanceof BytePlusIdentityError && error.status === 413,
  );
  const fixture = runtimeFixture(
    "direct-stop-owner",
    async () => new Response("{}", { status: 202 }),
  );
  const run = await running(fixture, threadId);
  const app = createCopilotEndpoint({ runtime: fixture.runtime, basePath });
  const response = await app.fetch(new Request(url, { method: "POST" }));
  assert.equal(response.status, 200);
  assert.equal(
    (await response.json()).stopped,
    true,
    "installed direct Stop accepts an empty body",
  );
  fixture.finish("cancelled");
  await run.drain();
});

async function nativeRequest(
  fake: BytePlusManagedAgentsFake,
  method: string,
  suffix: string,
  body?: unknown,
) {
  const url = `${BYTEPLUS_FAKE_PREFIX}${suffix}`;
  const req = Object.assign(
    Readable.from(
      body === undefined ? [] : [Buffer.from(JSON.stringify(body))],
    ),
    { method, url },
  ) as IncomingMessage;
  let status = 0;
  let text = "";
  const res = Object.assign(new EventEmitter(), {
    writeHead(code: number) {
      status = code;
    },
    write(chunk: string) {
      text += chunk;
    },
    end(chunk = "") {
      text += chunk;
    },
  }) as unknown as ServerResponse;
  await fake.handleRequest(req, res, url.split("?")[0]!);
  return { status, body: JSON.parse(text) };
}

async function nativeHistory(
  fake: BytePlusManagedAgentsFake,
  sessionId: string,
) {
  const events: Record<string, unknown>[] = [];
  let page = "";
  do {
    const response = await nativeRequest(
      fake,
      "GET",
      `/${sessionId}/events${page ? `?page=${page}` : ""}`,
    );
    events.push(...response.body.data);
    page = response.body.next_page ?? "";
  } while (page);
  return events;
}

for (const feature of ["agentic_chat", "human_in_the_loop"] as const) {
  test(`native fake rejects fresh prompts until ${feature === "agentic_chat" ? "tool results" : "approval decisions"} finish continuation`, async () => {
    const fake = new BytePlusManagedAgentsFake();
    const created = await nativeRequest(fake, "POST", "", {
      agent: {
        type: "agent_with_overrides",
        id: BYTEPLUS_FAKE_AGENT_IDS[feature],
        tools:
          feature === "human_in_the_loop"
            ? APPROVAL_NATIVE_TOOLS
            : [
                ...DISABLED_NATIVE_TOOLS,
                {
                  type: "custom",
                  name: "change_background",
                  description: "Change background",
                  input_schema: {
                    type: "object",
                    properties: { background: { type: "string" } },
                    required: ["background"],
                  },
                },
              ],
      },
      environment_id: "env_fake",
    });
    assert.equal(created.status, 200);
    const id = created.body.id as string;
    const post = (events: unknown[]) =>
      nativeRequest(fake, "POST", `/${id}/events`, { events });
    const prompt = {
      id: "prompt-1",
      type: "user.message",
      content: [{ type: "text", text: "Change background" }],
    };
    assert.equal((await post([prompt])).status, 200);
    const history = await nativeHistory(fake, id);
    const call = history.find((event) =>
      ["agent.custom_tool_use", "agent.tool_use"].includes(String(event.type)),
    )!;
    const nextPrompt = { ...prompt, id: "prompt-2" };
    assert.equal((await post([nextPrompt])).status, 409);
    assert.equal(
      fake.submittedEvents.filter((event) => event.type === "user.message")
        .length,
      1,
    );
    assert.deepEqual(
      await nativeHistory(fake, id),
      history,
      "rejected prompts do not mutate history",
    );
    assert.equal(
      (await post([prompt])).status,
      200,
      "already-accepted prompt receipt remains idempotent",
    );
    const result =
      feature === "agentic_chat"
        ? {
            id: "result-1",
            type: "user.custom_tool_result",
            custom_tool_use_id: call.id,
            content: [{ type: "text", text: "Done" }],
          }
        : {
            id: "result-1",
            type: "user.tool_confirmation",
            tool_use_id: call.id,
            result: "deny",
          };
    assert.equal(
      (await post([result, nextPrompt])).status,
      400,
      "results and prompts require separate native turns",
    );
    assert.equal((await post([result])).status, 200);
    const continued = await nativeHistory(fake, id);
    assert.equal(continued.at(-1)?.type, "session.status_idle");
    assert.deepEqual(continued.at(-1)?.stop_reason, { type: "end_turn" });
    assert.equal((await post([nextPrompt])).status, 200);
    assert.equal(
      fake.submittedEvents.filter((event) => event.type === result.type).length,
      1,
    );
  });
}

test("the real adapter drains fake tool continuation before posting a combined next prompt", async () => {
  const fake = new BytePlusManagedAgentsFake();
  const transport: ManagedAgentsTransport = {
    createSession: async (body) =>
      (await nativeRequest(fake, "POST", "", body)).body,
    getSession: async (id) => (await nativeRequest(fake, "GET", `/${id}`)).body,
    sendEvents: async (id, events) => {
      const response = await nativeRequest(fake, "POST", `/${id}/events`, {
        events,
      });
      assert.equal(response.status, 200, JSON.stringify(response.body));
      return response.body.data;
    },
    listEvents: async (id, options) =>
      (
        await nativeRequest(
          fake,
          "GET",
          `/${id}/events${options.page ? `?page=${options.page}` : ""}`,
        )
      ).body,
    openEvents: async (id) => {
      const queue = new Readable({ objectMode: true, read() {} });
      const req = Object.assign(Readable.from([]), {
        method: "GET",
      }) as IncomingMessage;
      const res = Object.assign(new EventEmitter(), {
        writeHead() {},
        write(frame: string) {
          if (frame.startsWith("data:")) queue.push(JSON.parse(frame.slice(5)));
        },
      }) as unknown as ServerResponse;
      await fake.handleRequest(
        req,
        res,
        `${BYTEPLUS_FAKE_PREFIX}/${id}/events/stream`,
      );
      return {
        ready: Promise.resolve(),
        events: queue as AsyncIterable<NativeEvent>,
        close: async () => {
          res.emit("close");
          queue.destroy();
        },
      };
    },
  };
  const agent = createExampleAgent(
    {
      managedAgentId: BYTEPLUS_FAKE_AGENT_IDS.agentic_chat!,
      environmentId: "env_fake",
      transport,
      turnTimeoutMs: 1000,
    },
    "agentic_chat",
    "fake-combined-continuation",
  );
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
  const collect = (input: RunAgentInput) =>
    new Promise<ReturnType<typeof EventSchemas.parse>[]>((resolve, reject) => {
      const collected: ReturnType<typeof EventSchemas.parse>[] = [];
      agent.run(input).subscribe({
        next: (event) => collected.push(EventSchemas.parse(event)),
        error: reject,
        complete: () => resolve(collected),
      });
    });
  const first = await collect({
    ...runInput("fake-combined"),
    messages: [
      { id: "u1", role: "user", content: "My name is Alex. Change background" },
    ],
    tools,
  });
  const call = first.find((event) => event.type === EventType.TOOL_CALL_START)!;
  assert.ok(call, JSON.stringify(first));
  assert.equal(call.type, EventType.TOOL_CALL_START);
  if (call.type !== EventType.TOOL_CALL_START)
    throw new Error("Expected tool call");
  const snapshot = first.findLast(
    (event) => event.type === EventType.MESSAGES_SNAPSHOT,
  );
  assert.equal(snapshot?.type, EventType.MESSAGES_SNAPSHOT);
  if (snapshot?.type !== EventType.MESSAGES_SNAPSHOT)
    throw new Error("Expected history");
  const messages: Message[] = [
    ...snapshot.messages,
    {
      id: "tool-result",
      role: "tool",
      toolCallId: call.toolCallId,
      content: '{"rendered":true}',
    },
    { id: "u2", role: "user", content: "What is my name?" },
  ];
  const second = await collect({
    ...runInput("fake-combined"),
    runId: "fake-combined-next",
    messages,
    tools,
  });
  assert.equal(
    second.some((event) => event.type === EventType.RUN_ERROR),
    false,
  );
  assert.match(JSON.stringify(second), /Your name is Alex/);
  assert.equal(
    fake.submittedEvents.filter(
      (event) => event.type === "user.custom_tool_result",
    ).length,
    1,
  );
  assert.equal(
    fake.submittedEvents.filter((event) => event.type === "user.message")
      .length,
    2,
  );
  assert.equal(fake.sessionsCreated, 1);
});
