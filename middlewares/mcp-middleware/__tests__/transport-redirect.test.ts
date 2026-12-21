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
  await Promise.all(servers.splice(0).map(stopServer));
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

  /** Lists the server's tools through one run; returns the tools injected. */
  async function listTools(type: "http" | "sse", url: string) {
    const next = new RecordingAgent();
    const middleware = new MCPMiddleware([
      { type, url, serverId: "s", headers: { "X-Api-Key": "secret-key" } },
    ]);
    await firstValueFrom(middleware.run(input, next).pipe(toArray()));
    return next.runCalls[0].tools;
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
});
