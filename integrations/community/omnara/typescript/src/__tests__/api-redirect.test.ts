import {
  createServer,
  IncomingMessage,
  Server,
  ServerResponse,
} from "node:http";
import { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AGUIError, type BaseEvent } from "@ag-ui/core";
import { OmnaraAgent } from "../agent";
import { createOmnaraApi } from "../api";
import { FakeOmnara } from "./fake-omnara";

interface RecordedRequest {
  method?: string;
  url?: string;
  authorization?: string;
  headers: IncomingMessage["headers"];
  body: string;
}

interface TestServer {
  server: Server;
  origin: string;
  requests: RecordedRequest[];
}

function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<TestServer> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      requests.push({
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization,
        headers: req.headers,
        body,
      });
      handler(req, res);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, origin: `http://127.0.0.1:${port}`, requests });
    });
  });
}

function stopServer(s: TestServer): Promise<void> {
  return new Promise((resolve) => {
    s.server.closeAllConnections?.();
    s.server.close(() => resolve());
  });
}

const ORG = "00000000-0000-4000-8000-000000000001";
const PROJECT = "00000000-0000-4000-8000-000000000002";

describe("Omnara API redirects", () => {
  const servers: TestServer[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map(stopServer));
  });

  async function redirectingTo(status: number, target: TestServer) {
    const entry = await startServer((req, res) => {
      res.writeHead(status, { Location: `${target.origin}${req.url}` });
      res.end();
    });
    servers.push(entry);
    return entry;
  }

  /** A server that records requests and answers 404 (the SDK then rejects). */
  async function sink() {
    const target = await startServer((_req, res) => {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: "not_found", message: "x" } }));
    });
    servers.push(target);
    return target;
  }

  async function failure(call: Promise<unknown>): Promise<Error> {
    try {
      await call;
    } catch (error) {
      return error as Error;
    }
    throw new Error("expected the call to fail");
  }

  /** Asserts that `error` is the refusal of a `status` redirect from `origin`. */
  function expectRefused(error: Error, origin: string, status: number) {
    expect(error).toBeInstanceOf(AGUIError);
    expect(error.message).toBe(
      `Refused a ${status} redirect from ${origin}: redirects are not followed; ` +
        `configure the final URL instead`,
    );
  }

  for (const status of [301, 302, 303, 307, 308]) {
    it(`does not follow a ${status} to another origin`, async () => {
      const target = await sink();
      const entry = await redirectingTo(status, target);
      const api = createOmnaraApi({
        apiKey: "test-key",
        orgId: ORG,
        projectId: PROJECT,
        baseUrl: entry.origin,
      });

      const error = await failure(api.createConfig("name: probe\n", "yaml"));

      expect(entry.requests).toHaveLength(1);
      expect(entry.requests[0].authorization).toBe("Bearer test-key");
      expect(target.requests).toEqual([]);
      expectRefused(error, entry.origin, status);
    });
  }

  it("names only the request origin when it refuses a redirect", async () => {
    const target = await sink();
    const entry = await startServer((_req, res) => {
      res.writeHead(302, { Location: `${target.origin}/x?sig=SECRET456` });
      res.end();
    });
    servers.push(entry);
    const api = createOmnaraApi({
      apiKey: "test-key",
      orgId: ORG,
      projectId: PROJECT,
      baseUrl: `${entry.origin}/tenant-SECRET123`,
    });

    const error = await failure(api.createConfig("name: probe\n", "yaml"));

    expect(entry.requests).toHaveLength(1);
    expect(entry.requests[0].url).toContain("SECRET123");
    expect(error.message).toMatch(/Refused a 302 redirect/);
    expect(error.message).toContain(entry.origin);
    expect(error.message).not.toContain("SECRET123");
    expect(error.message).not.toContain("SECRET456");
    expect(error.message).not.toContain(ORG);
  });

  for (const status of [301, 302, 303, 307, 308]) {
    it(`does not follow a same-origin ${status} either (fails closed)`, async () => {
      const entry = await startServer((req, res) => {
        res.writeHead(status, { Location: `/moved${req.url}` });
        res.end();
      });
      servers.push(entry);
      const api = createOmnaraApi({
        apiKey: "test-key",
        orgId: ORG,
        projectId: PROJECT,
        baseUrl: entry.origin,
      });

      const error = await failure(api.createConfig("name: probe\n", "yaml"));

      expect(entry.requests).toHaveLength(1);
      expectRefused(error, entry.origin, status);
    });
  }

  it("does not follow a same-origin redirect loop past its first hop", async () => {
    const entry = await startServer((_req, res) => {
      res.writeHead(307, { Location: `/loop-${entry.requests.length}` });
      res.end();
    });
    servers.push(entry);
    const api = createOmnaraApi({
      apiKey: "test-key",
      orgId: ORG,
      projectId: PROJECT,
      baseUrl: entry.origin,
    });

    const error = await failure(api.createConfig("name: probe\n", "yaml"));

    expect(entry.requests).toHaveLength(1);
    expectRefused(error, entry.origin, 307);
  });

  it("does not follow an http to https upgrade on the same host", async () => {
    const entry = await startServer((req, res) => {
      const port = (entry.server.address() as AddressInfo).port;
      res.writeHead(301, { Location: `https://127.0.0.1:${port}${req.url}` });
      res.end();
    });
    servers.push(entry);
    const api = createOmnaraApi({
      apiKey: "test-key",
      orgId: ORG,
      projectId: PROJECT,
      baseUrl: entry.origin,
    });

    const error = await failure(api.createConfig("name: probe\n", "yaml"));

    expect(entry.requests).toHaveLength(1);
    expectRefused(error, entry.origin, 301);
  });

  /** Reads the stream to its end; rejects if it fails. */
  async function drain(frames: AsyncIterable<unknown>): Promise<void> {
    for await (const _frame of frames) {
      // Frames are not expected from a redirecting server.
    }
  }

  for (const status of [301, 302, 303, 307, 308]) {
    it(`ends the event stream with an error on a ${status}, without retrying`, async () => {
      const target = await sink();
      const entry = await redirectingTo(status, target);
      const api = createOmnaraApi({
        apiKey: "test-key",
        orgId: ORG,
        projectId: PROJECT,
        baseUrl: entry.origin,
      });
      const controller = new AbortController();

      // The stream must fail on its own: a stream that retried instead would
      // never end, and the test would time out.
      const error = await failure(
        drain(api.stream("agt_x", 0, controller.signal, () => {})),
      );
      controller.abort();

      expectRefused(error, entry.origin, status);
      expect(entry.requests).toHaveLength(1);
      expect(entry.requests[0].url).toContain("/events/stream");
      expect(entry.requests[0].authorization).toBe("Bearer test-key");
      expect(target.requests).toEqual([]);
    });
  }

  it("fails the run when the event stream is redirected", async () => {
    const target = await sink();
    const entry = await redirectingTo(302, target);
    const real = createOmnaraApi({
      apiKey: "test-key",
      orgId: ORG,
      projectId: PROJECT,
      baseUrl: entry.origin,
    });
    // Every other call goes to the fake; the event stream goes over HTTP.
    const fake = new FakeOmnara();
    fake.stream = (agentId, afterSequence, signal, onConnected) =>
      real.stream(agentId, afterSequence, signal, onConnected);
    const onError = vi.fn();
    const agent = new OmnaraAgent(
      {
        orgId: ORG,
        projectId: PROJECT,
        definition: { source: "version: v1" },
        user: { id: "u1", name: "Ada" },
        onError,
      },
      fake,
    );
    agent.threadId = "thread-1";
    agent.addMessage({ id: "u-0", role: "user", content: "hello" });
    const events: BaseEvent[] = [];

    // The run must end on its own: a stream that retried instead would never
    // end, and the test would time out.
    const outcome = await agent
      .runAgent({ tools: [], context: [] } as never, {
        onEvent: ({ event }) => void events.push(event),
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect(outcome).toBeUndefined();
    const runErrors = events.filter((e) => e.type === "RUN_ERROR") as {
      code?: string;
    }[];
    expect(runErrors.map((e) => e.code)).toEqual(["run_failed"]);
    expect(entry.requests).toHaveLength(1);
    expect(onError).toHaveBeenCalled();
    expectRefused(onError.mock.calls[0][0] as Error, entry.origin, 302);
    expect(target.requests).toEqual([]);
  });

  it("still sends a request that is not redirected", async () => {
    const target = await sink();
    const api = createOmnaraApi({
      apiKey: "test-key",
      orgId: ORG,
      projectId: PROJECT,
      baseUrl: target.origin,
    });

    const error = await failure(api.createConfig("name: probe\n", "yaml"));

    // The server's own 404 reaches the caller, not a redirect error.
    expect(error.message).not.toMatch(/redirect/i);
    expect(target.requests).toHaveLength(1);
    expect(target.requests[0].method).toBe("POST");
    expect(target.requests[0].authorization).toBe("Bearer test-key");
  });
});

describe("Omnara API on React Native", () => {
  const servers: TestServer[] = [];
  const realFetch = globalThis.fetch;

  afterEach(async () => {
    vi.unstubAllGlobals();
    await Promise.all(servers.splice(0).map(stopServer));
  });

  /**
   * React Native, with the global fetch replaced by one that does not follow
   * redirects (as over a native HTTP client with redirects turned off).
   */
  function stubReactNative() {
    vi.stubGlobal("navigator", { product: "ReactNative" });
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      realFetch(input, { ...init, redirect: "manual" }),
    );
  }

  /** An origin that answers 307 to `target`, and the target that records. */
  async function redirectToAnotherOrigin() {
    const target = await startServer((_req, res) => {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: "not_found", message: "x" } }));
    });
    const entry = await startServer((req, res) => {
      res.writeHead(307, { Location: `${target.origin}${req.url}` });
      res.end();
    });
    servers.push(target, entry);
    return { target, entry };
  }

  async function failure(call: Promise<unknown>): Promise<Error> {
    try {
      await call;
    } catch (error) {
      return error as Error;
    }
    throw new Error("expected the call to fail");
  }

  const refusedToSend = (origin: string) =>
    `Refused to send a request to ${origin}: this runtime's fetch ` +
    `(React Native, or the whatwg-fetch polyfill) follows redirects itself and would ` +
    `re-send the request's headers and body to a redirect target; configure a fetch ` +
    `that does not follow redirects and set fetchHonorsManualRedirect`;

  const refusal = (status: number, origin: string) =>
    `Refused a ${status} redirect from ${origin}: redirects are not followed; ` +
    `configure the final URL instead`;

  it("sends nothing without fetchHonorsManualRedirect", async () => {
    const { target, entry } = await redirectToAnotherOrigin();
    stubReactNative();
    const api = createOmnaraApi({
      apiKey: "test-key",
      orgId: ORG,
      projectId: PROJECT,
      baseUrl: entry.origin,
    });

    const error = await failure(api.createConfig("name: probe\n", "yaml"));

    expect(error).toBeInstanceOf(AGUIError);
    expect(error.message).toBe(refusedToSend(entry.origin));
    expect(entry.requests).toHaveLength(0);
    expect(target.requests).toHaveLength(0);
  });

  it("sends a call once with fetchHonorsManualRedirect", async () => {
    const { target, entry } = await redirectToAnotherOrigin();
    stubReactNative();
    const api = createOmnaraApi({
      apiKey: "test-key",
      orgId: ORG,
      projectId: PROJECT,
      baseUrl: entry.origin,
      fetchHonorsManualRedirect: true,
    });

    const error = await failure(api.createConfig("name: probe\n", "yaml"));

    expect(error).toBeInstanceOf(AGUIError);
    expect(error.message).toBe(refusal(307, entry.origin));
    expect(entry.requests).toHaveLength(1);
    expect(entry.requests[0].authorization).toBe("Bearer test-key");
    expect(target.requests).toHaveLength(0);
  });

  it("opens the event stream once with fetchHonorsManualRedirect", async () => {
    const { target, entry } = await redirectToAnotherOrigin();
    stubReactNative();
    const api = createOmnaraApi({
      apiKey: "test-key",
      orgId: ORG,
      projectId: PROJECT,
      baseUrl: entry.origin,
      fetchHonorsManualRedirect: true,
    });
    const controller = new AbortController();

    const error = await failure(
      (async () => {
        for await (const _frame of api.stream(
          "agt_x",
          0,
          controller.signal,
          () => {},
        )) {
          // Frames are not expected from a redirecting server.
        }
      })(),
    );
    controller.abort();

    expect(error.message).toBe(refusal(307, entry.origin));
    expect(entry.requests).toHaveLength(1);
    expect(entry.requests[0].url).toContain("/events/stream");
    expect(target.requests).toHaveLength(0);
  });

  it("OmnaraAgent passes fetchHonorsManualRedirect to its API client", async () => {
    const { target, entry } = await redirectToAnotherOrigin();
    stubReactNative();
    const onError = vi.fn();
    const agent = new OmnaraAgent({
      apiKey: "test-key",
      orgId: ORG,
      projectId: PROJECT,
      baseUrl: entry.origin,
      definition: { source: "version: v1" },
      user: { id: "u1", name: "Ada" },
      onError,
      fetchHonorsManualRedirect: true,
    });
    agent.threadId = "thread-1";
    agent.addMessage({ id: "u-0", role: "user", content: "hello" });

    await agent
      .runAgent({ tools: [], context: [] } as never)
      .catch(() => undefined);

    expect(entry.requests).toHaveLength(1);
    expect(target.requests).toHaveLength(0);
    expect(onError).toHaveBeenCalled();
    expect((onError.mock.calls[0][0] as Error).message).toBe(
      refusal(307, entry.origin),
    );
  });
});
