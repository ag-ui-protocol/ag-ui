import { createServer, IncomingMessage, Server, ServerResponse } from "node:http";
import { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HttpAgent } from "../http";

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
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void,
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
      handler(req, res, body);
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

const sseBody =
  'data: {"type":"RUN_STARTED","threadId":"t1","runId":"r1"}\n\n' +
  'data: {"type":"RUN_FINISHED","threadId":"t1","runId":"r1"}\n\n';

describe("HttpAgent redirect handling", () => {
  let target: TestServer | undefined;
  let entry: TestServer | undefined;

  beforeEach(async () => {
    target = await startServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(sseBody);
    });
  });

  afterEach(async () => {
    await stopServer(entry);
    await stopServer(target);
    entry = undefined;
    target = undefined;
  });

  for (const status of [302, 307, 308]) {
    it(`does not re-send the run request after a ${status} to another origin`, async () => {
      entry = await startServer((_req, res) => {
        res.writeHead(status, { Location: `${target!.origin}/run` });
        res.end();
      });

      const agent = new HttpAgent({
        url: `${entry.origin}/run`,
        headers: { Authorization: "Bearer test-token", "X-Api-Key": "test-key" },
      });

      await expect(agent.runAgent({ runId: "r1" })).rejects.toThrow();

      expect(entry.requests).toHaveLength(1);
      expect(entry.requests[0].headers.authorization).toBe("Bearer test-token");
      expect(target!.requests).toHaveLength(0);
    });
  }

  it("still completes a run when the server does not redirect", async () => {
    const agent = new HttpAgent({
      url: `${target!.origin}/run`,
      headers: { Authorization: "Bearer test-token" },
    });

    await agent.runAgent({ runId: "r1" });

    expect(target!.requests).toHaveLength(1);
    expect(target!.requests[0].method).toBe("POST");
  });

  it("sets redirect to error in the default request init", () => {
    class InspectableAgent extends HttpAgent {
      public init() {
        return this.requestInit({
          threadId: "t1",
          runId: "r1",
          tools: [],
          context: [],
          forwardedProps: {},
          state: {},
          messages: [],
        });
      }
    }
    const agent = new InspectableAgent({ url: "http://127.0.0.1:1/run" });
    expect(agent.init().redirect).toBe("error");
  });
});
