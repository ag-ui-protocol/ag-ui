import http from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { EventType, type Message, type RunAgentInput } from "@ag-ui/core";
import { EventSchemas } from "@ag-ui/core/schemas";
import { ExampleTestSession, FAKE_AGENT_IDS } from "./test-session";
import { authenticatePrincipal, issuePrincipalToken } from "./auth";
import { createExampleServer } from "./server";
import { FEATURES, validateRecipe, type ExampleConfig } from "./agents";
import { InMemorySessionStore, createLocalSessionLease } from "../src";

const secret = "test-only-application-signing-secret-not-a-provider-key";
const servers: http.Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
});

async function listen(server: http.Server) {
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function setup(options: {
  config?: Partial<ExampleConfig>; maxBodyBytes?: number; maxActiveRuns?: number;
} = {}) {
  const fake = new ExampleTestSession();
  const url = await listen(
    createExampleServer({
      authenticate: (req) => authenticatePrincipal(req, secret),
      maxBodyBytes: options.maxBodyBytes,
      maxActiveRuns: options.maxActiveRuns,
      features: Object.fromEntries(
        FEATURES.map((feature) => [
          feature,
          {
            managedAgentId: FAKE_AGENT_IDS[feature]!,
            environmentId: "env_fake",
            transport: fake,
            turnTimeoutMs: 5000,
            cancellationTimeoutMs: 1000,
            enableSharedState: true,
            ...options.config,
          },
        ]),
      ),
    }),
  );
  const post = (path: string, body: unknown, principal = "alice") =>
    fetch(`${url}/${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${issuePrincipalToken(secret, principal)}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
  return { fake, post, url };
}

const input = (content = "Hello", messages?: Message[]): RunAgentInput => ({
  threadId: "same-browser-thread",
  runId: "run-1",
  messages: messages ?? [{ id: "user-1", role: "user", content }],
  tools: [],
  context: [],
});
async function events(response: Response) {
  expect(response.status).toBe(200);
  return (await response.text())
    .split("\n\n")
    .filter((frame) => frame.startsWith("data:"))
    .map((frame) => EventSchemas.parse(JSON.parse(frame.slice(5).trim())));
}
type Events = Awaited<ReturnType<typeof events>>;
const messagesOf = (result: Events) =>
  result.findLast((event) => event.type === EventType.MESSAGES_SNAPSHOT)!
    .messages as Message[];

describe("secure native Session example", () => {
  it("namespaces injected stores and leases even when two features share one agent ID", async () => {
    const fake = new ExampleTestSession();
    const sessionStore = new InMemorySessionStore();
    const withSessionLease = createLocalSessionLease();
    const config = {
      managedAgentId: FAKE_AGENT_IDS.agentic_chat!,
      environmentId: "env_fake",
      transport: fake,
      sessionStore,
      withSessionLease,
    };
    const url = await listen(
      createExampleServer({
        authenticate: () => "alice",
        features: { agentic_chat: config, backend_tool_rendering: config },
      }),
    );
    for (const feature of ["agentic_chat", "backend_tool_rendering"]) {
      await events(
        await fetch(`${url}/${feature}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(input()),
        }),
      );
    }
    expect(fake.sessionsCreated).toBe(2);
  });

  it("authenticates before native creation and rejects unapproved frontend tools", async () => {
    const { url, post, fake } = await setup();
    const denied = await fetch(`${url}/agentic_chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...input(),
        forwardedProps: { principalScope: "alice", apiKey: "untrusted" },
      }),
    });
    expect(denied.status).toBe(401);
    const tool = await post("agentic_chat", {
      ...input(),
      tools: [
        { name: "execute_arbitrary_code", description: "", parameters: {} },
      ],
    });
    expect(tool.status).toBe(400);
    expect(fake.sessionsCreated).toBe(0);
  });

  it("marks a capacity rejection before native work and admits the same input after capacity is released", async () => {
    const { post, fake } = await setup({ maxActiveRuns: 1 });
    const active = events(await post("agentic_chat", input("Keep running until I stop")));
    await expect.poll(() => fake.submittedEvents.length).toBe(1);
    const pending = { ...input(), threadId: "rejected-before-start" };
    const rejected = await post("agentic_chat", pending);
    expect(rejected.status).toBe(503);
    expect(await rejected.json()).toEqual({
      code: "BYTEPLUS_REQUEST_REJECTED", error: "Example run limit reached",
    });
    expect(fake.sessionsCreated).toBe(1);
    expect(fake.submittedEvents).toHaveLength(1);
    const noRun = await post("agentic_chat/cancel", {
      threadId: pending.threadId, runId: pending.runId,
    });
    expect(noRun.status).toBe(404);
    const cancel = await post("agentic_chat/cancel", {
      threadId: input().threadId, runId: input().runId,
    });
    expect(cancel.status).toBe(202);
    expect((await active).at(-1)).toMatchObject({
      type: EventType.RUN_FINISHED, outcome: { type: "cancelled" },
    });
    expect((await events(await post("agentic_chat", pending))).at(-1)).toMatchObject({
      type: EventType.RUN_FINISHED, outcome: { type: "success" },
    });
    expect(fake.sessionsCreated).toBe(2);
  });

  it("does not mark an unexpected server failure as a definitive rejection", async () => {
    const url = await listen(createExampleServer({
      authenticate: () => { throw new Error("Private authentication failure"); },
      features: {},
    }));
    const response = await fetch(`${url}/agentic_chat`, { method: "POST" });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Example request failed" });
  });

  it.each(["content-length", "chunked"])("returns 413 before closing an oversized unfinished %s request", async (framing) => {
    const { url, fake } = await setup({ maxBodyBytes: 1024 });
    const request = http.request(`${url}/agentic_chat`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${issuePrincipalToken(secret, "alice")}`,
        "Content-Type": "application/json",
        ...(framing === "content-length"
          ? { "Content-Length": "4096" }
          : { "Transfer-Encoding": "chunked" }),
      },
    });
    request.setTimeout(1000, () => request.destroy(new Error("Response did not arrive before upload completion")));
    const response = once(request, "response");
    // Deliberately leave the upload incomplete: the server must reject now.
    request.write("x".repeat(1025));
    try {
      const [incoming] = await response as [http.IncomingMessage];
      let body = "";
      for await (const chunk of incoming) body += chunk.toString();
      expect(incoming.statusCode).toBe(413);
      expect(incoming.headers.connection).toBe("close");
      expect(JSON.parse(body)).toEqual({
        code: "BYTEPLUS_REQUEST_REJECTED", error: "Request body too large",
      });
      expect(request.writableEnded).toBe(false);
      expect(fake.sessionsCreated).toBe(0);
    } finally {
      request.destroy();
    }
  });

  it("keeps the same thread separate for two authenticated callers and retains each caller's history", async () => {
    const { post, fake } = await setup();
    const first = await events(
      await post("agentic_chat", input("Hi, my name is Alex")),
    );
    await events(await post("agentic_chat", input("What is my name?"), "bob"));
    const second = await events(
      await post("agentic_chat", {
        ...input("", [
          ...messagesOf(first),
          { id: "user-2", role: "user", content: "What is my name?" },
        ]),
        runId: "run-2",
        forwardedProps: { principalScope: "bob" },
      }),
    );
    expect(JSON.stringify(second)).toContain("Your name is Alex.");
    expect(fake.sessionsCreated).toBe(2);
    expect(
      fake.submittedEvents.filter((event) => event.type === "user.message"),
    ).toHaveLength(3);
  });

  it("parks frontend calls until a matching browser result resumes the native session", async () => {
    const { post, fake } = await setup();
    const tools = [
      {
        name: "change_background",
        description: "Change color",
        parameters: {
          type: "object",
          properties: { background: { type: "string" } },
          required: ["background"],
        },
      },
    ];
    const first = await events(
      await post("agentic_chat", { ...input("Change the background"), tools }),
    );
    const finish = first.findLast(
      (event) => event.type === EventType.RUN_FINISHED,
    )!;
    expect(finish.outcome?.type).toBe("success");
    expect(
      fake.submittedEvents.some(
        (event) => event.type === "user.custom_tool_result",
      ),
    ).toBe(false);
    const call = first.find(
      (event) => event.type === EventType.TOOL_CALL_START,
    )!;
    const second = await events(
      await post("agentic_chat", {
        ...input("", [
          ...messagesOf(first),
          {
            id: "frontend-result",
            role: "tool",
            toolCallId: call.toolCallId,
            content: '{"rendered":true}',
          },
        ]),
        runId: "run-2",
        tools,
      }),
    );
    expect(
      second.findLast((event) => event.type === EventType.RUN_FINISHED)?.outcome
        ?.type,
    ).toBe("success");
    expect(
      fake.submittedEvents.filter(
        (event) => event.type === "user.custom_tool_result",
      ),
    ).toHaveLength(1);
  });

  it("never automatically approves and delivers explicit denial on a user resume", async () => {
    const { post, fake } = await setup();
    const first = await events(
      await post("human_in_the_loop", input("Request a command")),
    );
    const terminal = first.findLast(
      (event) => event.type === EventType.RUN_FINISHED,
    )!;
    expect(terminal.outcome?.type).toBe("interrupt");
    if (terminal.outcome?.type !== "interrupt")
      throw new Error("Expected native approval");
    expect(
      fake.submittedEvents.some(
        (event) => event.type === "user.tool_confirmation",
      ),
    ).toBe(false);
    const second = await events(
      await post("human_in_the_loop", {
        ...input("", messagesOf(first)),
        runId: "run-2",
        resume: [
          {
            interruptId: terminal.outcome.interrupts[0]!.id,
            status: "resolved",
            payload: { allow: false, denyMessage: "No permission" },
          },
        ],
      }),
    );
    expect(JSON.stringify(second)).toContain("No command was executed.");
    expect(
      fake.submittedEvents.find(
        (event) => event.type === "user.tool_confirmation",
      )?.result,
    ).toBe("deny");
  });

  it("executes only the registered validated backend weather tool", async () => {
    const { post, fake } = await setup();
    const result = await events(
      await post("backend_tool_rendering", input("Weather in San Francisco")),
    );
    expect(
      result.findLast((event) => event.type === EventType.RUN_FINISHED)?.outcome
        ?.type,
    ).toBe("success");
    expect(JSON.stringify(result)).toContain("humidity");
    expect(
      fake.submittedEvents.filter(
        (event) => event.type === "user.custom_tool_result",
      ),
    ).toHaveLength(1);
  });

  it("does not stop on HTTP disconnect, but cancels through an authorized matching endpoint", async () => {
    const { post, fake } = await setup();
    const response = await post(
      "agentic_chat",
      input("Keep running until I stop"),
    );
    await response.body!.cancel();
    await expect
      .poll(() =>
        fake.submittedEvents.some((event) => event.type === "user.message"),
      )
      .toBe(true);
    expect(
      fake.submittedEvents.some((event) => event.type === "user.interrupt"),
    ).toBe(false);
    const wrongPrincipal = await post(
      "agentic_chat/cancel",
      { threadId: input().threadId, runId: "run-1" },
      "bob",
    );
    expect(wrongPrincipal.status).toBe(404);
    const staleRun = await post("agentic_chat/cancel", {
      threadId: input().threadId,
      runId: "stale-run",
    });
    expect(staleRun.status).toBe(404);
    const cancelled = await post("agentic_chat/cancel", {
      threadId: input().threadId,
      runId: "run-1",
    });
    expect(cancelled.status).toBe(202);
    await expect
      .poll(
        () =>
          fake.submittedEvents.filter(
            (event) => event.type === "user.interrupt",
          ).length,
      )
      .toBe(1);
  });

  it("reports cancellation only after native idle on the attached SSE stream", async () => {
    const { post, fake } = await setup();
    const response = await post(
      "agentic_chat",
      input("Keep running until I stop"),
    );
    const result = events(response);
    await expect
      .poll(() =>
        fake.submittedEvents.some((event) => event.type === "user.message"),
      )
      .toBe(true);
    expect(
      (
        await post("agentic_chat/cancel", {
          threadId: input().threadId,
          runId: "run-1",
        })
      ).status,
    ).toBe(202);
    expect(
      (await result).findLast((event) => event.type === EventType.RUN_FINISHED)
        ?.outcome?.type,
    ).toBe("cancelled");
  });

  it.each([false, true])("retains Stop while the lease is pending (HTTP detached: %s)", async (detached) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const leaseEntered = new Promise<void>((resolve) => { entered = resolve; });
    let finished!: () => void;
    const leaseFinished = new Promise<void>((resolve) => { finished = resolve; });
    const { post, fake } = await setup({
      config: {
        withSessionLease: async (_key, operation) => {
          entered();
          await held;
          try { return await operation(); }
          finally { finished(); }
        },
      },
    });
    const response = await post("agentic_chat", input());
    const result = detached ? undefined : events(response);
    try {
      await leaseEntered;
      if (detached) await response.body!.cancel();
      for (let attempt = 0; attempt < 2; attempt++) {
        const cancelled = await post("agentic_chat/cancel", {
          threadId: input().threadId,
          runId: "run-1",
        });
        expect(cancelled.status).toBe(202);
      }
    } finally {
      release();
    }
    await leaseFinished;
    if (result) {
      const received = await result;
      expect(received[0]?.type).toBe(EventType.RUN_STARTED);
      expect(received.findLast((event) => event.type === EventType.RUN_FINISHED)?.outcome?.type)
        .toBe("cancelled");
      expect(received.some((event) => event.type === EventType.RUN_ERROR)).toBe(false);
    }
    expect(fake.sessionsCreated).toBe(0);
    expect(fake.submittedEvents).toEqual([]);
  });

  it("validates opt-in recipe state and commits through the native read/revision tool contract", async () => {
    const { post, fake } = await setup();
    const state = {
      recipe: {
        title: "My pasta",
        skill_level: "Intermediate",
        cooking_time: "45 min",
        special_preferences: [],
        ingredients: [],
        instructions: [],
      },
    };
    const result = await events(
      await post("shared_state", { ...input("Improve the recipe"), state }),
    );
    expect(
      result.findLast((event) => event.type === EventType.STATE_SNAPSHOT)
        ?.snapshot,
    ).toEqual({
      recipe: { ...state.recipe, title: "BytePlus Garden Pasta" },
    });
    expect(
      fake.submittedEvents.filter(
        (event) => event.type === "user.custom_tool_result",
      ),
    ).toHaveLength(2);
    expect(() =>
      validateRecipe({ ...state, arbitrary: "untrusted" }),
    ).toThrow();
  });

  it("leaves shared state unavailable unless the operator explicitly enables it", async () => {
    const fake = new ExampleTestSession();
    const url = await listen(
      createExampleServer({
        authenticate: () => "alice",
        features: {
          shared_state: {
            managedAgentId: FAKE_AGENT_IDS.shared_state!,
            environmentId: "env_fake",
            transport: fake,
          },
        },
      }),
    );
    const response = await fetch(`${url}/shared_state`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input()),
    });
    expect(response.status).toBe(404);
    expect(fake.sessionsCreated).toBe(0);
  });
});
