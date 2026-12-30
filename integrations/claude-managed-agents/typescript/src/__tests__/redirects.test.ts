import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import Anthropic from "@anthropic-ai/sdk";
import type { BaseEvent } from "@ag-ui/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ManagedAgentsAgent } from "../agent";
import type { ManagedAgentsAgentConfig } from "../types";

const API_KEY = "made-up-key";
const RUN_INPUT = "made-up run input";

interface Received {
  request: string;
  apiKey: string | undefined;
  body: string;
}

const servers: Server[] = [];

async function startServer(
  respond: (req: IncomingMessage, res: ServerResponse) => void,
) {
  const requests: Received[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      requests.push({
        request: `${req.method} ${req.url?.split("?")[0]}`,
        apiKey: req.headers["x-api-key"] as string | undefined,
        body,
      });
      respond(req, res);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { origin: `http://127.0.0.1:${port}`, requests };
}

/** Answers like the Managed Agents API, for a turn that ends at once. */
function answer(req: IncomingMessage, res: ServerResponse) {
  if (req.url?.includes("/events/stream")) {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const idle = {
      type: "session.status_idle",
      id: "idle",
      stop_reason: { type: "end_turn" },
    };
    res.end(`event: session.status_idle\ndata: ${JSON.stringify(idle)}\n\n`);
    return;
  }
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ id: "native", data: [], tools: [] }));
}

/** An API that redirects the requests `redirected` picks to another origin. */
async function redirectingApi(redirected: (req: IncomingMessage) => boolean) {
  const target = await startServer(answer);
  const entry = await startServer((req, res) => {
    if (!redirected(req)) return answer(req, res);
    res.writeHead(307, { Location: `${target.origin}${req.url}` });
    res.end();
  });
  return { entry, target };
}

/** Runs an agent, by default with its own client, against `baseURL`. */
async function run(
  baseURL: string,
  config: Partial<ManagedAgentsAgentConfig> = {},
) {
  vi.stubEnv("ANTHROPIC_BASE_URL", baseURL);
  const onError = vi.fn();
  const agent = new ManagedAgentsAgent({
    managedAgentId: "a",
    environmentId: "e",
    onError,
    ...config,
  });
  const events: BaseEvent[] = [];
  await new Promise<void>((resolve) => {
    agent
      .run({
        threadId: "t",
        runId: "r",
        messages: [{ id: "u1", role: "user", content: RUN_INPUT }],
        tools: [],
        context: [],
        state: {},
        forwardedProps: {},
      })
      .subscribe({
        next: (event) => events.push(event),
        error: () => resolve(),
        complete: () => resolve(),
      });
  });
  const reported = onError.mock.calls
    .flat()
    .map((value) => (value instanceof Error ? value.message : ""))
    .join("\n");
  return { last: events.at(-1)?.type, reported };
}

describe("the default Anthropic client and redirects", () => {
  beforeEach(() => {
    vi.stubEnv("ANTHROPIC_API_KEY", API_KEY);
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", undefined);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("does not take the API key to a redirect target", async () => {
    const { entry, target } = await redirectingApi(() => true);

    const { last, reported } = await run(entry.origin);

    expect(target.requests).toEqual([]);
    // Refused at once: the SDK does not retry it.
    expect(entry.requests.map((r) => r.request)).toEqual(["GET /v1/agents/a"]);
    expect(last).toBe("RUN_ERROR");
    expect(reported).toContain(`Refused a 307 redirect from ${entry.origin}:`);
  });

  it("does not take the run input to a redirect target", async () => {
    const { entry, target } = await redirectingApi(
      (req) => req.method === "POST" && /\/events(\?|$)/.test(req.url ?? ""),
    );

    const { last } = await run(entry.origin);

    // The input was sent to the configured API, and only there.
    expect(entry.requests.some((r) => r.body.includes(RUN_INPUT))).toBe(true);
    expect(target.requests).toEqual([]);
    expect(last).toBe("RUN_ERROR");
  });

  it("sends nothing where fetch follows redirects itself", async () => {
    const api = await startServer(answer);
    const platformFetch = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      Object.assign(
        (input: RequestInfo | URL, init?: RequestInit) =>
          platformFetch(input, { ...init, redirect: "follow" }),
        { polyfill: true },
      ),
    );

    const { last, reported } = await run(api.origin);

    expect(api.requests).toEqual([]);
    expect(last).toBe("RUN_ERROR");
    expect(reported).toContain(`Refused to send a request to ${api.origin}:`);
  });

  it("completes a run that is not redirected", async () => {
    const api = await startServer(answer);

    const { last } = await run(api.origin);

    expect(last).toBe("RUN_FINISHED");
    expect(api.requests.every((r) => r.apiKey === API_KEY)).toBe(true);
    expect(api.requests.some((r) => r.body.includes(RUN_INPUT))).toBe(true);
  });

  it("uses a client the caller passes as it is", async () => {
    const { entry, target } = await redirectingApi(() => true);

    const { last } = await run(entry.origin, {
      client: new Anthropic({ apiKey: "callers-key", baseURL: entry.origin }),
    });

    expect(last).toBe("RUN_FINISHED");
    expect(target.requests[0].apiKey).toBe("callers-key");
  });
});
