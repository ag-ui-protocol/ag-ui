import {
  createServer,
  IncomingMessage,
  Server,
  ServerResponse,
} from "node:http";
import { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { AGUIError } from "@ag-ui/core";
import { CloudflareAgentsHttpAgent } from "./client";

interface RecordedRequest {
  method?: string;
  url?: string;
  headers: IncomingMessage["headers"];
  body: string;
}

interface TestServer {
  servers: Server[];
  port: number;
  origin: string;
  requests: RecordedRequest[];
}

/**
 * Starts a server on 127.0.0.1, and on ::1 with the same port where it can,
 * so it answers as localhost too. Each address is bound on its own: a server
 * on every address could share its port with another test's 127.0.0.1 server.
 */
function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<TestServer> {
  const requests: RecordedRequest[] = [];
  const listener = (req: IncomingMessage, res: ServerResponse) => {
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
  };
  const ipv4 = createServer(listener);
  return new Promise((resolve) => {
    ipv4.listen(0, "127.0.0.1", () => {
      const { port } = ipv4.address() as AddressInfo;
      const origin = `http://127.0.0.1:${port}`;
      const ipv6 = createServer(listener);
      ipv6.once("error", () =>
        resolve({ servers: [ipv4], port, origin, requests }),
      );
      ipv6.listen(port, "::1", () =>
        resolve({ servers: [ipv4, ipv6], port, origin, requests }),
      );
    });
  });
}

async function stopServer(s: TestServer): Promise<void> {
  await Promise.all(
    s.servers.map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        }),
    ),
  );
}

function sendSse(res: ServerResponse) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.end(
    'data: {"type":"RUN_STARTED","threadId":"t1","runId":"r1"}\n\n' +
      'data: {"type":"RUN_FINISHED","threadId":"t1","runId":"r1"}\n\n',
  );
}

async function failure(call: Promise<unknown>): Promise<Error> {
  try {
    await call;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected the call to fail");
}

const credentials = {
  Authorization: "Bearer test-token",
  "X-Api-Key": "test-key",
};

const refusal = (from: string, to: string) =>
  `Refused cross-origin redirect from ${from} to ${to}; configure the final URL instead`;

describe("CloudflareAgentsHttpAgent redirect handling", () => {
  const servers: TestServer[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map(stopServer));
  });

  for (const status of [301, 302, 303, 307, 308]) {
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

      const error = await failure(agent.runAgent({ runId: "r1" }));
      expect(error).toBeInstanceOf(AGUIError);
      expect(error.message).toBe(refusal(entry.origin, target.origin));
      expect(entry.requests).toHaveLength(1);
      expect(entry.requests[0].url).toBe("/agents/assistant/t1");
      expect(target.requests).toHaveLength(0);
    });
  }

  const refusedTargets: [
    string,
    (port: number) => string,
    (port: number) => string,
  ][] = [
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

  for (const [name, from, to] of refusedTargets) {
    it(`refuses a redirect to ${name}`, async () => {
      const entry = await startServer((req, res) => {
        if (req.url === "/agents/assistant/t1") {
          res.writeHead(307, {
            Location: `${to(entry.port)}/agents/assistant/t1`,
          });
          res.end();
          return;
        }
        sendSse(res);
      });
      servers.push(entry);

      const agent = new CloudflareAgentsHttpAgent({
        url: `${from(entry.port)}/agents/assistant`,
        headers: credentials,
        threadId: "t1",
      });

      const error = await failure(agent.runAgent({ runId: "r1" }));
      expect(error).toBeInstanceOf(AGUIError);
      expect(error.message).toBe(refusal(from(entry.port), to(entry.port)));
      expect(entry.requests).toHaveLength(1);
    });
  }

  /** A server that redirects the run once with `status`, then streams it. */
  async function movedOnce(status: number) {
    const entry = await startServer((req, res) => {
      if (req.url === "/agents/assistant/t1") {
        res.writeHead(status, { Location: "/v2/agents/assistant/t1" });
        res.end();
        return;
      }
      sendSse(res);
    });
    servers.push(entry);
    return entry;
  }

  async function runCompleted(agent: CloudflareAgentsHttpAgent) {
    const events: string[] = [];
    await agent.runAgent(
      { runId: "r1" },
      {
        onEvent: ({ event }) => {
          events.push(event.type);
        },
      },
    );
    return events;
  }

  for (const status of [307, 308]) {
    it(`follows a same-origin ${status} with the run's headers and body`, async () => {
      const entry = await movedOnce(status);

      const agent = new CloudflareAgentsHttpAgent({
        url: `${entry.origin}/agents/assistant`,
        headers: credentials,
        threadId: "t1",
      });

      expect(await runCompleted(agent)).toEqual([
        "RUN_STARTED",
        "RUN_FINISHED",
      ]);
      expect(entry.requests.map((r) => `${r.method} ${r.url}`)).toEqual([
        "POST /agents/assistant/t1",
        "POST /v2/agents/assistant/t1",
      ]);
      expect(entry.requests[1].headers["x-api-key"]).toBe("test-key");
      expect(entry.requests[1].headers["content-type"]).toBe(
        "application/json",
      );
      expect(entry.requests[1].body).toBe(entry.requests[0].body);
      expect(JSON.parse(entry.requests[1].body).runId).toBe("r1");
    });
  }

  for (const status of [301, 302, 303]) {
    it(`follows a same-origin ${status} with a GET and no body`, async () => {
      const entry = await movedOnce(status);

      const agent = new CloudflareAgentsHttpAgent({
        url: `${entry.origin}/agents/assistant`,
        headers: credentials,
        threadId: "t1",
      });

      expect(await runCompleted(agent)).toEqual([
        "RUN_STARTED",
        "RUN_FINISHED",
      ]);
      expect(entry.requests.map((r) => `${r.method} ${r.url}`)).toEqual([
        "POST /agents/assistant/t1",
        "GET /v2/agents/assistant/t1",
      ]);
      expect(JSON.parse(entry.requests[0].body).runId).toBe("r1");
      const followed = entry.requests[1];
      expect(followed.body).toBe("");
      expect(followed.headers["content-type"]).toBeUndefined();
      expect(followed.headers["x-api-key"]).toBe("test-key");
    });
  }

  it("fails after 5 same-origin redirects", async () => {
    const entry = await startServer((_req, res) => {
      res.writeHead(307, { Location: `/loop-${entry.requests.length}` });
      res.end();
    });
    servers.push(entry);

    const agent = new CloudflareAgentsHttpAgent({
      url: `${entry.origin}/agents/assistant`,
      headers: credentials,
      threadId: "t1",
    });

    const error = await failure(agent.runAgent({ runId: "r1" }));
    expect(error).toBeInstanceOf(AGUIError);
    expect(error.message).toBe(
      `Too many redirects (more than 5) starting at ${entry.origin}`,
    );
    // The request and 5 followed redirects.
    expect(entry.requests).toHaveLength(6);
  });

  it("follows an http to https upgrade on the same host and port", async () => {
    const entry = await startServer((req, res) => {
      if (req.url === "/agents/assistant/t1") {
        res.writeHead(308, {
          Location: `https://127.0.0.1:${entry.port}/v2/agents/assistant/t1`,
        });
        res.end();
        return;
      }
      sendSse(res);
    });
    servers.push(entry);
    const calls: string[] = [];

    // Stands in for a TLS-terminating proxy: https requests reach the same
    // server over plain http. The copy reports no URL, as a proxy's would not;
    // it is read in full, so the connection is free for the next request.
    const agent = new CloudflareAgentsHttpAgent({
      url: `${entry.origin}/agents/assistant`,
      headers: credentials,
      threadId: "t1",
      fetch: async (url: string, init: RequestInit) => {
        calls.push(url);
        const response = await globalThis.fetch(
          url.replace(/^https:/, "http:"),
          init,
        );
        return new Response(await response.arrayBuffer(), {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
      },
    });

    expect(await runCompleted(agent)).toEqual(["RUN_STARTED", "RUN_FINISHED"]);
    expect(calls).toEqual([
      `${entry.origin}/agents/assistant/t1`,
      `https://127.0.0.1:${entry.port}/v2/agents/assistant/t1`,
    ]);
    expect(entry.requests[1].body).toBe(entry.requests[0].body);
  });
});
