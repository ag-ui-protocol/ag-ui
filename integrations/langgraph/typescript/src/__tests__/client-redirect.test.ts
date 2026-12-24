import {
  createServer,
  IncomingMessage,
  Server,
  ServerResponse,
} from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { LangGraphAgent } from "../agent";

interface TestServer {
  server: Server;
  origin: string;
  requests: {
    method?: string;
    url?: string;
    headers: IncomingMessage["headers"];
    body: string;
  }[];
}

function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<TestServer> {
  const requests: TestServer["requests"] = [];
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

/** Answers like a LangGraph server: JSON for a request, SSE for a stream. */
function answer(req: IncomingMessage, res: ServerResponse) {
  if (req.url?.endsWith("/stream")) {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(
      'event: metadata\ndata: {"run_id":"r1"}\n\nevent: end\ndata: null\n\n',
    );
    return;
  }
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end("[]");
}

async function drain(stream: AsyncIterable<unknown>) {
  for await (const _part of stream) {
    // Read to the end; the parts are not under test.
  }
}

const refusal = (status: number, origin: string) =>
  `Refused a ${status} redirect from ${origin}: redirects are not followed; ` +
  `configure the final URL instead`;

describe("LangGraphAgent's own client refuses every redirect", () => {
  const servers: TestServer[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map(stopServer));
  });

  /** A deployment that answers every request with a 307 to another server. */
  async function redirectedDeployment() {
    const target = await startServer(answer);
    const entry = await startServer((req, res) => {
      res.writeHead(307, { Location: `${target.origin}${req.url}` });
      res.end();
    });
    servers.push(target, entry);
    const agent = new LangGraphAgent({
      graphId: "g",
      deploymentUrl: entry.origin,
      langsmithApiKey: "test-key",
      propertyHeaders: { "X-Tenant": "tenant-1" },
    });
    agent.headers = { "X-Forwarded-Credential": "forwarded-secret" };
    return { agent, entry, target };
  }

  for (const { name, call } of [
    {
      name: "a request (assistants.search)",
      call: (agent: LangGraphAgent) =>
        agent.client.assistants.search({ graphId: "g" }),
    },
    {
      name: "a streaming run (runs.stream)",
      call: (agent: LangGraphAgent) =>
        drain(agent.client.runs.stream(null, "a1", { input: {} })),
    },
    {
      name: "a streaming run from a clone",
      call: (agent: LangGraphAgent) =>
        drain(agent.clone().client.runs.stream(null, "a1", { input: {} })),
    },
  ]) {
    it(`sends nothing to the redirect target and fails ${name} at once`, async () => {
      const { agent, entry, target } = await redirectedDeployment();

      const outcome = await call(agent).then(
        () => "resolved",
        (error: unknown) => error,
      );

      expect(
        target.requests.map((r) => ({
          request: `${r.method} ${r.url}`,
          apiKey: r.headers["x-api-key"],
          forwarded: r.headers["x-forwarded-credential"],
        })),
      ).toEqual([]);
      expect(outcome).toBeInstanceOf(Error);
      expect(outcome).toHaveProperty("message", refusal(307, entry.origin));
      expect(entry.requests).toHaveLength(1);
    });
  }

  it("still answers a request that is not redirected", async () => {
    const deployment = await startServer(answer);
    servers.push(deployment);
    const agent = new LangGraphAgent({
      graphId: "g",
      deploymentUrl: deployment.origin,
    });

    await expect(
      agent.client.assistants.search({ graphId: "g" }),
    ).resolves.toEqual([]);
    await drain(agent.client.runs.stream(null, "a1", { input: {} }));

    expect(deployment.requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      "POST /assistants/search",
      "POST /runs/stream",
    ]);
  });
});
