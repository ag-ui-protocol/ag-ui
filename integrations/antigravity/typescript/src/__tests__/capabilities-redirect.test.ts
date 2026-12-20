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

interface RecordedRequest {
  method?: string;
  url?: string;
  headers: IncomingMessage["headers"];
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
    req.resume();
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers });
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

/**
 * Copies a response, so it reports no URL (as a proxy's response would not).
 * The body is read in full, so the connection is free for the next request.
 */
async function copy(response: Response): Promise<Response> {
  return new Response(await response.arrayBuffer(), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

describe("AntigravityAgent capability discovery redirects", () => {
  const servers: TestServer[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map(stopServer));
  });

  for (const status of [301, 302, 303, 307, 308]) {
    it(`sends nothing to another origin after a ${status}`, async () => {
      const target = await startServer((_req, res) => sendCapabilities(res));
      const entry = await startServer((_req, res) => {
        res.writeHead(status, {
          Location: `${target.origin}/agent/capabilities`,
        });
        res.end();
      });
      servers.push(target, entry);

      const agent = new AntigravityAgent({
        url: `${entry.origin}/agent`,
        headers: { "X-Api-Key": "test-key" },
      });

      const error = await failure(agent.getCapabilities());
      expect(error).toBeInstanceOf(AGUIError);
      expect(error.message).toBe(
        `Refused cross-origin redirect from ${entry.origin} to ${target.origin}; ` +
          `configure the final URL instead`,
      );
      expect(entry.requests).toHaveLength(1);
      expect(entry.requests[0].headers["x-api-key"]).toBe("test-key");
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
        if (req.url === "/agent/capabilities") {
          res.writeHead(307, {
            Location: `${to(entry.port)}/agent/capabilities`,
          });
          res.end();
          return;
        }
        sendCapabilities(res);
      });
      servers.push(entry);

      const agent = new AntigravityAgent({
        url: `${from(entry.port)}/agent`,
        headers: { "X-Api-Key": "test-key" },
      });

      const error = await failure(agent.getCapabilities());
      expect(error).toBeInstanceOf(AGUIError);
      expect(error.message).toBe(
        `Refused cross-origin redirect from ${from(entry.port)} to ${to(entry.port)}; ` +
          `configure the final URL instead`,
      );
      expect(entry.requests).toHaveLength(1);
    });
  }

  for (const status of [301, 302, 303, 307, 308]) {
    it(`follows a same-origin ${status} with the agent's headers`, async () => {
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

      await expect(agent.getCapabilities()).resolves.toEqual({
        identity: { type: "antigravity" },
      });
      expect(entry.requests.map((r) => `${r.method} ${r.url}`)).toEqual([
        "GET /agent/capabilities",
        "GET /v2/agent/capabilities",
      ]);
      expect(entry.requests[1].headers["x-api-key"]).toBe("test-key");
    });
  }

  it("fails after 5 same-origin redirects", async () => {
    const entry = await startServer((_req, res) => {
      res.writeHead(307, { Location: `/loop-${entry.requests.length}` });
      res.end();
    });
    servers.push(entry);

    const agent = new AntigravityAgent({ url: `${entry.origin}/agent` });

    const error = await failure(agent.getCapabilities());
    expect(error).toBeInstanceOf(AGUIError);
    expect(error.message).toBe(
      `Too many redirects (more than 5) starting at ${entry.origin}`,
    );
    // The request and 5 followed redirects.
    expect(entry.requests).toHaveLength(6);
  });

  describe("with a configured fetch", () => {
    it("sends every hop through it, with redirect: manual", async () => {
      const entry = await startServer((req, res) => {
        if (req.url === "/agent/capabilities") {
          res.writeHead(307, { Location: "/v2/agent/capabilities" });
          res.end();
          return;
        }
        sendCapabilities(res);
      });
      servers.push(entry);
      const calls: { url: string; redirect?: RequestRedirect }[] = [];

      const agent = new AntigravityAgent({
        url: `${entry.origin}/agent`,
        headers: { "X-Api-Key": "test-key" },
        fetch: (url: string, init: RequestInit) => {
          calls.push({ url, redirect: init.redirect });
          return globalThis.fetch(url, init);
        },
      });

      await expect(agent.getCapabilities()).resolves.toEqual({
        identity: { type: "antigravity" },
      });
      expect(calls).toEqual([
        { url: `${entry.origin}/agent/capabilities`, redirect: "manual" },
        { url: `${entry.origin}/v2/agent/capabilities`, redirect: "manual" },
      ]);
      expect(entry.requests[1].headers["x-api-key"]).toBe("test-key");
    });

    it("follows an http to https upgrade on the same host and port", async () => {
      const entry = await startServer((req, res) => {
        if (req.url === "/agent/capabilities") {
          res.writeHead(301, {
            Location: `https://127.0.0.1:${entry.port}/v2/agent/capabilities`,
          });
          res.end();
          return;
        }
        sendCapabilities(res);
      });
      servers.push(entry);
      const calls: string[] = [];

      // Stands in for a TLS-terminating proxy: https requests reach the same
      // server over plain http.
      const agent = new AntigravityAgent({
        url: `${entry.origin}/agent`,
        headers: { "X-Api-Key": "test-key" },
        fetch: async (url: string, init: RequestInit) => {
          calls.push(url);
          return copy(
            await globalThis.fetch(url.replace(/^https:/, "http:"), init),
          );
        },
      });

      await expect(agent.getCapabilities()).resolves.toEqual({
        identity: { type: "antigravity" },
      });
      expect(calls).toEqual([
        `${entry.origin}/agent/capabilities`,
        `https://127.0.0.1:${entry.port}/v2/agent/capabilities`,
      ]);
      expect(entry.requests[1].headers["x-api-key"]).toBe("test-key");
    });

    it("refuses a redirect to another origin before it calls fetch again", async () => {
      const target = await startServer((_req, res) => sendCapabilities(res));
      const entry = await startServer((_req, res) => {
        res.writeHead(302, { Location: `${target.origin}/agent/capabilities` });
        res.end();
      });
      servers.push(target, entry);
      const calls: string[] = [];

      const agent = new AntigravityAgent({
        url: `${entry.origin}/agent`,
        fetch: (url: string, init: RequestInit) => {
          calls.push(url);
          return globalThis.fetch(url, init);
        },
      });

      const error = await failure(agent.getCapabilities());
      expect(error).toBeInstanceOf(AGUIError);
      expect(calls).toEqual([`${entry.origin}/agent/capabilities`]);
      expect(target.requests).toHaveLength(0);
    });
  });
});
