import {
  createServer,
  IncomingMessage,
  Server,
  ServerResponse,
} from "node:http";
import { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { AGUIError } from "@ag-ui/core";
import { AntigravityAgent } from "../index";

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

function sendCapabilities(res: ServerResponse) {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ identity: { type: "antigravity" } }));
}

async function failure(call: Promise<unknown>): Promise<Error> {
  try {
    await call;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected the call to fail");
}

const refusal = (status: number, origin: string) =>
  `Refused a ${status} redirect from ${origin}: redirects are not followed; ` +
  `configure the final URL instead`;

describe("AntigravityAgent capability discovery refuses every redirect", () => {
  const servers: TestServer[] = [];

  afterEach(async () => {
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
      const agent = new AntigravityAgent({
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
    const agent = new AntigravityAgent({
      url: `${entry.origin}/agent`,
      headers: { "X-Api-Key": "test-key" },
    });

    const error = await failure(agent.getCapabilities());

    expect(error.message).toBe(refusal(302, entry.origin));
    expect(target.requests).toHaveLength(0);
  });

  it("sends the request once through the configured fetch, with redirect: manual", async () => {
    const entry = await startServer((_req, res) => {
      res.writeHead(307, { Location: "/v2/agent/capabilities" });
      res.end();
    });
    servers.push(entry);
    const calls: { url: string; redirect?: RequestRedirect }[] = [];
    const agent = new AntigravityAgent({
      url: `${entry.origin}/agent`,
      fetch: (url: string, init: RequestInit) => {
        calls.push({ url, redirect: init.redirect });
        return globalThis.fetch(url, init);
      },
    });

    const error = await failure(agent.getCapabilities());

    expect(error.message).toBe(refusal(307, entry.origin));
    expect(calls).toEqual([
      { url: `${entry.origin}/agent/capabilities`, redirect: "manual" },
    ]);
  });

  it("still reads capabilities that are not redirected", async () => {
    const entry = await startServer((_req, res) => sendCapabilities(res));
    servers.push(entry);
    const agent = new AntigravityAgent({ url: `${entry.origin}/agent` });

    await expect(agent.getCapabilities()).resolves.toEqual({
      identity: { type: "antigravity" },
    });
  });
});
