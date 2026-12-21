import {
  createServer,
  IncomingMessage,
  Server,
  ServerResponse,
} from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AGUIError } from "@ag-ui/core";
import { ADKAgent } from "../index";

interface TestServer {
  server: Server;
  origin: string;
  requests: {
    method?: string;
    url?: string;
    headers: IncomingMessage["headers"];
  }[];
}

function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<TestServer> {
  const requests: TestServer["requests"] = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers });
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
      resolve({ server, origin: `http://127.0.0.1:${address.port}`, requests });
    });
  });
}

function stopServer(s: TestServer): Promise<void> {
  return new Promise((resolve) => {
    s.server.closeAllConnections?.();
    s.server.close(() => resolve());
  });
}

function sendCapabilities(res: ServerResponse) {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ identity: { type: "adk" } }));
}

async function failure(call: Promise<unknown>): Promise<Error> {
  try {
    await call;
  } catch (error) {
    if (error instanceof Error) return error;
    throw new Error(`expected an Error, got ${String(error)}`);
  }
  throw new Error("expected the call to fail");
}

const refusal = (status: number, origin: string) =>
  `Refused a ${status} redirect from ${origin}: redirects are not followed; ` +
  `configure the final URL instead`;

describe("ADKAgent capability discovery refuses every redirect", () => {
  const servers: TestServer[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(servers.splice(0).map(stopServer));
  });

  for (const status of [301, 302, 303, 307, 308]) {
    it(`fails on a same-origin ${status} after exactly one request`, async () => {
      const entry = await startServer((req, res) => {
        if (req.url === "/agent/capabilities") {
          res.writeHead(status, { Location: "/v2/agent/capabilities" });
          res.end();
          return;
        }
        sendCapabilities(res);
      });
      servers.push(entry);
      const agent = new ADKAgent({
        url: `${entry.origin}/agent`,
        headers: { "X-Api-Key": "test-key" },
      });

      const error = await failure(agent.getCapabilities());

      expect(error).toBeInstanceOf(AGUIError);
      expect(error.message).toBe(refusal(status, entry.origin));
      expect(entry.requests.map((r) => r.url)).toEqual(["/agent/capabilities"]);
    });
  }

  it("sends nothing to another origin", async () => {
    const target = await startServer((_req, res) => sendCapabilities(res));
    const entry = await startServer((_req, res) => {
      res.writeHead(302, { Location: `${target.origin}/agent/capabilities` });
      res.end();
    });
    servers.push(target, entry);
    const agent = new ADKAgent({
      url: `${entry.origin}/agent`,
      headers: { "X-Api-Key": "test-key" },
    });

    const error = await failure(agent.getCapabilities());

    expect(error.message).toBe(refusal(302, entry.origin));
    expect(target.requests).toHaveLength(0);
  });

  it("sends the request once through the global fetch, with redirect: manual", async () => {
    const entry = await startServer((_req, res) => {
      res.writeHead(307, { Location: "/v2/agent/capabilities" });
      res.end();
    });
    servers.push(entry);
    const globalFetch = vi.spyOn(globalThis, "fetch");
    const agent = new ADKAgent({ url: `${entry.origin}/agent` });

    const error = await failure(agent.getCapabilities());

    expect(error.message).toBe(refusal(307, entry.origin));
    expect(
      globalFetch.mock.calls.map(([url, init]) => ({
        url,
        redirect: init?.redirect,
      })),
    ).toEqual([
      { url: `${entry.origin}/agent/capabilities`, redirect: "manual" },
    ]);
  });

  it("leaves the configured fetch to the run", async () => {
    const entry = await startServer((_req, res) => sendCapabilities(res));
    servers.push(entry);
    const configuredCalls: string[] = [];
    const agent = new ADKAgent({
      url: `${entry.origin}/agent`,
      fetch: (url: string, init: RequestInit) => {
        configuredCalls.push(url);
        return globalThis.fetch(url, init);
      },
    });

    await expect(agent.getCapabilities()).resolves.toEqual({
      identity: { type: "adk" },
    });
    expect(configuredCalls).toEqual([]);
    expect(entry.requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      "GET /agent/capabilities",
    ]);
  });

  it("still reads capabilities that are not redirected", async () => {
    const entry = await startServer((_req, res) => sendCapabilities(res));
    servers.push(entry);
    const agent = new ADKAgent({ url: `${entry.origin}/agent` });

    await expect(agent.getCapabilities()).resolves.toEqual({
      identity: { type: "adk" },
    });
  });
});

/**
 * React Native's fetch (whatwg-fetch over XMLHttpRequest) ignores
 * `redirect: "manual"` and follows the 3xx itself. The client refuses to send
 * on such a runtime unless the caller opts in with
 * `fetchHonorsManualRedirect` and a fetch that does not follow.
 */
const realFetch = globalThis.fetch;
const reactNativeFetch = (input: string, init?: RequestInit) =>
  realFetch(input, { ...init, redirect: "follow" });
// Stands in for a fetch over a native HTTP client with redirects turned off.
const nonFollowingFetch = (url: string, init: RequestInit) =>
  realFetch(url, { ...init, redirect: "manual" });

const refusedToSend = (origin: string) =>
  `Refused to send a request to ${origin}: this runtime's fetch ` +
  `(React Native, or the whatwg-fetch polyfill) follows redirects itself and would ` +
  `re-send the request's headers and body to a redirect target; configure a fetch ` +
  `that does not follow redirects and set fetchHonorsManualRedirect`;

describe("ADKAgent capability discovery on React Native", () => {
  const servers: TestServer[] = [];

  afterEach(async () => {
    vi.unstubAllGlobals();
    await Promise.all(servers.splice(0).map(stopServer));
  });

  /** An origin that answers 307 to `target`, and the target that records. */
  async function redirectToAnotherOrigin() {
    const target = await startServer((_req, res) => sendCapabilities(res));
    const entry = await startServer((req, res) => {
      res.writeHead(307, { Location: `${target.origin}${req.url}` });
      res.end();
    });
    servers.push(target, entry);
    return { target, entry };
  }

  it("sends nothing without fetchHonorsManualRedirect", async () => {
    const { target, entry } = await redirectToAnotherOrigin();
    vi.stubGlobal("navigator", { product: "ReactNative" });
    vi.stubGlobal("fetch", reactNativeFetch);
    const agent = new ADKAgent({
      url: `${entry.origin}/agent`,
      headers: { "X-Api-Key": "test-key" },
      fetch: nonFollowingFetch,
    });

    const error = await failure(agent.getCapabilities());

    expect(error).toBeInstanceOf(AGUIError);
    expect(error.message).toBe(refusedToSend(entry.origin));
    expect(entry.requests).toHaveLength(0);
    expect(target.requests).toHaveLength(0);
  });

  it("sends the request once through the configured fetch with fetchHonorsManualRedirect", async () => {
    const { target, entry } = await redirectToAnotherOrigin();
    vi.stubGlobal("navigator", { product: "ReactNative" });
    // The global fetch follows redirects; the opt-in does not cover it.
    vi.stubGlobal("fetch", reactNativeFetch);
    const agent = new ADKAgent({
      url: `${entry.origin}/agent`,
      headers: { "X-Api-Key": "test-key" },
      fetch: nonFollowingFetch,
      fetchHonorsManualRedirect: true,
    });

    const error = await failure(agent.getCapabilities());

    expect(error).toBeInstanceOf(AGUIError);
    expect(error.message).toBe(refusal(307, entry.origin));
    expect(entry.requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      "GET /agent/capabilities",
    ]);
    expect(target.requests).toHaveLength(0);
  });

  // Untyped config (env, JSON) can carry a non-boolean. Only a literal `true`
  // opts in; anything else keeps the refusal.
  for (const value of ["false", 1] as unknown[]) {
    it(`sends nothing with fetchHonorsManualRedirect ${JSON.stringify(value)}`, async () => {
      const { target, entry } = await redirectToAnotherOrigin();
      vi.stubGlobal("navigator", { product: "ReactNative" });
      vi.stubGlobal("fetch", reactNativeFetch);
      const agent = new ADKAgent({
        url: `${entry.origin}/agent`,
        headers: { "X-Api-Key": "test-key" },
        fetch: reactNativeFetch,
        fetchHonorsManualRedirect: value as boolean,
      });

      const error = await failure(agent.getCapabilities());

      expect(error).toBeInstanceOf(AGUIError);
      expect(error.message).toBe(refusedToSend(entry.origin));
      expect(entry.requests).toHaveLength(0);
      expect(target.requests).toHaveLength(0);
    });

    it(`sends nothing with fetchHonorsManualRedirect ${JSON.stringify(value)} set after construction`, async () => {
      const { target, entry } = await redirectToAnotherOrigin();
      vi.stubGlobal("navigator", { product: "ReactNative" });
      vi.stubGlobal("fetch", reactNativeFetch);
      const agent = new ADKAgent({
        url: `${entry.origin}/agent`,
        headers: { "X-Api-Key": "test-key" },
        fetch: reactNativeFetch,
      });
      agent.fetchHonorsManualRedirect = value as boolean;

      const error = await failure(agent.getCapabilities());

      expect(error).toBeInstanceOf(AGUIError);
      expect(error.message).toBe(refusedToSend(entry.origin));
      expect(entry.requests).toHaveLength(0);
      expect(target.requests).toHaveLength(0);
    });
  }

  it("reads capabilities that are not redirected with the opt-in", async () => {
    const entry = await startServer((_req, res) => sendCapabilities(res));
    servers.push(entry);
    vi.stubGlobal("navigator", { product: "ReactNative" });
    const agent = new ADKAgent({
      url: `${entry.origin}/agent`,
      fetch: nonFollowingFetch,
      fetchHonorsManualRedirect: true,
    });

    await expect(agent.getCapabilities()).resolves.toEqual({
      identity: { type: "adk" },
    });
    expect(entry.requests).toHaveLength(1);
  });
});
