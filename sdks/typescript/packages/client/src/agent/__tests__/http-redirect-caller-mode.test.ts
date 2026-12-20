import { createServer, IncomingMessage, Server } from "node:http";
import { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RunAgentInput } from "@ag-ui/core";
import { HttpAgent } from "../http";
import { fetchWithSameOriginRedirects } from "../../run/redirects";

interface TestServer {
  server: Server;
  origin: string;
  paths: string[];
}

const sseBody =
  'data: {"type":"RUN_STARTED","threadId":"t1","runId":"r1"}\n\n' +
  'data: {"type":"RUN_FINISHED","threadId":"t1","runId":"r1"}\n\n';

/** /a answers 308 to /b on the same origin; /b answers a complete SSE run. */
function startServer(): Promise<TestServer> {
  const paths: string[] = [];
  const server = createServer((req: IncomingMessage, res) => {
    req.resume();
    req.on("end", () => {
      paths.push(req.url ?? "");
      if (req.url === "/a") {
        res.writeHead(308, { Location: "/b" });
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(sseBody);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, origin: `http://127.0.0.1:${port}`, paths });
    });
  });
}

function stopServer(s: TestServer): Promise<void> {
  return new Promise((resolve) => {
    s.server.closeAllConnections?.();
    s.server.close(() => resolve());
  });
}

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

describe("HttpAgent honors the caller's redirect mode", () => {
  let s: TestServer;

  beforeEach(async () => {
    s = await startServer();
  });

  afterEach(async () => {
    await stopServer(s);
  });

  it('follows nothing and fails the run when requestInit sets redirect: "error"', async () => {
    const agent = new RedirectModeAgent(`${s.origin}/a`, "error");

    await expect(agent.runAgent({ runId: "r1" })).rejects.toThrow(/fetch failed/i);

    expect(s.paths).toEqual(["/a"]);
  });

  it('returns the 3xx untouched when requestInit sets redirect: "manual"', async () => {
    const agent = new RedirectModeAgent(`${s.origin}/a`, "manual");

    await expect(agent.runAgent({ runId: "r1" })).rejects.toThrow(/HTTP 308/);

    expect(s.paths).toEqual(["/a"]);
  });

  it("still follows a same-origin 308 when the caller sets no redirect mode", async () => {
    const agent = new HttpAgent({ url: `${s.origin}/a` });

    await agent.runAgent({ runId: "r1" });

    expect(s.paths).toEqual(["/a", "/b"]);
  });

  it('still follows a same-origin 308 when the caller sets redirect: "follow"', async () => {
    const agent = new RedirectModeAgent(`${s.origin}/a`, "follow");

    await agent.runAgent({ runId: "r1" });

    expect(s.paths).toEqual(["/a", "/b"]);
  });
});

describe("fetchWithSameOriginRedirects with a caller redirect mode", () => {
  let s: TestServer;

  beforeEach(async () => {
    s = await startServer();
  });

  afterEach(async () => {
    await stopServer(s);
  });

  it('passes redirect: "error" through to fetch', async () => {
    const modes: (RequestRedirect | undefined)[] = [];
    const fetchFn = (url: string, init: RequestInit) => {
      modes.push(init.redirect);
      return fetch(url, init);
    };

    await expect(
      fetchWithSameOriginRedirects(fetchFn, `${s.origin}/a`, { redirect: "error" }),
    ).rejects.toThrow(/fetch failed/i);

    expect(modes).toEqual(["error"]);
    expect(s.paths).toEqual(["/a"]);
  });

  it('returns the 3xx response itself for redirect: "manual"', async () => {
    const response = await fetchWithSameOriginRedirects(
      (url, init) => fetch(url, init),
      `${s.origin}/a`,
      { redirect: "manual" },
    );

    expect(response.status).toBe(308);
    expect(response.headers.get("location")).toBe("/b");
    expect(s.paths).toEqual(["/a"]);
  });
});
