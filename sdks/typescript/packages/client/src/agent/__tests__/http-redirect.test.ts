import { createServer, IncomingMessage, Server, ServerResponse } from "node:http";
import { AddressInfo, Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGUIError } from "@ag-ui/core";
import { HttpAgent } from "../http";

interface RecordedRequest {
  method?: string;
  url?: string;
  headers: IncomingMessage["headers"];
  body: string;
}

interface TestServer {
  server: Server;
  /** The same server on ::1, when started with `localhost`. */
  ipv6?: Server;
  origin: string;
  requests: RecordedRequest[];
}

function startServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void,
  options: { localhost?: boolean } = {},
): Promise<TestServer> {
  const requests: RecordedRequest[] = [];
  const listener = (req: IncomingMessage, res: ServerResponse) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      handler(req, res, body);
    });
  };
  const server = createServer(listener);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      const origin = `http://127.0.0.1:${port}`;
      if (!options.localhost) {
        resolve({ server, origin, requests });
        return;
      }
      // Also on ::1 with the same port where it can, so the server answers as
      // localhost too. Each address is bound on its own: a server on every
      // address could share its port with another test's 127.0.0.1 server.
      const ipv6 = createServer(listener);
      ipv6.once("error", () => resolve({ server, origin, requests }));
      ipv6.listen(port, "::1", () => resolve({ server, ipv6, origin, requests }));
    });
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

async function stopServer(s: TestServer | undefined): Promise<void> {
  if (!s) return;
  const servers = s.ipv6 ? [s.server, s.ipv6] : [s.server];
  await Promise.all(
    servers.map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        }),
    ),
  );
}

const sseBody =
  'data: {"type":"RUN_STARTED","threadId":"t1","runId":"r1"}\n\n' +
  'data: {"type":"RUN_FINISHED","threadId":"t1","runId":"r1"}\n\n';

function sendSse(res: ServerResponse) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.end(sseBody);
}

const credentials = { Authorization: "Bearer test-token", "X-Api-Key": "test-key" };

describe("HttpAgent redirect handling", () => {
  let target: TestServer | undefined;
  let entry: TestServer | undefined;

  beforeEach(async () => {
    target = await startServer((_req, res) => sendSse(res));
  });

  afterEach(async () => {
    await stopServer(entry);
    await stopServer(target);
    entry = undefined;
    target = undefined;
  });

  for (const status of [301, 302, 303, 307, 308]) {
    it(`fails the run and sends nothing after a ${status} to another origin`, async () => {
      entry = await startServer((_req, res) => {
        res.writeHead(status, { Location: `${target!.origin}/run` });
        res.end();
      });

      const agent = new HttpAgent({ url: `${entry.origin}/run`, headers: credentials });

      const run = agent.runAgent({ runId: "r1" });
      await expect(run).rejects.toThrow(/cross-origin redirect/i);
      await expect(run).rejects.toThrow(entry.origin);
      await expect(run).rejects.toThrow(target!.origin);

      expect(entry.requests).toHaveLength(1);
      expect(entry.requests[0].headers.authorization).toBe("Bearer test-token");
      expect(target!.requests).toHaveLength(0);
    });
  }

  for (const status of [301, 302, 303]) {
    it(`follows a same-origin ${status} after the run POST with a GET and no body`, async () => {
      entry = await startServer((req, res) => {
        if (req.url === "/start") {
          res.writeHead(status, { Location: "/run" });
          res.end();
          return;
        }
        sendSse(res);
      });

      const agent = new HttpAgent({ url: `${entry.origin}/start`, headers: credentials });
      await agent.runAgent({ runId: "r1" });

      expect(entry.requests.map((r) => `${r.method} ${r.url}`)).toEqual([
        "POST /start",
        "GET /run",
      ]);
      expect(JSON.parse(entry.requests[0].body).runId).toBe("r1");
      const followed = entry.requests[1];
      expect(followed.body).toBe("");
      expect(followed.headers["content-type"]).toBeUndefined();
      expect(followed.headers["content-length"]).toBeUndefined();
      expect(followed.headers.authorization).toBe("Bearer test-token");
      expect(followed.headers["x-api-key"]).toBe("test-key");
    });
  }

  for (const status of [307, 308]) {
    it(`follows a same-origin ${status} and re-sends the run with its headers`, async () => {
      entry = await startServer((req, res) => {
        if (req.url === "/start") {
          res.writeHead(status, { Location: "/run" });
          res.end();
          return;
        }
        sendSse(res);
      });

      const agent = new HttpAgent({ url: `${entry.origin}/start`, headers: credentials });
      await agent.runAgent({ runId: "r1" });

      expect(entry.requests.map((r) => `${r.method} ${r.url}`)).toEqual([
        "POST /start",
        "POST /run",
      ]);
      const followed = entry.requests[1];
      expect(followed.headers.authorization).toBe("Bearer test-token");
      expect(followed.headers["x-api-key"]).toBe("test-key");
      expect(followed.body).toBe(entry.requests[0].body);
      expect(JSON.parse(followed.body).runId).toBe("r1");
    });
  }

  it("fails cleanly on a same-origin redirect loop after 5 hops", async () => {
    entry = await startServer((req, res) => {
      res.writeHead(307, { Location: `/loop-${entry!.requests.length}` });
      res.end();
    });

    const agent = new HttpAgent({ url: `${entry.origin}/run`, headers: credentials });

    await expect(agent.runAgent({ runId: "r1" })).rejects.toThrow(/too many redirects/i);
    // The original request plus at most 5 followed hops.
    expect(entry.requests).toHaveLength(6);
  });

  describe("with a fetch that does not honor redirect: manual", () => {
    // Wraps the real fetch but drops `redirect`, as some custom fetch
    // implementations and wrappers do; the real fetch then follows redirects.
    const followingFetch = (url: string, init: RequestInit) => {
      const { redirect: _dropped, ...rest } = init;
      return globalThis.fetch(url, rest);
    };

    for (const status of [302, 307]) {
      it(`fails the run and returns no data after a ${status} to another origin`, async () => {
        entry = await startServer((_req, res) => {
          res.writeHead(status, { Location: `${target!.origin}/run` });
          res.end();
        });
        const events: string[] = [];
        const agent = new HttpAgent({
          url: `${entry.origin}/run`,
          headers: credentials,
          fetch: followingFetch,
        });

        const run = agent.runAgent(
          { runId: "r1" },
          {
            onEvent: ({ event }) => {
              events.push(event.type);
            },
          },
        );
        await expect(run).rejects.toThrow(/cross-origin redirect/i);
        await expect(run).rejects.toThrow(target!.origin);
        expect(events).toEqual([]);
      });
    }

    it("fails the run when fetch followed a same-origin redirect itself", async () => {
      entry = await startServer((req, res) => {
        if (req.url === "/start") {
          res.writeHead(307, { Location: "/run" });
          res.end();
          return;
        }
        sendSse(res);
      });
      const agent = new HttpAgent({
        url: `${entry.origin}/start`,
        headers: credentials,
        fetch: followingFetch,
      });

      await expect(agent.runAgent({ runId: "r1" })).rejects.toThrow(/ignored redirect: "manual"/);
    });
  });

  it("still completes a run when the server does not redirect", async () => {
    const agent = new HttpAgent({ url: `${target!.origin}/run`, headers: credentials });

    await agent.runAgent({ runId: "r1" });

    expect(target!.requests).toHaveLength(1);
    expect(target!.requests[0].method).toBe("POST");
  });
});

describe("HttpAgent redirect connection release", () => {
  let entry: TestServer | undefined;

  afterEach(async () => {
    await stopServer(entry);
    entry = undefined;
  });

  // Larger than any socket or stream buffer, so the body cannot be read in
  // full without a consumer, and the connection stays in use until it is
  // cancelled.
  const largeBody = "x".repeat(1 << 20);

  function trackOpenSockets(server: Server): Set<Socket> {
    const open = new Set<Socket>();
    server.on("connection", (socket: Socket) => {
      open.add(socket);
      socket.on("close", () => open.delete(socket));
    });
    return open;
  }

  async function waitForOpenSocketsAtMost(open: Set<Socket>, limit: number): Promise<number> {
    const deadline = Date.now() + 2000;
    while (open.size > limit && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return open.size;
  }

  const cases: { name: string; location: (path: string) => string; error: RegExp }[] = [
    {
      name: "a refused cross-origin redirect",
      location: () => "http://other.test/run",
      error: /cross-origin redirect/i,
    },
    {
      name: "too many same-origin redirects",
      location: (path) => `${path}x`,
      error: /too many redirects/i,
    },
  ];

  for (const { name, location, error } of cases) {
    it(`releases the connection of each redirect response after ${name}`, async () => {
      entry = await startServer((req, res) => {
        res.writeHead(307, {
          Location: location(req.url ?? "/"),
          "Content-Type": "text/plain",
          "Content-Length": String(largeBody.length),
        });
        res.end(largeBody);
      });
      const open = trackOpenSockets(entry.server);

      // Real fetch to the real server, keeping each response to check later.
      const responses: Response[] = [];
      const fetch = async (url: string, init: RequestInit) => {
        const response = await globalThis.fetch(url, init);
        responses.push(response);
        return response;
      };

      const runs = 3;
      for (let i = 0; i < runs; i++) {
        const agent = new HttpAgent({ url: `${entry.origin}/run`, headers: credentials, fetch });
        await expect(agent.runAgent({ runId: `r${i}` })).rejects.toThrow(error);
      }

      // Every redirect response's body was cancelled, the refused one included.
      expect(responses.length).toBeGreaterThanOrEqual(runs);
      expect(responses.filter((r) => !r.bodyUsed)).toHaveLength(0);
      // A connection whose redirect body was cancelled is closed or reused.
      // One left in use per run would keep `runs` sockets open.
      expect(await waitForOpenSocketsAtMost(open, 1)).toBeLessThanOrEqual(1);
    });
  }
});

describe("HttpAgent redirect policy (scheme and port)", () => {
  function redirectThenSse(location: string) {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetch = async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (calls.length === 1) {
        return new Response(null, { status: 307, headers: { Location: location } });
      }
      return new Response(sseBody, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    };
    return { calls, fetch };
  }

  it("asks fetch not to follow redirects itself", async () => {
    const { calls, fetch } = redirectThenSse("/run");
    const agent = new HttpAgent({ url: "http://agent.test/start", fetch });
    await agent.runAgent({ runId: "r1" });
    expect(calls.every((c) => c.init.redirect === "manual")).toBe(true);
  });

  it("allows an http to https upgrade on the same host", async () => {
    const { calls, fetch } = redirectThenSse("https://agent.test/run");
    const agent = new HttpAgent({ url: "http://agent.test/run", fetch });
    await agent.runAgent({ runId: "r1" });
    expect(calls.map((c) => c.url)).toEqual(["http://agent.test/run", "https://agent.test/run"]);
  });

  for (const [from, to] of [
    ["https://agent.test/run", "http://agent.test/run"],
    ["http://agent.test/run", "http://agent.test:8080/run"],
    ["http://agent.test/run", "https://agent.test:8443/run"],
    ["http://agent.test/run", "http://other.test/run"],
  ]) {
    it(`rejects a redirect from ${from} to ${to}`, async () => {
      const { calls, fetch } = redirectThenSse(to);
      const agent = new HttpAgent({ url: from, fetch });
      await expect(agent.runAgent({ runId: "r1" })).rejects.toThrow(/cross-origin redirect/i);
      expect(calls).toHaveLength(1);
    });
  }

  describe("with a relative agent URL, resolved against the page", () => {
    beforeEach(() => {
      vi.stubGlobal("location", { href: "http://agent.test/app/" });
    });
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it("follows a redirect within the page's origin", async () => {
      const { calls, fetch } = redirectThenSse("/v2/run");
      const agent = new HttpAgent({ url: "/run", fetch });
      await agent.runAgent({ runId: "r1" });
      expect(calls.map((c) => c.url)).toEqual(["/run", "http://agent.test/v2/run"]);
    });

    it("rejects a redirect to another origin", async () => {
      const { calls, fetch } = redirectThenSse("http://other.test/run");
      const agent = new HttpAgent({ url: "/run", fetch });
      await expect(agent.runAgent({ runId: "r1" })).rejects.toThrow(
        "from http://agent.test to http://other.test",
      );
      expect(calls).toHaveLength(1);
    });
  });

  describe("in a browser window", () => {
    function opaqueRedirect() {
      // What a browser returns for redirect: "manual".
      const opaque = new Response(null, { status: 200 });
      Object.defineProperty(opaque, "type", { value: "opaqueredirect" });
      Object.defineProperty(opaque, "status", { value: 0 });
      Object.defineProperty(opaque, "ok", { value: false });
      return opaque;
    }

    function browserFetch() {
      const calls: { url: string; init: RequestInit }[] = [];
      const fetch = async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        if (init.redirect === "manual") return opaqueRedirect();
        return new Response(sseBody, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      };
      return { calls, fetch };
    }

    beforeEach(() => {
      vi.stubGlobal("document", {});
      vi.stubGlobal("location", { href: "http://agent.test/app/", origin: "http://agent.test" });
    });
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it("sends a request on the page's origin once, in same-origin mode", async () => {
      const { calls, fetch } = browserFetch();
      const agent = new HttpAgent({ url: "/run", fetch });
      await agent.runAgent({ runId: "r1" });
      expect(calls.map((c) => [c.url, c.init.redirect, c.init.mode])).toEqual([
        ["http://agent.test/run", "follow", "same-origin"],
      ]);
    });

    it("keeps an AbortError and names the origin on any other failure", async () => {
      const abortFetch = async () => {
        throw new DOMException("aborted", "AbortError");
      };
      // The agent treats an AbortError as a cancelled run, not a failure; a
      // wrapped error would reject the run instead.
      await expect(
        new HttpAgent({ url: "/run?token=SECRET", fetch: abortFetch }).runAgent({ runId: "r1" }),
      ).resolves.toBeDefined();

      const failingFetch = async () => {
        throw new TypeError("Failed to fetch");
      };
      const run = new HttpAgent({ url: "/run?token=SECRET", fetch: failingFetch }).runAgent({
        runId: "r1",
      });
      await expect(run).rejects.toThrow(
        /^Request to http:\/\/agent\.test failed; only redirects within http:\/\/agent\.test/,
      );
      await expect(run).rejects.not.toThrow(/SECRET/);
    });

    it("still fails closed on an opaque redirect from another origin than the page", async () => {
      const { calls, fetch } = browserFetch();
      const agent = new HttpAgent({ url: "http://other.test/run", fetch });
      const error = await failure(agent.runAgent({ runId: "r1" }));
      expect(error).toBeInstanceOf(AGUIError);
      expect(error.message).toBe(
        "http://other.test answered with a redirect whose target cannot be inspected; " +
          "configure the final URL instead",
      );
      expect(calls).toHaveLength(1);
    });
  });

  it("fails closed when the redirect target cannot be inspected", async () => {
    const calls: string[] = [];
    const fetch = async (url: string) => {
      calls.push(url);
      // What a browser returns for redirect: "manual".
      const opaque = new Response(null, { status: 200 });
      Object.defineProperty(opaque, "type", { value: "opaqueredirect" });
      Object.defineProperty(opaque, "status", { value: 0 });
      Object.defineProperty(opaque, "ok", { value: false });
      return opaque;
    };
    const agent = new HttpAgent({ url: "http://agent.test/run", fetch });
    const error = await failure(agent.runAgent({ runId: "r1" }));
    expect(error).toBeInstanceOf(AGUIError);
    expect(error.message).toBe(
      "http://agent.test answered with a redirect whose target cannot be inspected; " +
        "configure the final URL instead",
    );
    expect(calls).toHaveLength(1);
  });
});

describe("HttpAgent redirect policy (host names), against a real server", () => {
  let entry: TestServer | undefined;

  afterEach(async () => {
    await stopServer(entry);
    entry = undefined;
  });

  // The server answers as 127.0.0.1 and as localhost. A refused redirect sends nothing; a followed one to an https
  // URL on this plain http server would fail with a fetch error instead.
  const refused: [string, (port: number) => string, (port: number) => string][] = [
    [
      "another host name on the same port",
      (port) => `http://127.0.0.1:${port}`,
      (port) => `http://localhost:${port}`,
    ],
    [
      "https on another host",
      (port) => `http://127.0.0.1:${port}`,
      (port) => `https://localhost:${port}`,
    ],
    [
      "https on a subdomain of the host",
      (port) => `http://localhost:${port}`,
      (port) => `https://api.localhost:${port}`,
    ],
  ];

  for (const [name, from, to] of refused) {
    it(`refuses a redirect to ${name}`, async () => {
      let port = 0;
      entry = await startServer(
        (req, res) => {
          if (req.url === "/start") {
            res.writeHead(307, { Location: `${to(port)}/run` });
            res.end();
            return;
          }
          sendSse(res);
        },
        { localhost: true },
      );
      port = Number(new URL(entry.origin).port);

      const agent = new HttpAgent({ url: `${from(port)}/start`, headers: credentials });

      const error = await failure(agent.runAgent({ runId: "r1" }));
      expect(error).toBeInstanceOf(AGUIError);
      expect(error.message).toBe(
        `Refused cross-origin redirect from ${from(port)} to ${to(port)}; ` +
          `configure the final URL instead`,
      );
      expect(entry.requests.map((r) => r.url)).toEqual(["/start"]);
    });
  }
});
