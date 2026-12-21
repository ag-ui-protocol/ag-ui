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
