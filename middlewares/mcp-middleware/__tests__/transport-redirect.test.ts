import {
  createServer,
  IncomingMessage,
  Server,
  ServerResponse,
} from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AbstractAgent,
  BaseEvent,
  EventType,
  RunAgentInput,
} from "@ag-ui/client";
import { Observable, firstValueFrom, toArray } from "rxjs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { MCPMiddleware } from "../src/index";
import { createTrustedFetch } from "../src/trusted-fetch";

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

/** Records the input of each run and finishes it at once. */
class RecordingAgent extends AbstractAgent {
  public runCalls: RunAgentInput[] = [];
  run(input: RunAgentInput): Observable<BaseEvent> {
    this.runCalls.push(input);
    return new Observable((subscriber) => {
      subscriber.next({
        type: EventType.RUN_STARTED,
        threadId: "t",
        runId: "r",
      });
      subscriber.next({
        type: EventType.RUN_FINISHED,
        threadId: "t",
        runId: "r",
      });
      subscriber.complete();
    });
  }
}

const input: RunAgentInput = {
  threadId: "t",
  runId: "r",
  tools: [],
  context: [],
  forwardedProps: {},
  state: {},
  messages: [],
};

const servers: TestServer[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await Promise.all(servers.splice(0).map(stopServer));
});

/** Lists the server's tools through one run; returns the tools injected. */
async function listTools(type: "http" | "sse", url: string) {
  const next = new RecordingAgent();
  const middleware = new MCPMiddleware([
    { type, url, serverId: "s", headers: { "X-Api-Key": "secret-key" } },
  ]);
  await firstValueFrom(middleware.run(input, next).pipe(toArray()));
  return next.runCalls[0].tools;
}

/** The message of the error the middleware logged for a failed tool listing. */
function loggedErrorMessage(errors: { mock: { calls: unknown[][] } }) {
  const error = errors.mock.calls[0]?.[1];
  expect(error).toBeInstanceOf(Error);
  return (error as Error).message;
}

/** A real MCP server with one tool, `echo`, served over streamable HTTP and SSE. */
function startMcpServer(): Promise<TestServer> {
  const requests: TestServer["requests"] = [];
  const sseTransports = new Map<string, SSEServerTransport>();
  const newServer = () => {
    const mcp = new McpServer({ name: "test", version: "0.0.1" });
    mcp.registerTool("echo", { description: "Echoes" }, async () => ({
      content: [{ type: "text", text: "echo" }],
    }));
    return mcp;
  };
  const server = createServer(async (req, res) => {
    requests.push({ method: req.method, url: req.url, headers: req.headers });
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (path === "/mcp") {
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });
      await newServer().connect(transport);
      await transport.handleRequest(req, res);
    } else if (path === "/sse" && req.method === "GET") {
      const transport = new SSEServerTransport("/messages", res);
      sseTransports.set(transport.sessionId, transport);
      await newServer().connect(transport);
    } else if (path === "/messages" && req.method === "POST") {
      const sessionId = new URL(
        req.url ?? "/",
        "http://localhost",
      ).searchParams.get("sessionId");
      const transport = sessionId ? sseTransports.get(sessionId) : undefined;
      if (!transport) {
        res.writeHead(404);
        res.end();
        return;
      }
      await transport.handlePostMessage(req, res);
    } else {
      res.writeHead(404);
      res.end();
    }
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

/**
 * The global fetch as Cloudflare Workers (workerd) has it without the
 * `fetch_redirect_error` compatibility flag: `redirect: "error"` is rejected
 * before any request is sent. Every other request goes to the real fetch.
 */
function stubWorkersFetch() {
  const realFetch = globalThis.fetch;
  const sent: RequestRedirect[] = [];
  vi.stubGlobal(
    "fetch",
    (target: string | URL | Request, init?: RequestInit) => {
      const redirect =
        init?.redirect ??
        (target instanceof Request ? target.redirect : "follow");
      if (redirect === "error") {
        throw new TypeError(
          'Invalid redirect value. Use "follow" or "manual". To use "error", enable the fetch_redirect_error compatibility flag.',
        );
      }
      sent.push(redirect);
      return realFetch(target, init);
    },
  );
  return sent;
}

describe('MCPMiddleware on a runtime that rejects redirect: "error" (Cloudflare Workers)', () => {
  for (const { type, path } of [
    { type: "http", path: "/mcp" },
    { type: "sse", path: "/sse" },
  ] as const) {
    it(`connects to a ${type} server and injects its tools`, async () => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      const sent = stubWorkersFetch();
      const mcp = await startMcpServer();
      servers.push(mcp);

      const tools = await listTools(type, `${mcp.origin}${path}`);

      expect(errors).not.toHaveBeenCalled();
      expect(tools.map((t) => t.name)).toEqual(["mcp__s__echo"]);
      expect(sent.length).toBeGreaterThan(0);
      expect(new Set(sent)).toEqual(new Set(["manual"]));
    });
  }
});

describe("MCPMiddleware refuses a 302 from an MCP server", () => {
  for (const { type, path } of [
    { type: "http", path: "/mcp" },
    { type: "sse", path: "/sse" },
  ] as const) {
    it(`sends nothing to the 302 target of a ${type} server, and names only the status and origin`, async () => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      const target = await startServer((_req, res) => {
        res.writeHead(200);
        res.end();
      });
      const entry = await startServer((req, res) => {
        res.writeHead(302, { Location: `${target.origin}${req.url}` });
        res.end();
      });
      servers.push(target, entry);
      const url = `${entry.origin}${path}?token=secret-query`;

      const tools = await listTools(type, url);

      expect(target.requests).toEqual([]);
      expect(tools).toEqual([]);
      const message = loggedErrorMessage(errors);
      expect(message).toContain(`Refused a 302 redirect from ${entry.origin}:`);
      expect(message).not.toContain(path);
      expect(message).not.toContain("secret-query");
      expect(message).not.toContain(target.origin);
    });
  }
});

describe("MCPMiddleware refuses every redirect from an MCP server", () => {
  /** An MCP endpoint that answers every request with a 307 to another server. */
  async function redirectedServer(path: string) {
    const target = await startServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    const entry = await startServer((req, res) => {
      res.writeHead(307, { Location: `${target.origin}${req.url}` });
      res.end();
    });
    servers.push(target, entry);
    return { entry, target, url: `${entry.origin}${path}` };
  }

  for (const { type, path } of [
    { type: "http", path: "/mcp" },
    { type: "sse", path: "/sse" },
  ] as const) {
    it(`sends nothing to the redirect target of a ${type} server, and injects none of its tools`, async () => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      const { entry, target, url } = await redirectedServer(path);

      const tools = await listTools(type, url);

      expect(
        target.requests.map((r) => ({
          request: `${r.method} ${r.url}`,
          apiKey: r.headers["x-api-key"],
        })),
      ).toEqual([]);
      expect(tools).toEqual([]);
      expect(entry.requests).toHaveLength(1);
      expect(errors).toHaveBeenCalledWith(
        `[MCPMiddleware] Failed to list tools from MCP server ${url}:`,
        expect.any(Error),
      );
    });
  }

  it("closes the event stream of an SSE server it could not connect to", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { entry, url } = await redirectedServer("/sse");

    await listTools("sse", url);
    // An event source left open retries a failed connection after 3 s, and
    // goes on retrying. Wait past that delay.
    await new Promise((resolve) => setTimeout(resolve, 3_500));

    expect(entry.requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      "GET /sse",
    ]);
  }, 10_000);
});

/**
 * A runtime whose fetch follows every redirect itself, whatever `redirect`
 * asks for: React Native (detected by `navigator.product`), or one with the
 * whatwg-fetch polyfill installed (which marks its fetch `polyfill: true`).
 * The fetch follows the redirect for real, so a request sent here reaches the
 * redirect target with its headers, as it would on such a runtime.
 */
function stubFollowingRuntime(kind: "react-native" | "polyfill") {
  const realFetch = globalThis.fetch;
  const following = Object.assign(
    (target: string | URL | Request, init?: RequestInit) =>
      realFetch(target, { ...init, redirect: "follow" }),
    kind === "polyfill" ? { polyfill: true } : {},
  );
  vi.stubGlobal("fetch", following);
  if (kind === "react-native") {
    vi.stubGlobal("navigator", { product: "ReactNative" });
  }
}

describe("MCPMiddleware where fetch follows redirects itself (React Native, whatwg-fetch)", () => {
  /** An MCP endpoint that answers every request with a 307 to another origin. */
  async function redirectedServer(path: string) {
    const target = await startServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    const entry = await startServer((req, res) => {
      res.writeHead(307, { Location: `${target.origin}${req.url}` });
      res.end();
    });
    servers.push(target, entry);
    return { entry, target, url: `${entry.origin}${path}` };
  }

  async function listToolsWith(
    type: "http" | "sse",
    url: string,
    options: ConstructorParameters<typeof MCPMiddleware>[1],
  ) {
    const next = new RecordingAgent();
    const middleware = new MCPMiddleware(
      [{ type, url, serverId: "s", headers: { "X-Api-Key": "secret-key" } }],
      options,
    );
    await firstValueFrom(middleware.run(input, next).pipe(toArray()));
    return next.runCalls[0].tools;
  }

  for (const kind of ["react-native", "polyfill"] as const) {
    for (const { type, path } of [
      { type: "http", path: "/mcp" },
      { type: "sse", path: "/sse" },
    ] as const) {
      it(`sends no request to a ${type} server on ${kind}`, async () => {
        const errors = vi.spyOn(console, "error").mockImplementation(() => {});
        const { entry, target, url } = await redirectedServer(path);
        stubFollowingRuntime(kind);

        const tools = await listToolsWith(type, url, {});

        expect(
          target.requests.map((r) => ({
            request: `${r.method} ${r.url}`,
            apiKey: r.headers["x-api-key"],
          })),
        ).toEqual([]);
        expect(entry.requests).toEqual([]);
        expect(tools).toEqual([]);
        expect(loggedErrorMessage(errors)).toContain(
          `Refused to send a request to ${entry.origin}:`,
        );
      });
    }
  }

  it("refuses unless fetchHonorsManualRedirect is exactly true", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { entry, target, url } = await redirectedServer("/mcp");
    stubFollowingRuntime("react-native");

    const tools = await listToolsWith("http", url, {
      // A truthy non-boolean, as from an untyped config, is not the opt-in.
      fetchHonorsManualRedirect: "true" as unknown as boolean,
    });

    expect(entry.requests).toEqual([]);
    expect(target.requests).toEqual([]);
    expect(tools).toEqual([]);
    expect(loggedErrorMessage(errors)).toContain(
      `Refused to send a request to ${entry.origin}:`,
    );
  });

  it("sends one request, and refuses the redirect, with fetchHonorsManualRedirect: true", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { entry, target, url } = await redirectedServer("/mcp");
    // React Native, with a fetch that honors redirect: "manual" (the app's
    // opt-in declares it does): the real fetch.
    vi.stubGlobal("navigator", { product: "ReactNative" });

    const tools = await listToolsWith("http", url, {
      fetchHonorsManualRedirect: true,
    });

    expect(entry.requests).toHaveLength(1);
    expect(target.requests).toEqual([]);
    expect(tools).toEqual([]);
    expect(loggedErrorMessage(errors)).toContain(
      `Refused a 307 redirect from ${entry.origin}:`,
    );
  });
});

describe("createTrustedFetch", () => {
  it("rejects a request to another origin before sending it", async () => {
    const own = await startServer((_req, res) => {
      res.writeHead(200);
      res.end();
    });
    const other = await startServer((_req, res) => {
      res.writeHead(200);
      res.end();
    });
    servers.push(own, other);
    const trustedFetch = createTrustedFetch(own.origin);
    const headers = { "X-Api-Key": "secret-key" };

    expect((await trustedFetch(`${own.origin}/mcp`, { headers })).status).toBe(
      200,
    );
    await expect(
      trustedFetch(new Request(`${other.origin}/mcp`, { headers })),
    ).rejects.toThrow("MCP transport changed origin");

    expect(own.requests.map((r) => r.headers["x-api-key"])).toEqual([
      "secret-key",
    ]);
    expect(other.requests).toEqual([]);
  });

  it('sends every request with redirect: "manual", whatever the caller asked for', async () => {
    const calls: RequestInit[] = [];
    vi.stubGlobal("fetch", async (_target: unknown, init: RequestInit) => {
      calls.push(init);
      return new Response("ok");
    });
    const trustedFetch = createTrustedFetch("https://mcp.example");

    for (const redirect of [undefined, "follow", "error", "manual"] as const) {
      await trustedFetch("https://mcp.example/mcp", { redirect });
    }

    expect(calls.map((c) => c.redirect)).toEqual([
      "manual",
      "manual",
      "manual",
      "manual",
    ]);
  });

  it("refuses an opaque redirect, naming only the origin", async () => {
    const opaque = new Response(null);
    Object.defineProperty(opaque, "type", { value: "opaqueredirect" });
    Object.defineProperty(opaque, "status", { value: 0 });
    vi.stubGlobal("fetch", async () => opaque);
    const trustedFetch = createTrustedFetch("https://mcp.example");

    const error = await trustedFetch(
      "https://mcp.example/mcp?token=secret",
    ).then(
      () => undefined,
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      "Refused a redirect from https://mcp.example: redirects are not followed; configure the final URL instead",
    );
  });

  it("refuses a 3xx, naming only the status and origin", async () => {
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(null, {
          status: 308,
          headers: { Location: "https://elsewhere.example/x" },
        }),
    );
    const trustedFetch = createTrustedFetch("https://mcp.example");

    await expect(
      trustedFetch("https://mcp.example/mcp?token=secret"),
    ).rejects.toThrow(
      /^Refused a 308 redirect from https:\/\/mcp\.example: redirects are not followed; configure the final URL instead$/,
    );
  });
});
