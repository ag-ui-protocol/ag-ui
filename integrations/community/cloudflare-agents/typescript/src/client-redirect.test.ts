import {
  createServer,
  IncomingMessage,
  Server,
  ServerResponse,
} from "node:http";
import { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { CloudflareAgentsHttpAgent } from "./client";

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
      requests.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body,
      });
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

function stopServer(s: TestServer | undefined): Promise<void> {
  if (!s) return Promise.resolve();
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

const credentials = {
  Authorization: "Bearer test-token",
  "X-Api-Key": "test-key",
};

describe("CloudflareAgentsHttpAgent redirect handling", () => {
  const servers: TestServer[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map(stopServer));
  });

  for (const status of [302, 307, 308]) {
    it(`sends nothing to another origin after a ${status}`, async () => {
      const target = await startServer((_req, res) => sendSse(res));
      const entry = await startServer((_req, res) => {
        res.writeHead(status, {
          Location: `${target.origin}/agents/assistant/t1`,
        });
        res.end();
      });
      servers.push(target, entry);

      const agent = new CloudflareAgentsHttpAgent({
        url: `${entry.origin}/agents/assistant`,
        headers: credentials,
        threadId: "t1",
      });

      await expect(agent.runAgent({ runId: "r1" })).rejects.toThrow(
        /cross-origin redirect/i,
      );
      expect(entry.requests).toHaveLength(1);
      expect(entry.requests[0].url).toBe("/agents/assistant/t1");
      expect(target.requests).toHaveLength(0);
    });
  }

  it("follows a same-origin redirect with the run's headers and body", async () => {
    const entry = await startServer((req, res) => {
      if (req.url === "/agents/assistant/t1") {
        res.writeHead(307, { Location: "/v2/agents/assistant/t1" });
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
    await agent.runAgent({ runId: "r1" });

    expect(entry.requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      "POST /agents/assistant/t1",
      "POST /v2/agents/assistant/t1",
    ]);
    expect(entry.requests[1].headers["x-api-key"]).toBe("test-key");
    expect(entry.requests[1].body).toBe(entry.requests[0].body);
  });
});
