/// <reference types="node" />
import {
  createServer,
  IncomingMessage,
  Server,
  ServerResponse,
} from "node:http";
import { AddressInfo } from "node:net";
import { firstValueFrom, toArray } from "rxjs";
import { afterEach, describe, expect, it } from "vitest";
import type { BaseEvent, RunAgentInput } from "@ag-ui/client";
import { WatsonxAgent, WatsonxRunsAgent } from "../index";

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

const input: RunAgentInput = {
  threadId: "t1",
  runId: "r1",
  messages: [{ id: "m1", role: "user", content: "hello" }],
  tools: [],
  context: [],
  state: {},
  forwardedProps: {},
};

const agents = [
  {
    name: "WatsonxAgent",
    path: "/v1/orchestrate/a1/chat/completions",
    create: (baseUrl: string) =>
      new WatsonxAgent({
        region: "x",
        instanceId: "i",
        agentId: "a1",
        bearerToken: "test-token",
        baseUrl,
      }),
  },
  {
    name: "WatsonxRunsAgent",
    path: "/v1/orchestrate/runs/stream",
    create: (baseUrl: string) =>
      new WatsonxRunsAgent({
        region: "x",
        instanceId: "i",
        agentId: "a1",
        bearerToken: "test-token",
        baseUrl,
      }),
  },
];

async function runEvents(agent: {
  run(input: RunAgentInput): import("rxjs").Observable<BaseEvent>;
}) {
  return firstValueFrom(agent.run(input).pipe(toArray()));
}

describe.each(agents)("$name run request redirects", ({ path, create }) => {
  const servers: TestServer[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map(stopServer));
  });

  it("sends nothing to another origin and reports a run error", async () => {
    const target = await startServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end();
    });
    const entry = await startServer((req, res) => {
      res.writeHead(307, { Location: `${target.origin}${req.url}` });
      res.end();
    });
    servers.push(target, entry);

    const events = await runEvents(create(entry.origin));

    expect(entry.requests).toHaveLength(1);
    expect(entry.requests[0].url?.startsWith(path)).toBe(true);
    expect(target.requests).toHaveLength(0);
    const error = events.find((e) => e.type === "RUN_ERROR") as
      | { message?: string }
      | undefined;
    expect(error?.message).toMatch(/cross-origin redirect/i);
  });

  it("follows a same-origin redirect with the token and body", async () => {
    const entry = await startServer((req, res) => {
      if (!req.url?.startsWith("/moved")) {
        res.writeHead(307, { Location: `/moved${req.url}` });
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end();
    });
    servers.push(entry);

    await runEvents(create(entry.origin));

    expect(entry.requests).toHaveLength(2);
    expect(entry.requests[1].url).toBe(`/moved${entry.requests[0].url}`);
    expect(entry.requests[1].headers.authorization).toBe("Bearer test-token");
    expect(entry.requests[1].body).toBe(entry.requests[0].body);
  });
});
