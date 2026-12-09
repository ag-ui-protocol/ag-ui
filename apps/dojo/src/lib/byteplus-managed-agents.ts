import { randomUUID } from "node:crypto";
import { HttpAgent } from "@ag-ui/client";
import {
  CopilotRuntime,
  InMemoryAgentRunner,
  type AgentRunnerRunRequest,
  type AgentRunnerStopRequest,
} from "@copilotkit/runtime/v2";
import {
  EventType,
  type RunAgentInput,
  type RunFinishedEvent,
  type RunErrorEvent,
} from "@ag-ui/core";
import { tap } from "rxjs";
import {
  issuePrincipalToken,
  verifyPrincipalToken,
} from "../../../../integrations/byteplus-managed-agents/typescript/examples/auth";

export const BYTEPLUS_IDENTITY_COOKIE = "byteplus_dojo_identity";
export const BYTEPLUS_IDENTITY_LIMIT = 8;
export const BYTEPLUS_HANDLER_LIMIT = 128;
export const BYTEPLUS_CANCELLATION_LIMIT = 128;
export const BYTEPLUS_CANCELLATION_RETENTION_MS = 60 * 60 * 1000;
const cookiePath = "/api/copilotkit/byteplus-managed-agents-typescript";
const capabilityName = /^byteplus_dojo_identity_[0-9a-f-]{36}$/;

/** Handler eviction never releases the shared runner's thread ownership. */
export class BytePlusDojoHandlerCache<Handler> {
  private entries = new Map<string, { handler: Handler; expires: number }>();

  private prune() {
    for (const [key, entry] of this.entries) {
      if (entry.expires <= Date.now()) this.entries.delete(key);
    }
  }

  get(principal: string): Handler | undefined {
    this.prune();
    const entry = this.entries.get(principal);
    if (!entry) return undefined;
    this.entries.delete(principal);
    this.entries.set(principal, entry);
    return entry.handler;
  }

  set(identity: { principal: string; expires: number }, handler: Handler) {
    this.prune();
    this.entries.delete(identity.principal);
    while (this.entries.size >= BYTEPLUS_HANDLER_LIMIT) {
      this.entries.delete(this.entries.keys().next().value!);
    }
    this.entries.set(identity.principal, {
      handler,
      expires: identity.expires,
    });
  }
}

export class BytePlusIdentityError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Local Dojo capability identity. Production must use verified login identity. */
export function bytePlusIdentity(
  request: Request,
  threadId?: string,
): {
  principal: string;
  token: string;
  expires: number;
  setCookie?: string;
  clearCookies: string[];
} {
  const secret = process.env.BYTEPLUS_DOJO_AUTH_SECRET ?? "";
  if (secret.length < 32)
    throw new Error("BytePlus Dojo authentication is not configured");
  const cookieHeader = request.headers.get("cookie") ?? "";
  if (Buffer.byteLength(cookieHeader) > 16 * 1024)
    throw new BytePlusIdentityError(431, "BytePlus cookie limit exceeded");
  const attributes = `Path=${cookiePath}; HttpOnly; SameSite=Strict${new URL(request.url).protocol === "https:" ? "; Secure" : ""}`;
  const candidates = new Map<
    string,
    { principal: string; token: string; expires: number }
  >();
  const clearCookies: string[] = [];
  let count = 0;
  for (const part of cookieHeader.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    const name = part.slice(0, separator).trim();
    if (name !== BYTEPLUS_IDENTITY_COOKIE && !capabilityName.test(name))
      continue;
    if (++count > BYTEPLUS_IDENTITY_LIMIT)
      throw new BytePlusIdentityError(431, "Too many BytePlus capabilities");
    const token = part.slice(separator + 1);
    const principal = verifyPrincipalToken(secret, token);
    // A cookie name is only a slot, never an assertion of its owner's identity.
    if (
      !principal ||
      (name !== BYTEPLUS_IDENTITY_COOKIE &&
        name !== `${BYTEPLUS_IDENTITY_COOKIE}_${principal.slice(5)}`)
    ) {
      clearCookies.push(`${name}=; ${attributes}; Max-Age=0`);
      continue;
    }
    const { exp } = JSON.parse(
      Buffer.from(token.split(".")[0]!, "base64url").toString("utf8"),
    ) as { exp: number };
    candidates.set(principal, { principal, token, expires: exp * 1000 });
  }
  const verified = [...candidates.values()].sort((a, b) =>
    a.principal < b.principal ? -1 : a.principal > b.principal ? 1 : 0,
  );
  // Unknown threads use the stable default. Existing (including retained)
  // owners are selected exclusively from credentials verified above.
  const selected =
    (threadId &&
      verified.find((identity) =>
        bytePlusDojoRunner.isThreadAccessible(threadId, {
          ownerId: identity.principal,
        }),
      )) ||
    verified[0];
  if (selected) return { ...selected, clearCookies };
  const identity = `dojo:${randomUUID()}`;
  const issued = issuePrincipalToken(secret, identity);
  return {
    principal: identity,
    token: issued,
    expires:
      JSON.parse(
        Buffer.from(issued.split(".")[0]!, "base64url").toString("utf8"),
      ).exp * 1000,
    clearCookies,
    // Concurrent cookie-less responses never replace another capability.
    setCookie: `${BYTEPLUS_IDENTITY_COOKIE}_${identity.slice(5)}=${issued}; ${attributes}; Max-Age=3600`,
  };
}

function threadFromPath(pathname: string): string | undefined {
  if (/^\/threads\/(?:clear|subscribe)\/?$/.test(pathname)) return undefined;
  const match =
    /^\/(?:threads\/([^/]+)(?:\/|$)|agent\/[^/]+\/stop\/([^/]+)\/?$)/.exec(
      pathname,
    );
  if (!match) return undefined;
  const threadId = decodeURIComponent(match[1] ?? match[2]!);
  return threadId.length <= 128 ? threadId : undefined;
}

function routingBody(
  value: unknown,
  serialized = true,
): Record<string, unknown> {
  // The installed single-route runtime passes string bodies through as JSON.
  // Decode exactly once; never chase recursively serialized payloads.
  if (typeof value === "string" && serialized) {
    if (Buffer.byteLength(value) > 1024 * 1024)
      throw new BytePlusIdentityError(
        413,
        "BytePlus request body limit exceeded",
      );
    value = JSON.parse(value);
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new BytePlusIdentityError(400, "Invalid BytePlus routing body");
  return value as Record<string, unknown>;
}

/** Extract only the routing hint; ownership still requires a verified cookie. */
export async function bytePlusRequestThreadId(
  request: Request,
): Promise<string | undefined> {
  const pathname = new URL(request.url).pathname.slice(cookiePath.length);
  let pathThreadId: string | undefined;
  try {
    pathThreadId = threadFromPath(pathname);
  } catch {
    throw new BytePlusIdentityError(400, "Invalid thread path");
  }
  if (request.method !== "POST") return pathThreadId;
  const reader = request.clone().body?.getReader();
  if (!reader) return pathThreadId;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 1024 * 1024)
        throw new BytePlusIdentityError(
          413,
          "BytePlus request body limit exceeded",
        );
      chunks.push(value);
    }
    // Direct routes remain authoritative, but must not bypass the body bound.
    // The installed Stop handler accepts an empty body and validates its scope.
    if (pathThreadId) return pathThreadId;
    const body = routingBody(
      JSON.parse(Buffer.concat(chunks).toString("utf8")),
      false,
    );
    if (!pathname || pathname === "/") {
      const params =
        body.params &&
        typeof body.params === "object" &&
        !Array.isArray(body.params)
          ? (body.params as Record<string, unknown>)
          : undefined;
      if (
        body.method === "resource/request" &&
        typeof params?.path === "string"
      ) {
        const path = params.path;
        if (!path.startsWith("/") || path.startsWith("//")) return undefined;
        const resource = new URL(path, "http://copilotkit.resource");
        if (resource.origin !== "http://copilotkit.resource") return undefined;
        return threadFromPath(resource.pathname);
      }
      const hint =
        body.method === "agent/stop"
          ? params?.threadId
          : body.method === "agent/run" || body.method === "agent/connect"
            ? routingBody(body.body).threadId
            : undefined;
      return typeof hint === "string" && hint.length <= 128 ? hint : undefined;
    }
    return typeof body.threadId === "string" && body.threadId.length <= 128
      ? body.threadId
      : undefined;
  } catch (error) {
    if (error instanceof BytePlusIdentityError) throw error;
    throw new BytePlusIdentityError(400, "Invalid BytePlus routing body");
  } finally {
    void reader.cancel();
    reader.releaseLock();
  }
}

/** Stop is a separate HTTP request; aborting the run fetch only detaches it. */
export class BytePlusDojoHttpAgent extends HttpAgent {
  private activeInput?: Pick<RunAgentInput, "threadId" | "runId">;
  private cancellation?: Promise<boolean>;

  run(input: RunAgentInput) {
    const scope = { threadId: input.threadId, runId: input.runId };
    let receivedEvent = false;
    this.activeInput = scope;
    this.cancellation = undefined;
    return super.run(input).pipe(
      tap({
        next: (event) => {
          receivedEvent = true;
          // Observe upstream terminals before the installed runner synthesizes
          // transport-error finalization. EOF/error alone is not native completion.
          const finished = event as RunFinishedEvent;
          const error = event as RunErrorEvent;
          if (
            this.activeInput === scope &&
            ((event.type === EventType.RUN_FINISHED &&
              finished.threadId === scope.threadId &&
              finished.runId === scope.runId) ||
              (event.type === EventType.RUN_ERROR && error.code !== "abort"))
          )
            this.releaseCancellationTarget();
        },
        error: (error: unknown) => {
          // Only the example's explicit pre-admission response proves rejection.
          // A bare HTTP status (including a proxy's 503) leaves acceptance unknown.
          const failure = error as { status?: number; payload?: { code?: unknown } } | null;
          if (
            this.activeInput === scope && !receivedEvent &&
            typeof failure?.status === "number" &&
            failure.status >= 400 && failure.status < 600 &&
            failure.payload?.code === "BYTEPLUS_REQUEST_REJECTED"
          )
            this.releaseCancellationTarget();
        },
      }),
    );
  }

  hasCancellationTarget(threadId: string, runId: string): boolean {
    return (
      this.activeInput?.threadId === threadId &&
      this.activeInput.runId === runId
    );
  }

  releaseCancellationTarget() {
    this.activeInput = undefined;
    this.cancellation = undefined;
  }

  async abortRun(): Promise<void> {
    await this.requestCancellation();
  }

  requestCancellation(): Promise<boolean> {
    const input = this.activeInput;
    if (!input) return Promise.resolve(false);
    if (this.cancellation) return this.cancellation;
    // Keep the original stream alive to receive the provider's stop acknowledgement.
    const cancellation = this.fetch(`${this.url}/cancel`, {
      method: "POST",
      headers: { ...this.headers, "Content-Type": "application/json" },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(15_000),
    })
      .then(async (response) => {
        if (response.status !== 202) {
          await response.body?.cancel();
          throw new Error(
            "BytePlus cancellation submission failed; retry Stop for this run.",
          );
        }
        // 202 is submission acceptance, not proof of remote cancellation.
        await response.body?.cancel();
        return true;
      })
      .catch(() => {
        if (this.cancellation === cancellation) this.cancellation = undefined;
        throw new Error(
          "BytePlus cancellation submission failed; retry Stop for this run.",
        );
      });
    this.cancellation = cancellation;
    return cancellation;
  }

  clone(): BytePlusDojoHttpAgent {
    const clone = super.clone() as BytePlusDojoHttpAgent;
    clone.activeInput = undefined;
    clone.cancellation = undefined;
    return clone;
  }
}

/** Do not use the native runner's synchronous stopRequested/finalization latch. */
export class BytePlusDojoRunner extends InMemoryAgentRunner {
  private targets = new Map<
    string,
    {
      agent: BytePlusDojoHttpAgent;
      ownerId?: string;
      runId: string;
      expiry?: ReturnType<typeof setTimeout>;
    }
  >();

  run(request: AgentRunnerRunRequest) {
    if (!(request.agent instanceof BytePlusDojoHttpAgent))
      throw new Error(
        "BytePlus runner requires its explicit-cancellation HTTP agent",
      );
    if (request.threadId !== request.input.threadId)
      throw new Error("BytePlus run thread does not match input");
    if (this.targets.has(request.threadId))
      throw new Error("BytePlus thread has an unresolved run");
    if (this.targets.size >= BYTEPLUS_CANCELLATION_LIMIT)
      throw new Error("BytePlus unresolved run limit reached");
    const threadId = request.threadId;
    const target = {
      agent: request.agent,
      ownerId: request.ownerId,
      runId: request.input.runId,
      expiry: undefined as ReturnType<typeof setTimeout> | undefined,
    };
    this.targets.set(threadId, target);
    const release = () => {
      if (this.targets.get(threadId) !== target) return;
      this.targets.delete(threadId);
      if (target.expiry) clearTimeout(target.expiry);
      target.agent.releaseCancellationTarget();
    };
    let stream: ReturnType<InMemoryAgentRunner["run"]>;
    try {
      stream = super.run(request);
    } catch (error) {
      release();
      throw error;
    }
    // This subscription outlives HTTP delivery, just like the native runner.
    stream.subscribe({
      complete: () => {
        if (!target.agent.hasCancellationTarget(threadId, target.runId)) {
          release();
          return;
        }
        // Retain only the cancellation scope/agent, not the full input or replay.
        // Detached targets reserve capacity and cannot be overwritten by a new run.
        target.expiry = setTimeout(release, BYTEPLUS_CANCELLATION_RETENTION_MS);
        target.expiry.unref();
      },
    });
    return stream;
  }

  async stop(request: AgentRunnerStopRequest): Promise<boolean> {
    const target = this.targets.get(request.threadId);
    if (
      !target ||
      target.ownerId !== request.ownerId ||
      (request.ownerId !== undefined &&
        !this.isThreadAccessible(request.threadId, {
          ownerId: request.ownerId,
        })) ||
      (request.runId !== undefined && request.runId !== target.runId) ||
      !target.agent.hasCancellationTarget(request.threadId, target.runId)
    )
      return false;
    return target.agent.requestCancellation();
  }
}

// Shared across per-capability handlers, including handler expiry/recreation.
export const bytePlusDojoRunner = new BytePlusDojoRunner();

export function bytePlusDojoAgents(url: string, token: string) {
  const agent = (feature: string) =>
    new BytePlusDojoHttpAgent({
      url: `${url.replace(/\/$/, "")}/${feature}`,
      headers: { Authorization: `Bearer ${token}` },
    });
  return {
    agentic_chat: agent("agentic_chat"),
    backend_tool_rendering: agent("backend_tool_rendering"),
    tool_based_generative_ui: agent("tool_based_generative_ui"),
    human_in_the_loop: agent("human_in_the_loop"),
    shared_state: agent("shared_state"),
  };
}

/** Called only after the route verifies or issues the server-signed identity. */
export function createBytePlusDojoRuntime(
  url: string,
  identity: { principal: string; token: string },
) {
  return new CopilotRuntime({
    agents: bytePlusDojoAgents(url, identity.token),
    runner: bytePlusDojoRunner,
    // Runner storage is process-global; identity, not separate instances, isolates it.
    identifyUser: () => ({ id: identity.principal, name: "Dojo visitor" }),
  });
}
