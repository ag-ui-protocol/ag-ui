import { AbstractAgent, RunAgentResult } from "./agent";
import { runHttpRequest } from "@/run/http-request";
import { fetchWithoutRedirects } from "@/run/redirects";
import { enforceOutgoingInput } from "@/enforce";
import { HttpAgentConfig, HttpAgentFetchFn, RunAgentParameters } from "./types";
import { RunAgentInput, BaseEvent } from "@ag-ui/core";
import { structuredClone_ } from "@/utils";
import { sseStreamParser } from "@/transform/sse-http";
import { type HttpStreamParser } from "@/transform/http-stream";
import { defer, Observable } from "rxjs";
import { AgentSubscriber } from "./subscriber";

interface RunHttpAgentConfig extends RunAgentParameters {
  abortController?: AbortController;
}

/**
 * The TERMINAL egress guard for the no-null attribution rule (PNI-199
 * alignment). prepareRunAgentInput sanitizes what it assembles, but middlewares
 * and in-place onRunInitialized mutations write to the input AFTER it — this is
 * the last point before the bytes leave, so it is where the rule must hold. A
 * null tag on the wire is schema-invalid and kills the whole run on the
 * receiving side; absent is the only spelling. Non-mutating: messages are
 * shallow-copied only when a strip is needed.
 */
function sanitizeOutgoingInput(input: RunAgentInput): RunAgentInput {
  if (!Array.isArray(input.messages)) return input;
  let changed = false;
  const messages = input.messages.map((message) => {
    if ((message as { subagentRunId?: string | null }).subagentRunId === null) {
      changed = true;
      // Spread + delete rather than rest-destructuring: Message is a union, and
      // rest types may only be created from object types under tsc.
      const copy = { ...message } as typeof message & { subagentRunId?: string | null };
      delete copy.subagentRunId;
      return copy as typeof message;
    }
    return message;
  });
  return changed ? { ...input, messages } : input;
}

/** Whether fetch itself rejected on a redirect, as `redirect: "error"` asks for. */
function isRedirectRefusalError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const cause = (error as { cause?: unknown }).cause;
  const pattern = /unexpected redirect|redirect mode/i;
  return pattern.test(error.message) || (cause instanceof Error && pattern.test(cause.message));
}

/**
 * HTTP agent whose module graph does not include `@ag-ui/proto`.
 *
 * Default `streamParser` is `sseStreamParser`. The main `@ag-ui/client`
 * `HttpAgent` subclasses this and restores auto-detect (SSE vs protobuf).
 * Import this class from `@ag-ui/client/sse` to keep protobuf out of the bundle.
 */
export class HttpAgent extends AbstractAgent {
  public url: string;
  public headers: Record<string, string>;
  public fetch: HttpAgentFetchFn;
  /** See HttpAgentConfig.fetchHonorsManualRedirect. */
  public fetchHonorsManualRedirect: boolean;
  public abortController: AbortController = new AbortController();
  /**
   * Parser for the HTTP response body. When omitted, {@link defaultStreamParser}
   * is used (SSE-only here; auto-detect on the main `HttpAgent` export).
   */
  public streamParser: HttpStreamParser | undefined;

  /**
   * Returns the fetch config for the http request.
   * Override this to customize the request.
   *
   * @returns The fetch config for the http request.
   */
  protected requestInit(input: RunAgentInput): RequestInit {
    return {
      method: "POST",
      headers: {
        ...this.headers,
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      },
      body: JSON.stringify(sanitizeOutgoingInput(input)),
      signal: this.abortController.signal,
      // The run request carries the conversation and developer auth headers.
      // run() enforces this through fetchWithoutRedirects. It is set here too
      // for a subclass that passes this init to a fetch of its own.
      redirect: "manual",
    };
  }

  public runAgent(
    parameters?: RunHttpAgentConfig,
    subscriber?: AgentSubscriber,
  ): Promise<RunAgentResult> {
    this.abortController = parameters?.abortController ?? new AbortController();
    return super.runAgent(parameters, subscriber);
  }

  abortRun() {
    this.abortController.abort();
    super.abortRun();
  }

  constructor(config: HttpAgentConfig) {
    super(config);
    this.url = config.url;
    this.headers = structuredClone_(config.headers ?? {});
    this.streamParser = config.streamParser;
    // Bind the default fetch to the global object. Storing the bare `fetch`
    // and later invoking it as `this.fetch(...)` sets the receiver to the agent
    // instance; a browser's native fetch is a checked-receiver method and throws
    // "Illegal invocation" when not called with `window` as `this`. (Node's fetch
    // tolerates any receiver, so this only surfaces in the browser.)
    this.fetch = config.fetch ?? ((url, requestInit) => fetch(url, requestInit));
    // Only a literal `true` opts in (see FetchWithoutRedirectsOptions).
    this.fetchHonorsManualRedirect = config.fetchHonorsManualRedirect === true;
  }

  /**
   * Stream parser used when `config.streamParser` is omitted.
   * SSE-only in this class so `@ag-ui/client/sse` never loads protobuf.
   */
  protected defaultStreamParser(): HttpStreamParser {
    return sseStreamParser;
  }

  /**
   * Parser used for this run: `config.streamParser` if set, otherwise
   * {@link defaultStreamParser}.
   */
  protected resolveStreamParser(): HttpStreamParser {
    return this.streamParser ?? this.defaultStreamParser();
  }

  run(input: RunAgentInput): Observable<BaseEvent> {
    // Parser selection and the outgoing enforcement check run inside defer so
    // a synchronous throw is an Observable error. During pipeline construction
    // those throws would escape catchError, skip onRunFailed/onRunFinalized,
    // and leave detachActiveRun waiting on an unsettled completion promise.
    // No redirect is followed: a 3xx fails the run, and on a runtime whose
    // fetch follows redirects itself nothing is sent (see fetchWithoutRedirects).
    return defer(() => {
      const httpEvents = runHttpRequest(async () => {
        try {
          return await fetchWithoutRedirects(
            (url: string, init: RequestInit) => this.fetch(url, init),
            this.url,
            this.requestInit(enforceOutgoingInput(input, { maxEntries: this.maxEnforcedEntries })),
            { fetchHonorsManualRedirect: this.fetchHonorsManualRedirect },
          );
        } catch (error) {
          // A requestInit override or a configured fetch can still ask for
          // redirect: "error". fetch then rejects by itself, in Node with a bare
          // "fetch failed"; say what happened.
          if (isRedirectRefusalError(error)) {
            throw new Error(
              "Refusing to follow redirect from agent endpoint. Configure the final URL directly.",
              { cause: error },
            );
          }
          throw error;
        }
      });
      const parser = this.resolveStreamParser();
      return parser(httpEvents, this.debugLogger);
    });
  }

  public clone(): HttpAgent {
    const cloned = super.clone() as HttpAgent;
    cloned.url = this.url;
    cloned.headers = structuredClone_(this.headers ?? {});
    cloned.fetch = this.fetch;
    cloned.fetchHonorsManualRedirect = this.fetchHonorsManualRedirect;
    cloned.streamParser = this.streamParser;

    const newController = new AbortController();
    const originalSignal = this.abortController.signal as AbortSignal & { reason?: unknown };
    if (originalSignal.aborted) {
      newController.abort(originalSignal.reason);
    }
    cloned.abortController = newController;

    return cloned;
  }
}
