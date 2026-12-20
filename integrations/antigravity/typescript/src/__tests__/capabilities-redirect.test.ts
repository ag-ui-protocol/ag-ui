import {
  createServer,
  IncomingMessage,
  Server,
  ServerResponse,
} from "node:http";
import { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { AntigravityAgent } from "../index";

interface TestServer {
  server: Server;
  origin: string;
  requests: { url?: string; headers: IncomingMessage["headers"] }[];
}

function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<TestServer> {
  const requests: TestServer["requests"] = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      requests.push({ url: req.url, headers: req.headers });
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

describe("AntigravityAgent capability discovery redirects", () => {
  const servers: TestServer[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map(stopServer));
  });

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

    await expect(agent.getCapabilities()).rejects.toThrow(
      /cross-origin redirect/i,
    );
    expect(entry.requests).toHaveLength(1);
    expect(target.requests).toHaveLength(0);
  });

  it("follows a same-origin redirect with the agent's headers", async () => {
    const entry = await startServer((req, res) => {
      if (req.url === "/agent/capabilities") {
        res.writeHead(308, { Location: "/v2/agent/capabilities" });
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

    await expect(agent.getCapabilities()).resolves.toMatchObject({
      identity: { type: "antigravity" },
    });
    expect(entry.requests.map((r) => r.url)).toEqual([
      "/agent/capabilities",
      "/v2/agent/capabilities",
    ]);
    expect(entry.requests[1].headers["x-api-key"]).toBe("test-key");
  });
});
