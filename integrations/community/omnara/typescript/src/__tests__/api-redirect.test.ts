import {
  createServer,
  IncomingMessage,
  Server,
  ServerResponse,
} from "node:http";
import { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createOmnaraApi } from "../api";

interface RecordedRequest {
  method?: string;
  url?: string;
  authorization?: string;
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
        authorization: req.headers.authorization,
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

function stopServer(s: TestServer): Promise<void> {
  return new Promise((resolve) => {
    s.server.closeAllConnections?.();
    s.server.close(() => resolve());
  });
}

const ORG = "00000000-0000-4000-8000-000000000001";
const PROJECT = "00000000-0000-4000-8000-000000000002";

describe("Omnara API redirects", () => {
  const servers: TestServer[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map(stopServer));
  });

  async function redirectingTo(status: number, target: TestServer) {
    const entry = await startServer((req, res) => {
      res.writeHead(status, { Location: `${target.origin}${req.url}` });
      res.end();
    });
    servers.push(entry);
    return entry;
  }

  /** A server that records requests and answers 404 (the SDK then rejects). */
  async function sink() {
    const target = await startServer((_req, res) => {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: "not_found", message: "x" } }));
    });
    servers.push(target);
    return target;
  }

  async function failure(call: Promise<unknown>): Promise<Error> {
    try {
      await call;
    } catch (error) {
      return error as Error;
    }
    throw new Error("expected the call to fail");
  }

  for (const status of [302, 307, 308]) {
    it(`does not follow a ${status} to another origin`, async () => {
      const target = await sink();
      const entry = await redirectingTo(status, target);
      const api = createOmnaraApi({
        apiKey: "test-key",
        orgId: ORG,
        projectId: PROJECT,
        baseUrl: entry.origin,
      });

      const error = await failure(api.createConfig("name: probe\n", "yaml"));

      expect(entry.requests).toHaveLength(1);
      expect(entry.requests[0].authorization).toBe("Bearer test-key");
      expect(target.requests).toEqual([]);
      expect(error.message).toMatch(/Refused redirect/);
      expect(error.message).toContain(entry.origin);
    });
  }

  it("names only the request origin when it refuses a redirect", async () => {
    const target = await sink();
    const entry = await startServer((_req, res) => {
      res.writeHead(302, { Location: `${target.origin}/x?sig=SECRET456` });
      res.end();
    });
    servers.push(entry);
    const api = createOmnaraApi({
      apiKey: "test-key",
      orgId: ORG,
      projectId: PROJECT,
      baseUrl: `${entry.origin}/tenant-SECRET123`,
    });

    const error = await failure(api.createConfig("name: probe\n", "yaml"));

    expect(entry.requests).toHaveLength(1);
    expect(entry.requests[0].url).toContain("SECRET123");
    expect(error.message).toMatch(/Refused redirect/);
    expect(error.message).toContain(entry.origin);
    expect(error.message).not.toContain("SECRET123");
    expect(error.message).not.toContain("SECRET456");
    expect(error.message).not.toContain(ORG);
  });

  it("does not follow a same-origin redirect either (fails closed)", async () => {
    const entry = await startServer((req, res) => {
      res.writeHead(307, { Location: `/moved${req.url}` });
      res.end();
    });
    servers.push(entry);
    const api = createOmnaraApi({
      apiKey: "test-key",
      orgId: ORG,
      projectId: PROJECT,
      baseUrl: entry.origin,
    });

    const error = await failure(api.createConfig("name: probe\n", "yaml"));

    expect(entry.requests).toHaveLength(1);
    expect(error.message).toMatch(/Refused redirect/);
  });

  it("does not follow a redirect on the event stream", async () => {
    const target = await sink();
    const entry = await redirectingTo(307, target);
    const api = createOmnaraApi({
      apiKey: "test-key",
      orgId: ORG,
      projectId: PROJECT,
      baseUrl: entry.origin,
    });

    // The stream may retry on its own; stop it once it has tried at least once.
    const controller = new AbortController();
    const consume = (async () => {
      for await (const _frame of api.stream(
        "agt_x",
        0,
        controller.signal,
        () => {},
      )) {
        break;
      }
    })().catch(() => undefined);
    await vi.waitFor(() => expect(entry.requests.length).toBeGreaterThan(0));
    await new Promise((resolve) => setTimeout(resolve, 200));
    controller.abort();
    await consume;

    expect(entry.requests[0].authorization).toBe("Bearer test-key");
    expect(target.requests).toEqual([]);
  });

  it("still sends a request that is not redirected", async () => {
    const target = await sink();
    const api = createOmnaraApi({
      apiKey: "test-key",
      orgId: ORG,
      projectId: PROJECT,
      baseUrl: target.origin,
    });

    const error = await failure(api.createConfig("name: probe\n", "yaml"));

    // The server's own 404 reaches the caller, not a redirect error.
    expect(error.message).not.toMatch(/redirect/i);
    expect(target.requests).toHaveLength(1);
    expect(target.requests[0].method).toBe("POST");
    expect(target.requests[0].authorization).toBe("Bearer test-key");
  });
});
