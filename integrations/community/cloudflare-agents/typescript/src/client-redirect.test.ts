import {
  createServer,
  IncomingMessage,
  Server,
  ServerResponse,
} from "node:http";
import { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AGUIError } from "@ag-ui/core";
import { CloudflareAgentsHttpAgent } from "./client";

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

function sendSse(res: ServerResponse) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.end(
    'data: {"type":"RUN_STARTED","threadId":"t1","runId":"r1"}\n\n' +
      'data: {"type":"RUN_FINISHED","threadId":"t1","runId":"r1"}\n\n',
  );
}

async function failure(call: Promise<unknown>): Promise<Error> {
  try {
    await call;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected the call to fail");
}

const credentials = {
  Authorization: "Bearer test-token",
  "X-Api-Key": "test-key",
};

const refusal = (status: number, origin: string) =>
  `Refused a ${status} redirect from ${origin}: redirects are not followed; ` +
  `configure the final URL instead`;

describe("CloudflareAgentsHttpAgent refuses every redirect", () => {
  const servers: TestServer[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map(stopServer));
  });

  for (const status of [301, 302, 303, 307, 308]) {
    it(`fails the run on a same-origin ${status} after exactly one request`, async () => {
      const entry = await startServer((req, res) => {
        if (!req.url?.startsWith("/moved")) {
          res.writeHead(status, { Location: `/moved${req.url}` });
          res.end();
          return;
        }
        sendSse(res);
      });
      servers.push(entry);
      const agent = new CloudflareAgentsHttpAgent({
        url: `${entry.origin}/agents/assistant`,
        headers: credentials,
        threadId: "t1",
      });

      const error = await failure(agent.runAgent({ runId: "r1" }));

      expect(error).toBeInstanceOf(AGUIError);
      expect(error.message).toBe(refusal(status, entry.origin));
      expect(entry.requests).toHaveLength(1);
      expect(entry.requests[0].method).toBe("POST");
    });
  }

  it("sends nothing to another origin", async () => {
    const target = await startServer((_req, res) => sendSse(res));
    const entry = await startServer((_req, res) => {
      res.writeHead(307, { Location: `${target.origin}/agents/assistant/t1` });
      res.end();
    });
    servers.push(target, entry);
    const agent = new CloudflareAgentsHttpAgent({
      url: `${entry.origin}/agents/assistant`,
      headers: credentials,
      threadId: "t1",
    });

    const error = await failure(agent.runAgent({ runId: "r1" }));

    expect(error.message).toBe(refusal(307, entry.origin));
    expect(target.requests).toHaveLength(0);
  });

  it("sends the run once through the configured fetch, with redirect: manual", async () => {
    const entry = await startServer((_req, res) => {
      res.writeHead(308, { Location: "/elsewhere" });
      res.end();
    });
    servers.push(entry);
    const calls: { url: string; redirect?: RequestInit["redirect"] }[] = [];
    const agent = new CloudflareAgentsHttpAgent({
      url: `${entry.origin}/agents/assistant`,
      threadId: "t1",
      fetch: (url: string, init: RequestInit) => {
        calls.push({ url, redirect: init.redirect });
        return globalThis.fetch(url, init);
      },
    });

    const error = await failure(agent.runAgent({ runId: "r1" }));

    expect(error.message).toBe(refusal(308, entry.origin));
    expect(calls).toHaveLength(1);
    expect(calls[0].redirect).toBe("manual");
  });

  it("still completes a run that is not redirected", async () => {
    const entry = await startServer((_req, res) => sendSse(res));
    servers.push(entry);
    const agent = new CloudflareAgentsHttpAgent({
      url: `${entry.origin}/agents/assistant`,
      headers: credentials,
      threadId: "t1",
    });

    await agent.runAgent({ runId: "r1" });

    expect(entry.requests).toHaveLength(1);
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

describe("CloudflareAgentsHttpAgent on React Native", () => {
  const servers: TestServer[] = [];

  afterEach(async () => {
    vi.unstubAllGlobals();
    await Promise.all(servers.splice(0).map(stopServer));
  });

  /** An origin that answers 307 to `target`, and the target that records. */
  async function redirectToAnotherOrigin() {
    const target = await startServer((_req, res) => sendSse(res));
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
    const agent = new CloudflareAgentsHttpAgent({
      url: `${entry.origin}/agents/assistant`,
      headers: credentials,
      threadId: "t1",
    });

    const error = await failure(agent.runAgent({ runId: "r1" }));

    expect(error).toBeInstanceOf(AGUIError);
    expect(error.message).toBe(refusedToSend(entry.origin));
    expect(entry.requests).toHaveLength(0);
    expect(target.requests).toHaveLength(0);
  });

  it("sends the run once with fetchHonorsManualRedirect and a fetch that does not follow", async () => {
    const { target, entry } = await redirectToAnotherOrigin();
    vi.stubGlobal("navigator", { product: "ReactNative" });
    vi.stubGlobal("fetch", reactNativeFetch);
    const agent = new CloudflareAgentsHttpAgent({
      url: `${entry.origin}/agents/assistant`,
      headers: credentials,
      threadId: "t1",
      fetch: nonFollowingFetch,
      fetchHonorsManualRedirect: true,
    });

    // A clone keeps the opt-in (HttpAgent.clone copies it).
    const error = await failure(agent.clone().runAgent({ runId: "r1" }));

    expect(error).toBeInstanceOf(AGUIError);
    expect(error.message).toBe(refusal(307, entry.origin));
    expect(entry.requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      "POST /agents/assistant/t1",
    ]);
    expect(target.requests).toHaveLength(0);
  });

  it("completes a run that is not redirected with the opt-in", async () => {
    const entry = await startServer((_req, res) => sendSse(res));
    servers.push(entry);
    vi.stubGlobal("navigator", { product: "ReactNative" });
    const agent = new CloudflareAgentsHttpAgent({
      url: `${entry.origin}/agents/assistant`,
      threadId: "t1",
      fetch: nonFollowingFetch,
      fetchHonorsManualRedirect: true,
    });

    await agent.runAgent({ runId: "r1" });

    expect(entry.requests).toHaveLength(1);
  });
});
