import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { EventEncoder } from "@ag-ui/encoder";
import { RunAgentInputSchema } from "@ag-ui/core/schemas";
import { EventType, type RunAgentInput } from "@ag-ui/core";
import {
  BytePlusRestTransport,
  InMemorySessionStore,
  createLocalSessionLease,
  type BytePlusManagedAgent,
} from "../src";
import { authenticatePrincipal } from "./auth";
import {
  createExampleAgent,
  FEATURES,
  FRONTEND_TOOLS,
  type ExampleConfig,
  type Feature,
} from "./agents";

export interface ServerOptions {
  /** Resolve identity using your verified application session, never request JSON. */
  authenticate(
    req: IncomingMessage,
  ): string | undefined | Promise<string | undefined>;
  features: Partial<Record<Feature, ExampleConfig>>;
  allowedOrigins?: readonly string[];
  maxBodyBytes?: number;
  maxActiveRuns?: number;
}

class RequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function reply(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  // Keep the socket writable on early rejection so the caller receives the 413.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > limit) throw new RequestError(413, "Request body too large");
    chunks.push(bytes);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new RequestError(400, "Invalid JSON");
  }
}

function runInput(body: unknown, feature: Feature): RunAgentInput {
  const normalized =
    body && typeof body === "object" && !Array.isArray(body)
      ? { ...(body as Record<string, unknown>) }
      : body;
  if (
    normalized &&
    typeof normalized === "object" &&
    "forwardedProps" in normalized &&
    normalized.forwardedProps === null
  ) {
    delete normalized.forwardedProps;
  }
  const parsed = RunAgentInputSchema.safeParse(normalized);
  if (!parsed.success) throw new RequestError(400, "Invalid RunAgentInput");
  const input = parsed.data;
  if (
    !input.threadId ||
    !input.runId ||
    input.threadId.length > 128 ||
    input.runId.length > 128 ||
    input.messages.length > 512 ||
    input.tools.length > 8 ||
    input.tools.some((tool) => !FRONTEND_TOOLS[feature].includes(tool.name))
  ) {
    throw new RequestError(400, "Unsupported example input or frontend tool");
  }
  // Configuration, credentials and principal assertions in forwardedProps have
  // no authority. This example deliberately forwards only public run fields.
  return {
    threadId: input.threadId,
    runId: input.runId,
    protocolVersion: input.protocolVersion,
    messages: input.messages,
    tools: input.tools,
    context: input.context,
    resume: input.resume,
    ...(feature === "shared_state" ? { state: input.state } : {}),
  };
}

/**
 * Single-process example. Runs keep draining after HTTP disconnect, so an
 * explicit cancel can still reach the live adapter and await native idle.
 */
export function createExampleServer(options: ServerOptions): http.Server {
  const features = Object.fromEntries(
    Object.entries(options.features).map(([feature, config]) => {
      const store = config.sessionStore ?? new InMemorySessionStore();
      const lease = config.withSessionLease ?? createLocalSessionLease();
      const keyOf = (key: string) => JSON.stringify([feature, key]);
      return [
        feature,
        {
          ...config,
          sessionStore: {
            get: (key: string) => store.get(keyOf(key)),
            set: (key: string, record: Parameters<typeof store.set>[1]) =>
              store.set(keyOf(key), record),
          },
          withSessionLease: <T>(key: string, operation: () => Promise<T>) =>
            lease(keyOf(key), operation),
        },
      ];
    }),
  ) as ServerOptions["features"];
  const active = new Map<
    string,
    { agent: BytePlusManagedAgent; runId: string; cancelRequested: boolean }
  >();
  const keyOf = (principal: string, feature: string, threadId: string) =>
    JSON.stringify([principal, feature, threadId]);

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const pathname = new URL(req.url ?? "/", "http://example.invalid").pathname;
    if (req.method === "GET" && pathname === "/health") {
      reply(res, 200, { status: "healthy", features: Object.keys(features) });
      return;
    }
    if (
      req.headers.origin &&
      !options.allowedOrigins?.includes(req.headers.origin)
    ) {
      throw new RequestError(403, "Origin not allowed");
    }
    const principal = await options.authenticate(req);
    if (!principal || principal.length > 128)
      throw new RequestError(401, "Application authentication required");
    const match = /^\/([a-z_]+)(\/cancel)?$/.exec(pathname);
    const feature = match?.[1] as Feature | undefined;
    if (
      req.method !== "POST" ||
      !feature ||
      !FEATURES.includes(feature) ||
      !Object.hasOwn(features, feature)
    )
      throw new RequestError(404, "Not found");
    const config = features[feature]!;
    if (feature === "shared_state" && !config.enableSharedState)
      throw new RequestError(404, "Not found");
    if (
      !req.headers["content-type"]?.toLowerCase().startsWith("application/json")
    ) {
      throw new RequestError(415, "Expected application/json");
    }
    const body = await readBody(req, options.maxBodyBytes ?? 1024 * 1024);
    if (match?.[2]) {
      if (!body || typeof body !== "object" || Array.isArray(body))
        throw new RequestError(400, "Invalid cancel request");
      const { threadId, runId } = body as Record<string, unknown>;
      if (
        typeof threadId !== "string" ||
        typeof runId !== "string" ||
        !threadId ||
        !runId ||
        threadId.length > 128 ||
        runId.length > 128
      ) {
        throw new RequestError(400, "Cancel requires threadId and runId");
      }
      const running = active.get(keyOf(principal, feature, threadId));
      if (!running || running.runId !== runId)
        throw new RequestError(404, "Active run not found");
      running.cancelRequested = true;
      running.agent.abortRun();
      // Acceptance is not acknowledgement: the SSE terminal reports the outcome.
      reply(res, 202, { status: "cancellation_requested" });
      return;
    }
    const input = runInput(body, feature);
    const key = keyOf(principal, feature, input.threadId);
    if (active.has(key)) throw new RequestError(409, "Thread already running");
    if (active.size >= (options.maxActiveRuns ?? 128))
      throw new RequestError(503, "Example run limit reached");
    const agent = createExampleAgent(config, feature, principal);
    const running = { agent, runId: input.runId, cancelRequested: false };
    active.set(key, running);
    const encoder = new EventEncoder({ accept: "text/event-stream" });
    res.writeHead(200, {
      "Content-Type": encoder.getContentType(),
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders();
    let attached = true;
    res.once("close", () => {
      attached = false;
    });
    agent.run(input).subscribe({
      next: (event) => {
        // abortRun is not active during lease acquisition. Apply retained Stop
        // synchronously at RUN_STARTED, even if HTTP delivery has detached.
        if (event.type === EventType.RUN_STARTED && running.cancelRequested)
          agent.abortRun();
        if (!attached || res.destroyed) return;
        if (res.writableLength > 1024 * 1024) {
          attached = false;
          res.destroy();
          return;
        }
        res.write(encoder.encode(event));
      },
      error: () => {
        active.delete(key);
        if (attached) res.destroy();
      },
      complete: () => {
        active.delete(key);
        if (attached) res.end();
      },
    });
  }

  return http.createServer((req, res) => {
    void handle(req, res).catch((error: unknown) => {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (error instanceof RequestError && error.status === 413)
        res.setHeader("Connection", "close");
      reply(res, error instanceof RequestError ? error.status : 500, {
        // RequestError is raised only before admitting a run or applying Stop.
        // Dojo must not infer this guarantee from an intermediary's status code.
        ...(error instanceof RequestError ? { code: "BYTEPLUS_REQUEST_REJECTED" } : {}),
        error:
          error instanceof RequestError
            ? error.message
            : "Example request failed",
      });
    });
  });
}

export function startExampleServer() {
  const secret = process.env.BYTEPLUS_DOJO_AUTH_SECRET ?? "";
  if (secret.length < 32)
    throw new Error(
      "Set BYTEPLUS_DOJO_AUTH_SECRET to at least 32 random characters",
    );
  const ids: unknown = JSON.parse(
    process.env.BYTEPLUS_MANAGED_AGENT_IDS ?? "{}",
  );
  if (!ids || typeof ids !== "object" || Array.isArray(ids))
    throw new Error("Invalid BYTEPLUS_MANAGED_AGENT_IDS");
  const agentVersion = process.env.BYTEPLUS_AGENT_VERSION === undefined
    ? undefined : Number(process.env.BYTEPLUS_AGENT_VERSION);
  if (agentVersion !== undefined && (!Number.isSafeInteger(agentVersion) || agentVersion < 1))
    throw new Error("Invalid BYTEPLUS_AGENT_VERSION");
  const transport = new BytePlusRestTransport({
    // Custom URLs are operator-only. Fake mode is explicit and loopback-only.
    baseUrl: process.env.BYTEPLUS_MANAGED_AGENTS_BASE_URL,
  });
  if (process.env.BYTEPLUS_LIVE_SESSION_LIMIT !== undefined) {
    const limit = Number(process.env.BYTEPLUS_LIVE_SESSION_LIMIT);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new Error("Invalid BYTEPLUS_LIVE_SESSION_LIMIT");
    let created = 0;
    const createSession = transport.createSession.bind(transport);
    transport.createSession = async (body, signal) => {
      if (++created > limit) throw new Error("Example session budget exceeded");
      const session = await createSession(body, signal);
      console.log(`BytePlus example session: ${session.id}`);
      return session;
    };
  }
  const features: ServerOptions["features"] = {};
  for (const feature of FEATURES) {
    const id = (ids as Record<string, unknown>)[feature];
    if (
      id === undefined ||
      (feature === "shared_state" &&
        process.env.BYTEPLUS_ENABLE_SHARED_STATE !== "1")
    )
      continue;
    if (typeof id !== "string" || !id)
      throw new Error("Invalid managed agent ID");
    features[feature] = {
      managedAgentId: id,
      agentVersion,
      environmentId: process.env.BYTEPLUS_ENVIRONMENT_ID ?? "",
      transport,
      enableSharedState: process.env.BYTEPLUS_ENABLE_SHARED_STATE === "1",
    };
  }
  if (!Object.keys(features).length || !process.env.BYTEPLUS_ENVIRONMENT_ID)
    throw new Error("Configure agent IDs and BYTEPLUS_ENVIRONMENT_ID");
  const port = Number(process.env.PORT ?? 8032);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("Invalid PORT");
  const server = createExampleServer({
    features,
    authenticate: (req) => authenticatePrincipal(req, secret),
  });
  server.listen(port, process.env.HOST ?? "127.0.0.1", () => {
    console.log(`BytePlus Managed Agents example listening on port ${port}`);
  });
  return server;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
)
  startExampleServer();
