import {
  createServer,
  IncomingMessage,
  Server,
  ServerResponse,
} from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LangGraphAgent, type LangGraphAgentConfig } from "../agent";

interface TestServer {
  server: Server;
  origin: string;
  requests: {
    request: string;
    apiKey?: string | string[];
    forwarded?: string | string[];
    body: string;
  }[];
}

const servers: TestServer[] = [];

function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<TestServer> {
  const requests: TestServer["requests"] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      requests.push({
        request: `${req.method} ${req.url}`,
        apiKey: req.headers["x-api-key"],
        forwarded: req.headers["x-forwarded-credential"],
        body,
      });
      handler(req, res);
    });
  });
  return new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("expected the server to listen on a TCP port"));
        return;
      }
      const started = {
        server,
        origin: `http://127.0.0.1:${address.port}`,
        requests,
      };
      servers.push(started);
      resolve(started);
    });
  });
}

function stopServer(s: TestServer): Promise<void> {
  return new Promise((resolve) => {
    s.server.closeAllConnections?.();
    s.server.close(() => resolve());
  });
}

afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(servers.splice(0).map(stopServer));
});

/** Answers like a LangGraph server: JSON for a request, SSE for a stream. */
function answer(req: IncomingMessage, res: ServerResponse) {
  if (req.url?.split("?")[0].endsWith("/stream")) {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(
      'event: metadata\ndata: {"run_id":"r1"}\n\nevent: end\ndata: null\n\n',
    );
    return;
  }
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end("[]");
}

/** A deployment that answers every request with a 307 to another server. */
async function redirectedDeployment() {
  const target = await startServer(answer);
  const entry = await startServer((req, res) => {
    res.writeHead(307, { Location: `${target.origin}${req.url}` });
    res.end();
  });
  return { entry, target };
}

function createAgent(
  deployment: TestServer,
  config: Partial<LangGraphAgentConfig> = {},
) {
  const agent = new LangGraphAgent({
    graphId: "g",
    deploymentUrl: deployment.origin,
    langsmithApiKey: "test-key",
    ...config,
  });
  agent.headers = { "X-Forwarded-Credential": "forwarded-secret" };
  return agent;
}

async function drain(stream: AsyncIterable<unknown>) {
  for await (const _part of stream) {
    // Read to the end; the parts are not under test.
  }
}

/** The message a call fails with, or "resolved". */
function outcomeOf(call: Promise<unknown>): Promise<string> {
  return call.then(
    () => "resolved",
    (error: unknown) =>
      error instanceof Error ? error.message : "not an Error",
  );
}

/**
 * A fetch that follows every redirect itself, whatever `redirect` asks for.
 * It follows for real, so a request sent through it reaches the redirect
 * target with its headers and body.
 */
function followingFetch() {
  const realFetch = globalThis.fetch;
  return vi.fn((input: string | URL | Request, init?: RequestInit) =>
    realFetch(input, { ...init, redirect: "follow" }),
  );
}

/**
 * A runtime whose fetch is such a one: React Native (detected by
 * `navigator.product`), or one with the whatwg-fetch polyfill installed
 * (which marks its fetch `polyfill: true`).
 */
function stubFollowingRuntime(kind: "react-native" | "polyfill") {
  const following = followingFetch();
  vi.stubGlobal(
    "fetch",
    kind === "polyfill"
      ? Object.assign(following, { polyfill: true })
      : following,
  );
  if (kind === "react-native") {
    vi.stubGlobal("navigator", { product: "ReactNative" });
  }
}

const calls = [
  {
    name: "a request (assistants.search)",
    call: (agent: LangGraphAgent) =>
      agent.client.assistants.search({ graphId: "g" }),
  },
  {
    name: "a streaming run (runs.stream)",
    call: (agent: LangGraphAgent) =>
      drain(agent.client.runs.stream(null, "a1", { input: { q: "input" } })),
  },
  {
    name: "a streaming run from a clone",
    call: (agent: LangGraphAgent) =>
      drain(
        agent.clone().client.runs.stream(null, "a1", { input: { q: "input" } }),
      ),
  },
  {
    name: "a joined run stream (runs.joinStream)",
    call: (agent: LangGraphAgent) =>
      drain(agent.client.runs.joinStream("t1", "r1")),
  },
];

describe("LangGraphAgent's own client where fetch follows redirects itself (React Native, whatwg-fetch)", () => {
  for (const kind of ["react-native", "polyfill"] as const) {
    for (const { name, call } of calls) {
      it(`sends nothing for ${name} on ${kind}, and fails at once`, async () => {
        const { entry, target } = await redirectedDeployment();
        stubFollowingRuntime(kind);

        const outcome = await outcomeOf(call(createAgent(entry)));

        expect(target.requests).toEqual([]);
        expect(entry.requests).toEqual([]);
        expect(outcome).toContain(
          `Refused to send a request to ${entry.origin}:`,
        );
      });
    }
  }

  // Truthy values an untyped config can carry are not the opt-in.
  for (const value of ["true", "false", 1, {}]) {
    it(`sends nothing with fetchHonorsManualRedirect ${JSON.stringify(value)}`, async () => {
      const { entry, target } = await redirectedDeployment();
      stubFollowingRuntime("react-native");
      const agent = createAgent(entry, {
        fetchHonorsManualRedirect: value as unknown as boolean,
      });

      const outcome = await outcomeOf(
        agent.client.assistants.search({ graphId: "g" }),
      );

      expect(target.requests).toEqual([]);
      expect(entry.requests).toEqual([]);
      expect(outcome).toContain(
        `Refused to send a request to ${entry.origin}:`,
      );
    });
  }
});

describe("LangGraphAgent's own client with fetchHonorsManualRedirect: true", () => {
  for (const { name, call } of calls) {
    it(`sends ${name} once on React Native, with its headers`, async () => {
      const deployment = await startServer(answer);
      // The app's opt-in declares its fetch honors redirect: "manual", as the
      // real fetch does.
      vi.stubGlobal("navigator", { product: "ReactNative" });
      const agent = createAgent(deployment, {
        fetchHonorsManualRedirect: true,
      });

      expect(await outcomeOf(call(agent))).toBe("resolved");

      expect(deployment.requests).toHaveLength(1);
      expect(deployment.requests[0]).toMatchObject({
        apiKey: "test-key",
        forwarded: "forwarded-secret",
      });
    });

    it(`refuses a redirect of ${name} on React Native`, async () => {
      const { entry, target } = await redirectedDeployment();
      vi.stubGlobal("navigator", { product: "ReactNative" });
      const agent = createAgent(entry, { fetchHonorsManualRedirect: true });

      const outcome = await outcomeOf(call(agent));

      expect(target.requests).toEqual([]);
      expect(entry.requests).toHaveLength(1);
      expect(outcome).toBe(
        `Refused a 307 redirect from ${entry.origin}: redirects are not ` +
          `followed; configure the final URL instead`,
      );
    });
  }
});

describe("LangGraphAgent's own client and the fetch it sends through", () => {
  it("refuses, without a retry, a response fetch reached by following a redirect", async () => {
    const { entry } = await redirectedDeployment();
    // Follows redirects, but carries neither mark of such a runtime.
    vi.stubGlobal("fetch", followingFetch());

    const outcome = await outcomeOf(
      createAgent(entry).client.assistants.search({ graphId: "g" }),
    );

    expect(outcome).toContain(
      `Refused a response from ${entry.origin} that fetch reached by following a redirect`,
    );
    expect(entry.requests).toHaveLength(1);
  });

  it("refuses a redirect of a stream reconnect", async () => {
    const target = await startServer(answer);
    const entry = await startServer((req, res) => {
      if (req.method === "GET") {
        res.writeHead(307, { Location: `${target.origin}${req.url}` });
        res.end();
        return;
      }
      // Names the path to reconnect to, then drops the connection.
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        Location: "/threads/t1/runs/r1/stream",
      });
      res.write('id: 1\nevent: metadata\ndata: {"run_id":"r1"}\n\n', () =>
        res.destroy(),
      );
    });

    const outcome = await outcomeOf(
      drain(createAgent(entry).client.runs.stream("t1", "a1", { input: {} })),
    );

    expect(target.requests).toEqual([]);
    expect(entry.requests.map((r) => r.request)).toEqual([
      "POST /threads/t1/runs/stream",
      "GET /threads/t1/runs/r1/stream",
    ]);
    expect(outcome).toContain(`Refused a 307 redirect from ${entry.origin}:`);
  });

  /**
   * A deployment whose run streams end without an `end` event, so the SDK
   * asks for the run's status, and which redirects that request.
   */
  async function redirectedStatusCheck() {
    const target = await startServer(answer);
    const entry = await startServer((req, res) => {
      if (req.url === "/threads/t1/runs/r1") {
        res.writeHead(307, { Location: `${target.origin}${req.url}` });
        res.end();
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        Location: "/threads/t1/runs/r1/stream",
      });
      res.end('id: 1\nevent: metadata\ndata: {"run_id":"r1"}\n\n');
    });
    return { entry, target };
  }

  for (const { name, call } of [
    {
      name: "a streaming run",
      call: (agent: LangGraphAgent, signal?: AbortSignal) =>
        agent.client.runs.stream("t1", "a1", { input: {}, signal }),
    },
    {
      name: "a joined run stream",
      call: (agent: LangGraphAgent, signal?: AbortSignal) =>
        agent.client.runs.joinStream("t1", "r1", { signal }),
    },
    {
      name: "a joined thread stream",
      call: (agent: LangGraphAgent, signal?: AbortSignal) =>
        agent.client.threads.joinStream("t1", { signal }),
    },
  ]) {
    it(`fails ${name} whose run status check is redirected`, async () => {
      const { entry, target } = await redirectedStatusCheck();

      const outcome = await outcomeOf(drain(call(createAgent(entry))));

      expect(target.requests).toEqual([]);
      expect(entry.requests.at(-1)?.request).toBe("GET /threads/t1/runs/r1");
      expect(outcome).toContain(`Refused a 307 redirect from ${entry.origin}:`);
    });

    it(`still stops ${name} when the caller aborts it`, async () => {
      const deployment = await startServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write('id: 1\nevent: metadata\ndata: {"run_id":"r1"}\n\n');
      });
      const controller = new AbortController();
      const received: unknown[] = [];

      const reading = (async () => {
        const stream = call(createAgent(deployment), controller.signal);
        for await (const part of stream) {
          received.push(part);
          controller.abort();
        }
      })();

      expect(await outcomeOf(reading)).toMatch(/resolved|abort/i);
      expect(received).toHaveLength(1);
      expect(deployment.requests).toHaveLength(1);
    });

    it(`sends nothing for ${name} the caller aborted before it began`, async () => {
      const deployment = await startServer(answer);

      const outcome = await outcomeOf(
        drain(call(createAgent(deployment), AbortSignal.abort())),
      );

      expect(outcome).toMatch(/resolved|abort/i);
      expect(deployment.requests).toEqual([]);
    });
  }

  it("ends a stream sharing its signal with one whose status check is refused", async () => {
    let endOther = () => {};
    const deployment = await startServer((req, res) => {
      if (req.url === "/threads/t1/runs/r1") {
        res.writeHead(307, { Location: "/elsewhere" });
        res.end();
        return;
      }
      const isOther = req.url?.startsWith("/threads/t2/");
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        ...(isOther ? {} : { Location: "/threads/t1/runs/r1/stream" }),
      });
      res.write('id: 1\nevent: metadata\ndata: {"run_id":"r1"}\n\n');
      if (isOther) endOther = () => res.end("event: end\ndata: null\n\n");
      else res.end();
    });
    const { signal } = new AbortController();
    const { client } = createAgent(deployment);
    const stream = (threadId: string) =>
      outcomeOf(
        drain(client.runs.stream(threadId, "a1", { input: {}, signal })),
      );

    const other = stream("t2");
    await vi.waitFor(() => expect(deployment.requests).toHaveLength(1));
    expect(await stream("t1")).toContain("Refused a 307 redirect");
    endOther();

    expect(await other).toBe("resolved");
  });

  it("still sends through a fetch set with the SDK's overrideFetchImplementation", async () => {
    const deployment = await startServer(answer);
    const override = vi.fn(globalThis.fetch);
    // What overrideFetchImplementation sets, in a form vitest can undo.
    vi.stubGlobal(
      Symbol.for("lg:fetch_implementation") as unknown as string,
      override,
    );

    await createAgent(deployment).client.assistants.search({ graphId: "g" });

    expect(override).toHaveBeenCalledTimes(1);
    expect(deployment.requests).toHaveLength(1);
  });

  it("still sends through a LangGraph server's in-process fetch without a deploymentUrl", async () => {
    const inProcess = vi.fn(async () => Response.json([]));
    vi.stubGlobal(
      Symbol.for("langgraph_api:fetch") as unknown as string,
      inProcess,
    );
    const agent = new LangGraphAgent({ graphId: "g", deploymentUrl: "" });

    await expect(
      agent.client.assistants.search({ graphId: "g" }),
    ).resolves.toEqual([]);

    expect(inProcess).toHaveBeenCalledTimes(1);
  });

  it("still retries a request whose connection failed", async () => {
    const deployment = await startServer(answer);
    const realFetch = globalThis.fetch;
    const flaky = vi
      .fn(realFetch)
      .mockRejectedValueOnce(new TypeError("fetch failed"));
    vi.stubGlobal("fetch", flaky);

    await expect(
      createAgent(deployment).client.assistants.search({ graphId: "g" }),
    ).resolves.toEqual([]);

    expect(flaky).toHaveBeenCalledTimes(2);
    expect(deployment.requests).toHaveLength(1);
  });
});

describe("a thread stream (threads.stream) of LangGraphAgent's own client", () => {
  const input = { q: "input" };
  const closing: { close(): Promise<void> }[] = [];

  afterEach(async () => {
    await Promise.all(closing.splice(0).map((thread) => thread.close()));
  });

  /** An agent without per-user headers: only the API key is a credential. */
  function openThread(
    deployment: TestServer,
    options: Partial<
      Parameters<LangGraphAgent["client"]["threads"]["stream"]>[1]
    > = {},
    config: Partial<LangGraphAgentConfig> = {},
  ) {
    const agent = new LangGraphAgent({
      graphId: "g",
      deploymentUrl: deployment.origin,
      langsmithApiKey: "test-key",
      ...config,
    });
    const thread = agent.client.threads.stream("t1", {
      assistantId: "a1",
      ...options,
    });
    closing.push(thread);
    return thread;
  }

  /** Accepts a command, and opens an event stream that stays open. */
  function answerThread(req: IncomingMessage, res: ServerResponse) {
    if (req.url?.endsWith("/stream/events")) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(": open\n\n");
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end('{"type":"success","id":1,"result":{"run_id":"r1"}}');
  }

  for (const kind of ["react-native", "polyfill"] as const) {
    it(`sends nothing to a redirect target on ${kind}, and says why`, async () => {
      const { entry, target } = await redirectedDeployment();
      stubFollowingRuntime(kind);

      const command = await outcomeOf(openThread(entry).submitRun({ input }));
      const events = await outcomeOf(openThread(entry).subscribe(["values"]));

      expect(target.requests).toEqual([]);
      expect(entry.requests).toEqual([]);
      const refusal = `Refused to send a request to ${entry.origin}:`;
      expect(command).toContain(refusal);
      expect(events).toContain(refusal);
    });
  }

  it("fails a redirected command and event stream without a retry", async () => {
    const { entry, target } = await redirectedDeployment();

    const command = await outcomeOf(
      openThread(entry).agent.getTree({ run_id: "r1" }),
    );
    const events = await outcomeOf(openThread(entry).subscribe(["values"]));

    expect(target.requests).toEqual([]);
    expect(entry.requests.map((r) => r.request)).toEqual([
      "POST /threads/t1/commands",
      "POST /threads/t1/stream/events",
    ]);
    const refusal = `Refused a 307 redirect from ${entry.origin}:`;
    expect(command).toContain(refusal);
    expect(events).toContain(refusal);
  });

  it("sends a run with fetchHonorsManualRedirect: true on React Native", async () => {
    const deployment = await startServer(answerThread);
    vi.stubGlobal("navigator", { product: "ReactNative" });

    const result = await openThread(
      deployment,
      {},
      { fetchHonorsManualRedirect: true },
    ).submitRun({ input });

    expect(result).toEqual({ run_id: "r1" });
    const command = deployment.requests.find((r) =>
      r.request.endsWith("/commands"),
    );
    expect(command?.apiKey).toBe("test-key");
    expect(command?.body).toContain('"input"');
  });

  it("generates a thread ID when given none", async () => {
    const deployment = await startServer(answerThread);
    const { client } = createAgent(deployment);

    const thread = client.threads.stream({ assistantId: "a1" });
    closing.push(thread);
    await thread.agent.getTree();

    expect(thread.threadId).not.toBe("");
    expect(deployment.requests[0].request).toBe(
      `POST /threads/${thread.threadId}/commands`,
    );
  });

  it("still retries a command whose connection failed", async () => {
    const deployment = await startServer(answerThread);
    const flaky = vi
      .fn(globalThis.fetch)
      .mockRejectedValueOnce(new TypeError("fetch failed"));
    vi.stubGlobal("fetch", flaky);

    await openThread(deployment).agent.getTree();

    expect(flaky).toHaveBeenCalledTimes(2);
    expect(deployment.requests).toHaveLength(1);
  });

  it("opens no WebSocket: the SDK's transport takes no request hook", async () => {
    const deployment = await startServer(answerThread);
    const webSocketFactory = vi.fn((url: string) => new WebSocket(url));
    const thread = openThread(deployment, {
      transport: "websocket",
      webSocketFactory,
    });

    expect(await outcomeOf(thread.submitRun({ input }))).toContain(
      "does not support defaultHeaders or onRequest",
    );

    expect(webSocketFactory).not.toHaveBeenCalled();
    expect(deployment.requests).toEqual([]);
  });

  it("sends through a fetch the caller passes, as it is", async () => {
    const deployment = await startServer(answerThread);
    const own = vi.fn(globalThis.fetch);
    vi.stubGlobal("navigator", { product: "ReactNative" });

    await openThread(deployment, { fetch: own }).agent.getTree();

    expect(own).toHaveBeenCalledTimes(1);
    expect(deployment.requests).toHaveLength(1);
  });
});
