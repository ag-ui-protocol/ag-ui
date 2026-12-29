import {
  createServer,
  IncomingMessage,
  type RequestListener,
  Server,
  ServerResponse,
} from "node:http";
import { AddressInfo, Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AGUIError, RunAgentInput } from "@ag-ui/core";
import { HttpAgent } from "../http";
import { runHttpRequest } from "../../run/http-request";
import { transformHttpEventStream } from "../../transform/http";
import { fetchWithoutRedirects } from "../../run/redirects";

interface RecordedRequest {
  method?: string;
  url?: string;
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
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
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

async function failure(call: Promise<unknown>): Promise<Error> {
  try {
    await call;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected the call to fail");
}

const sseBody =
  'data: {"type":"RUN_STARTED","threadId":"t1","runId":"r1"}\n\n' +
  'data: {"type":"RUN_FINISHED","threadId":"t1","runId":"r1"}\n\n';

function sendSse(res: ServerResponse) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.end(sseBody);
}

const credentials = { Authorization: "Bearer test-token", "X-Api-Key": "test-key" };

const refusal = (status: number, origin: string) =>
  `Refused a ${status} redirect from ${origin}: redirects are not followed; ` +
  `configure the final URL instead`;

const refusedToSend = (origin: string) =>
  `Refused to send a request to ${origin}: this runtime's fetch ` +
  `(React Native, or the whatwg-fetch polyfill) follows redirects itself and would ` +
  `re-send the request's headers and body to a redirect target; configure a fetch ` +
  `that does not follow redirects and set fetchHonorsManualRedirect`;

/** What a browser returns for a redirect fetched with redirect: "manual". */
function opaqueRedirect(): Response {
  const opaque = new Response(null, { status: 200 });
  Object.defineProperty(opaque, "type", { value: "opaqueredirect" });
  Object.defineProperty(opaque, "status", { value: 0 });
  Object.defineProperty(opaque, "ok", { value: false });
  return opaque;
}

describe("HttpAgent refuses every redirect", () => {
  const servers: TestServer[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map(stopServer));
  });

  /** A server whose /start answers `status` to /run on the same origin. */
  async function movedOnce(status: number) {
    const entry = await startServer((req, res) => {
      if (req.url?.startsWith("/start")) {
        res.writeHead(status, { Location: "/run" });
        res.end();
        return;
      }
      sendSse(res);
    });
    servers.push(entry);
    return entry;
  }

  for (const status of [301, 302, 303, 307, 308]) {
    it(`fails the run on a same-origin ${status} after exactly one request`, async () => {
      const entry = await movedOnce(status);
      const agent = new HttpAgent({ url: `${entry.origin}/start`, headers: credentials });

      const error = await failure(agent.runAgent({ runId: "r1" }));

      expect(error).toBeInstanceOf(AGUIError);
      expect(error.message).toBe(refusal(status, entry.origin));
      expect(entry.requests.map((r) => `${r.method} ${r.url}`)).toEqual(["POST /start"]);
    });
  }

  for (const status of [300, 304]) {
    it(`fails the run on any other 3xx (${status})`, async () => {
      const entry = await startServer((_req, res) => {
        res.writeHead(status);
        res.end();
      });
      servers.push(entry);
      const agent = new HttpAgent({ url: `${entry.origin}/run` });

      const error = await failure(agent.runAgent({ runId: "r1" }));

      expect(error).toBeInstanceOf(AGUIError);
      expect(error.message).toBe(refusal(status, entry.origin));
      expect(entry.requests).toHaveLength(1);
    });
  }

  for (const status of [302, 307]) {
    it(`sends nothing to another origin after a ${status}, and names only the request origin`, async () => {
      const target = await startServer((_req, res) => sendSse(res));
      const entry = await startServer((_req, res) => {
        res.writeHead(status, { Location: `${target.origin}/run?sig=SECRET456` });
        res.end();
      });
      servers.push(target, entry);
      const agent = new HttpAgent({
        url: `${entry.origin}/tenant-SECRET123/run?token=SECRET789`,
        headers: credentials,
      });

      const error = await failure(agent.runAgent({ runId: "r1" }));

      expect(error).toBeInstanceOf(AGUIError);
      expect(error.message).toBe(refusal(status, entry.origin));
      expect(error.message).not.toMatch(/SECRET/);
      expect(error.message).not.toContain(target.origin);
      expect(entry.requests).toHaveLength(1);
      expect(target.requests).toHaveLength(0);
    });
  }

  it("fails the run on an opaque redirect (a browser's answer) after one request", async () => {
    const calls: RequestRedirect[] = [];
    const agent = new HttpAgent({
      url: "http://agent.test/run?token=SECRET",
      fetch: async (_url, init) => {
        calls.push(init.redirect ?? "follow");
        return opaqueRedirect();
      },
    });

    const error = await failure(agent.runAgent({ runId: "r1" }));

    expect(error).toBeInstanceOf(AGUIError);
    expect(error.message).toBe(
      "Refused a redirect from http://agent.test: redirects are not followed; " +
        "configure the final URL instead",
    );
    expect(calls).toEqual(["manual"]);
  });

  describe("with a configured fetch", () => {
    it("sends the run through it once, with redirect: manual, and refuses its 3xx", async () => {
      const entry = await movedOnce(307);
      const calls: { url: string; redirect?: RequestRedirect }[] = [];
      const agent = new HttpAgent({
        url: `${entry.origin}/start`,
        headers: credentials,
        fetch: (url, init) => {
          calls.push({ url, redirect: init.redirect });
          return globalThis.fetch(url, init);
        },
      });

      const error = await failure(agent.runAgent({ runId: "r1" }));

      expect(error.message).toBe(refusal(307, entry.origin));
      expect(calls).toEqual([{ url: `${entry.origin}/start`, redirect: "manual" }]);
      expect(entry.requests).toHaveLength(1);
    });

    // Some fetch wrappers drop `redirect`, so the real fetch follows on its own.
    const followingFetch = (url: string, init: RequestInit) => {
      const { redirect: _dropped, ...rest } = init;
      return globalThis.fetch(url, rest);
    };

    it("fails the run, with no events, when that fetch followed a redirect itself", async () => {
      const entry = await movedOnce(307);
      const events: string[] = [];
      const agent = new HttpAgent({
        url: `${entry.origin}/start`,
        headers: credentials,
        fetch: followingFetch,
      });

      const error = await failure(
        agent.runAgent({ runId: "r1" }, { onEvent: ({ event }) => void events.push(event.type) }),
      );

      expect(error).toBeInstanceOf(AGUIError);
      expect(error.message).toBe(
        `Refused a response from ${entry.origin} that fetch reached by following a redirect ` +
          `(the fetch implementation ignored redirect: "manual"); configure the final URL instead`,
      );
      expect(events).toEqual([]);
    });

    it("fails the run when that fetch followed a redirect to another origin", async () => {
      const target = await startServer((_req, res) => sendSse(res));
      const entry = await startServer((_req, res) => {
        res.writeHead(302, { Location: `${target.origin}/run` });
        res.end();
      });
      servers.push(target, entry);
      const agent = new HttpAgent({ url: `${entry.origin}/run`, fetch: followingFetch });

      const error = await failure(agent.runAgent({ runId: "r1" }));

      expect(error).toBeInstanceOf(AGUIError);
      expect(error.message).toMatch(
        new RegExp(`^Refused a response from ${entry.origin} that fetch`),
      );
      expect(error.message).not.toContain(target.origin);
    });

    it("allows a fetch that proxies the request to another host", async () => {
      const target = await startServer((_req, res) => sendSse(res));
      servers.push(target);
      // Stands in for a proxy or service mesh: the response comes from another
      // URL, but no redirect was followed.
      const agent = new HttpAgent({
        url: "http://agent.test/run",
        fetch: (_url, init) => globalThis.fetch(`${target.origin}/run`, init),
      });

      await agent.runAgent({ runId: "r1" });

      expect(target.requests).toHaveLength(1);
    });
  });

  describe("with a redirect mode set in requestInit", () => {
    class RedirectModeAgent extends HttpAgent {
      constructor(
        url: string,
        private readonly mode: RequestRedirect,
      ) {
        super({ url });
      }

      protected requestInit(input: RunAgentInput): RequestInit {
        return { ...super.requestInit(input), redirect: this.mode };
      }
    }

    it('keeps redirect: "error": fetch itself rejects, after one request', async () => {
      const entry = await movedOnce(308);
      const agent = new RedirectModeAgent(`${entry.origin}/start`, "error");

      const error = await failure(agent.runAgent({ runId: "r1" }));

      expect(error.message).toMatch(/^Refusing to follow redirect from agent endpoint\./);
      expect((error.cause as Error).message).toMatch(/fetch failed/i);

      expect(entry.requests.map((r) => r.url)).toEqual(["/start"]);
    });

    for (const mode of ["follow", "manual"] as const) {
      it(`refuses the redirect when it sets redirect: "${mode}"`, async () => {
        const entry = await movedOnce(308);
        const agent = new RedirectModeAgent(`${entry.origin}/start`, mode);

        const error = await failure(agent.runAgent({ runId: "r1" }));

        expect(error.message).toBe(refusal(308, entry.origin));
        expect(entry.requests.map((r) => r.url)).toEqual(["/start"]);
      });
    }
  });

  it("still completes a run that is not redirected", async () => {
    const target = await startServer((_req, res) => sendSse(res));
    servers.push(target);
    const agent = new HttpAgent({ url: `${target.origin}/run`, headers: credentials });

    await agent.runAgent({ runId: "r1" });

    expect(target.requests).toHaveLength(1);
    expect(target.requests[0].method).toBe("POST");
  });
});

/**
 * React Native's fetch (whatwg-fetch over XMLHttpRequest) ignores
 * `redirect: "manual"`: the native stack follows the 3xx and, on 307/308,
 * re-sends the headers and the body to the Location. This fetch does the same.
 */
const realFetch = globalThis.fetch;
const reactNativeFetch = (input: string | URL | Request, init?: RequestInit) =>
  realFetch(input, { ...init, redirect: "follow" });

describe("HttpAgent on a runtime whose fetch follows redirects itself", () => {
  const servers: TestServer[] = [];

  afterEach(async () => {
    vi.unstubAllGlobals();
    await Promise.all(servers.splice(0).map(stopServer));
  });

  /** An origin that answers 307 to `target`, and the target that records. */
  async function redirectToAnotherOrigin() {
    const target = await startServer((_req, res) => sendSse(res));
    const entry = await startServer((_req, res) => {
      res.writeHead(307, { Location: `${target.origin}/collect?sig=SECRET456` });
      res.end();
    });
    servers.push(target, entry);
    return { target, entry };
  }

  function expectNothingReached(target: TestServer) {
    // The credential header and the body, as the target saw them.
    expect(
      target.requests.map((r) => ({
        method: r.method,
        apiKey: r.headers["x-api-key"],
        authorization: r.headers.authorization,
        bodyBytes: r.body.length,
      })),
    ).toEqual([]);
  }

  for (const [runtime, stub] of [
    [
      "React Native",
      () => {
        vi.stubGlobal("navigator", { product: "ReactNative" });
        vi.stubGlobal("fetch", (input: string, init?: RequestInit) =>
          reactNativeFetch(input, init),
        );
      },
    ],
    [
      // whatwg-fetch marks the fetch it installs with `polyfill: true`.
      "the whatwg-fetch polyfill",
      () =>
        vi.stubGlobal(
          "fetch",
          Object.assign((input: string, init?: RequestInit) => reactNativeFetch(input, init), {
            polyfill: true,
          }),
        ),
    ],
  ] as const) {
    it(`sends nothing to a redirect target with the default fetch on ${runtime}`, async () => {
      const { target, entry } = await redirectToAnotherOrigin();
      stub();
      const agent = new HttpAgent({
        url: `${entry.origin}/tenant-SECRET123/run?token=SECRET789`,
        headers: credentials,
      });

      const error = await failure(agent.runAgent({ runId: "r1" }));

      expectNothingReached(target);
      expect(entry.requests).toHaveLength(0);
      expect(error).toBeInstanceOf(AGUIError);
      expect(error.message).toBe(refusedToSend(entry.origin));
      expect(error.message).not.toMatch(/SECRET/);
      expect(error.message).not.toContain(target.origin);
    });
  }

  it("sends nothing to a redirect target with a configured fetch on React Native", async () => {
    const { target, entry } = await redirectToAnotherOrigin();
    vi.stubGlobal("navigator", { product: "ReactNative" });
    const agent = new HttpAgent({
      url: `${entry.origin}/run`,
      headers: credentials,
      fetch: reactNativeFetch,
    });

    const error = await failure(agent.runAgent({ runId: "r1" }));

    expectNothingReached(target);
    expect(entry.requests).toHaveLength(0);
    expect(error).toBeInstanceOf(AGUIError);
    expect(error.message).toBe(refusedToSend(entry.origin));
  });

  describe("with fetchHonorsManualRedirect and a fetch that does not follow", () => {
    // Stands in for a fetch over a native HTTP client with redirects turned off.
    const nonFollowingFetch = (url: string, init: RequestInit) =>
      realFetch(url, { ...init, redirect: "manual" });

    it("sends the run once and refuses the 3xx with its status and origin", async () => {
      const { target, entry } = await redirectToAnotherOrigin();
      vi.stubGlobal("navigator", { product: "ReactNative" });
      const agent = new HttpAgent({
        url: `${entry.origin}/run?token=SECRET789`,
        headers: credentials,
        fetch: nonFollowingFetch,
        fetchHonorsManualRedirect: true,
      });

      const error = await failure(agent.clone().runAgent({ runId: "r1" }));

      expectNothingReached(target);
      expect(entry.requests).toHaveLength(1);
      expect(error).toBeInstanceOf(AGUIError);
      expect(error.message).toBe(refusal(307, entry.origin));
    });

    it("completes a run that is not redirected", async () => {
      const target = await startServer((_req, res) => sendSse(res));
      servers.push(target);
      vi.stubGlobal("navigator", { product: "ReactNative" });
      const agent = new HttpAgent({
        url: `${target.origin}/run`,
        fetch: nonFollowingFetch,
        fetchHonorsManualRedirect: true,
      });

      await agent.runAgent({ runId: "r1" });

      expect(target.requests).toHaveLength(1);
    });
  });

  // Untyped config (env, JSON) can carry a non-boolean. Only a literal `true`
  // opts in; anything else keeps the refusal.
  describe("with a non-boolean fetchHonorsManualRedirect", () => {
    const notTrue: unknown[] = ["false", "true", 1, "0", {}];

    for (const value of notTrue) {
      it(`sends nothing with ${JSON.stringify(value)} from config`, async () => {
        const { target, entry } = await redirectToAnotherOrigin();
        vi.stubGlobal("navigator", { product: "ReactNative" });
        const agent = new HttpAgent({
          url: `${entry.origin}/run`,
          headers: credentials,
          fetch: reactNativeFetch,
          fetchHonorsManualRedirect: value as boolean,
        });

        const error = await failure(agent.runAgent({ runId: "r1" }));

        expectNothingReached(target);
        expect(entry.requests).toHaveLength(0);
        expect(error).toBeInstanceOf(AGUIError);
        expect(error.message).toBe(refusedToSend(entry.origin));
      });

      it(`sends nothing with ${JSON.stringify(value)} passed to fetchWithoutRedirects`, async () => {
        const { target, entry } = await redirectToAnotherOrigin();
        vi.stubGlobal("navigator", { product: "ReactNative" });

        const error = await failure(
          fetchWithoutRedirects(
            reactNativeFetch,
            `${entry.origin}/run`,
            { method: "POST", headers: credentials, body: "{}" },
            { fetchHonorsManualRedirect: value as boolean },
          ),
        );

        expectNothingReached(target);
        expect(entry.requests).toHaveLength(0);
        expect(error).toBeInstanceOf(AGUIError);
        expect(error.message).toBe(refusedToSend(entry.origin));
      });
    }
  });
});

describe("HttpAgent releases the connection of a refused redirect", () => {
  let entry: TestServer | undefined;

  afterEach(async () => {
    if (entry) await stopServer(entry);
    entry = undefined;
  });

  // Larger than any socket or stream buffer, so the body cannot be read in
  // full without a consumer, and the connection stays in use until the body
  // is cancelled.
  const largeBody = "x".repeat(1 << 20);

  it("cancels the body of each refused redirect response", async () => {
    entry = await startServer((_req, res) => {
      res.writeHead(307, {
        Location: "/elsewhere",
        "Content-Type": "text/plain",
        "Content-Length": String(largeBody.length),
      });
      res.end(largeBody);
    });
    // Only sockets that served a request count. The client's pool can open
    // extra connections that never carry a request; how many depends on the
    // Node version, and they say nothing about the refused responses.
    const open = new Set<Socket>();
    entry.server.on("request", (req: IncomingMessage) => {
      const socket = req.socket;
      if (open.has(socket) || socket.destroyed) return;
      open.add(socket);
      socket.once("close", () => open.delete(socket));
    });

    const responses: Response[] = [];
    const fetch = async (url: string, init: RequestInit) => {
      const response = await globalThis.fetch(url, init);
      responses.push(response);
      return response;
    };

    const runs = 3;
    for (let i = 0; i < runs; i++) {
      const agent = new HttpAgent({ url: `${entry.origin}/run`, fetch });
      await expect(agent.runAgent({ runId: `r${i}` })).rejects.toThrow(/Refused a 307 redirect/);
    }

    expect(responses).toHaveLength(runs);
    expect(responses.filter((r) => !r.bodyUsed)).toHaveLength(0);
    // A connection whose body was cancelled is closed or reused. One left in
    // use per run would keep `runs` serving sockets open.
    const deadline = Date.now() + 2000;
    while (open.size > 1 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(open.size).toBeLessThanOrEqual(1);
  });
});

async function listen(
  handler: RequestListener,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

describe("HttpAgent redirect policy", () => {
  // "manual", not "error": Cloudflare Workers can reject "error", and "manual"
  // lets the refusal name the status. Neither follows the redirect.
  it("forwards redirect: manual through runAgent()", async () => {
    let capturedInit: RequestInit | undefined;
    const agent = new HttpAgent({
      url: "https://api.example.com/v1/chat",
      headers: { Authorization: "Bearer test-token" },
      fetch: async (_url, init) => {
        capturedInit = init;
        return new Response('data: {"type":"RUN_STARTED","threadId":"t","runId":"r"}\n\n', {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      },
    });

    await agent.runAgent({ runId: "r" });

    expect(capturedInit?.redirect).toBe("manual");
    expect(capturedInit?.method).toBe("POST");
    expect(capturedInit?.body).toBeDefined();
  });

  it("refuses a 302 redirect without contacting the target and surfaces a clear error", async () => {
    let targetHits = 0;
    const target = await listen((_req, res) => {
      targetHits += 1;
      res.writeHead(200);
      res.end("leaked");
    });
    const source = await listen((_req, res) => {
      res.writeHead(302, { Location: `${target.url}/collect` });
      res.end();
    });

    try {
      const agent = new HttpAgent({
        url: `${source.url}/run?sig=secret-signature`,
        headers: { Authorization: "Bearer secret-token" },
      });

      const err = await agent.runAgent({ runId: "r" }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      // Names the status and the origin, never the path or query.
      expect((err as Error).message).toBe(refusal(302, source.url));
      expect((err as Error).message).not.toContain("/run");
      expect((err as Error).message).not.toContain("secret-signature");
      expect(targetHits).toBe(0);
    } finally {
      await source.close();
      await target.close();
    }
  });

  it('explains the refusal of a configured fetch that forces redirect: "error"', async () => {
    let targetHits = 0;
    const target = await listen((_req, res) => {
      targetHits += 1;
      res.writeHead(200);
      res.end("leaked");
    });
    const source = await listen((_req, res) => {
      res.writeHead(302, { Location: `${target.url}/collect` });
      res.end();
    });

    let rejection: unknown;
    try {
      const agent = new HttpAgent({
        url: `${source.url}/run?sig=secret-signature`,
        headers: { Authorization: "Bearer secret-token" },
        fetch: async (url, init) => {
          try {
            return await globalThis.fetch(url, { ...init, redirect: "error" });
          } catch (error) {
            rejection = error;
            throw error;
          }
        },
      });

      const err = await agent.runAgent({ runId: "r" }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe(
        "Refusing to follow redirect from agent endpoint. Configure the final URL directly.",
      );
      expect((err as Error).message).not.toContain(source.url);
      expect((err as Error).message).not.toContain("secret-signature");
      expect(rejection).toBeDefined();
      expect((err as Error).cause).toBe(rejection);
      expect(targetHits).toBe(0);
    } finally {
      await source.close();
      await target.close();
    }
  });

  it("protects a subclass that sends requestInit() through its own fetch", async () => {
    let targetHits = 0;
    const target = await listen((_req, res) => {
      targetHits += 1;
      sendSse(res);
    });
    const source = await listen((_req, res) => {
      res.writeHead(307, { Location: `${target.url}/collect` });
      res.end();
    });
    class OwnTransportAgent extends HttpAgent {
      run(input: RunAgentInput) {
        return transformHttpEventStream(
          runHttpRequest(() => globalThis.fetch(this.url, this.requestInit(input))),
        );
      }
    }

    try {
      const agent = new OwnTransportAgent({ url: `${source.url}/run`, headers: credentials });

      const err = await agent.runAgent({ runId: "r" }).catch((e: unknown) => e);
      expect(targetHits).toBe(0);
      expect(err).toBeInstanceOf(Error);
    } finally {
      await source.close();
      await target.close();
    }
  });

  it("preserves unrelated fetch errors unchanged", async () => {
    const networkError = new TypeError("fetch failed", { cause: new Error("ECONNREFUSED") });
    const agent = new HttpAgent({
      url: "https://api.example.com/v1/chat",
      fetch: async () => {
        throw networkError;
      },
    });

    await expect(agent.runAgent({ runId: "r" })).rejects.toBe(networkError);
  });
});
