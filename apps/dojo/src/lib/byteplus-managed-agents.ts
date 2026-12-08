import { randomUUID } from "node:crypto";
import { HttpAgent } from "@ag-ui/client";
import {
  CopilotRuntime,
  InMemoryAgentRunner,
  type AgentRunnerRunRequest,
  type AgentRunnerStopRequest,
} from "@copilotkit/runtime/v2";
import type { RunAgentInput } from "@ag-ui/core";
import { finalize } from "rxjs";
import {
  issuePrincipalToken,
  verifyPrincipalToken,
} from "../../../../integrations/byteplus-managed-agents/typescript/examples/auth";

export const BYTEPLUS_IDENTITY_COOKIE = "byteplus_dojo_identity";
export const BYTEPLUS_IDENTITY_LIMIT = 8;
const cookiePath = "/api/copilotkit/byteplus-managed-agents-typescript";
const capabilityName = /^byteplus_dojo_identity_[0-9a-f-]{36}$/;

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
  try {
    const threadId = threadFromPath(pathname);
    if (threadId) return threadId;
  } catch {
    throw new BytePlusIdentityError(400, "Invalid thread path");
  }
  if (request.method !== "POST") return undefined;
  const reader = request.clone().body?.getReader();
  if (!reader) return undefined;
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
    this.activeInput = { threadId: input.threadId, runId: input.runId };
    this.cancellation = undefined;
    return super.run(input).pipe(
      finalize(() => {
        this.activeInput = undefined;
        this.cancellation = undefined;
      }),
    );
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
  private active = new Map<string, AgentRunnerRunRequest>();

  run(request: AgentRunnerRunRequest) {
    if (!(request.agent instanceof BytePlusDojoHttpAgent))
      throw new Error(
        "BytePlus runner requires its explicit-cancellation HTTP agent",
      );
    if (this.active.size >= 128)
      throw new Error("BytePlus active run limit reached");
    const stream = super.run(request);
    this.active.set(request.threadId, request);
    // This subscription outlives HTTP delivery, just like the native runner.
    stream.subscribe({
      complete: () => {
        if (this.active.get(request.threadId) === request)
          this.active.delete(request.threadId);
      },
    });
    return stream;
  }

  async stop(request: AgentRunnerStopRequest): Promise<boolean> {
    const active = this.active.get(request.threadId);
    if (
      !active ||
      active.ownerId !== request.ownerId ||
      (request.runId !== undefined && request.runId !== active.input.runId)
    )
      return false;
    return (active.agent as BytePlusDojoHttpAgent).requestCancellation();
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
