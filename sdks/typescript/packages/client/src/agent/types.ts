import { Message, ResumeEntry, RunAgentInput, State } from "@ag-ui/core";
import type { HttpStreamParser } from "@/transform/http-stream";

export type { HttpStreamParser };

/** Normalized debug configuration for the AG-UI agent. */
export interface ResolvedAgentDebugConfig {
  enabled: boolean;
  events: boolean;
  lifecycle: boolean;
  verbose: boolean;
}

/** Debug input — boolean shorthand or granular config. */
export type AgentDebugConfig =
  | boolean
  | {
      events?: boolean;
      lifecycle?: boolean;
      verbose?: boolean;
    };

/** Resolves an AgentDebugConfig into a normalized ResolvedAgentDebugConfig. */
export function resolveAgentDebugConfig(
  debug: AgentDebugConfig | undefined,
): ResolvedAgentDebugConfig {
  if (!debug) return { enabled: false, events: false, lifecycle: false, verbose: false };
  if (debug === true) return { enabled: true, events: true, lifecycle: true, verbose: true };

  const events = debug.events ?? true;
  const lifecycle = debug.lifecycle ?? true;
  const verbose = debug.verbose ?? false;
  return { enabled: events || lifecycle, events, lifecycle, verbose };
}

export interface AgentConfig {
  agentId?: string;
  description?: string;
  threadId?: string;
  initialMessages?: Message[];
  initialState?: State;
  debug?: AgentDebugConfig;
  /**
   * Most container entries (array elements, object and record keys) the
   * enforcement stage will walk for one event or one outgoing input before
   * failing the run with an AGUIEnforcementLimitError. Defaults to
   * DEFAULT_MAX_ENFORCED_ENTRIES (1,000,000); `Infinity` disables the limit.
   */
  maxEnforcedEntries?: number;
}

export type HttpAgentFetchFn = (url: string, requestInit: RequestInit) => Promise<Response>;

export interface HttpAgentConfig extends AgentConfig {
  url: string;
  headers?: Record<string, string>;
  fetch?: HttpAgentFetchFn;
  /**
   * Parser for the HTTP response body. When omitted, `HttpAgent` from
   * `@ag-ui/client` auto-detects SSE vs protobuf; `HttpAgent` from
   * `@ag-ui/client/sse` always uses SSE and never loads `@ag-ui/proto`.
   */
  streamParser?: HttpStreamParser;
  /**
   * Declares that `fetch` does not follow redirects itself. On React Native,
   * and wherever the whatwg-fetch polyfill is installed, fetch ignores
   * `redirect: "manual"`, so HttpAgent refuses to send a run unless this is
   * true. Set it only together with a `fetch` that returns the 3xx instead of
   * following it (for example, one over a native HTTP client with redirects
   * turned off); with any other fetch, a redirect re-sends the headers and the
   * body to the redirect target.
   */
  fetchHonorsManualRedirect?: boolean;
}

export interface RunAgentParameters
  extends Partial<Pick<RunAgentInput, "runId" | "tools" | "context" | "forwardedProps">> {
  /** Per-interrupt responses addressing every open interrupt from the previous run. */
  resume?: ResumeEntry[];
}
