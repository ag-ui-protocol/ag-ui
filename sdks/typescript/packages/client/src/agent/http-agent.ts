import { AbstractAgent, RunAgentResult } from "./agent";
import { runHttpRequest } from "@/run/http-request";
import { fetchWithoutRedirects } from "@/run/redirects";
import { enforceOutgoingInput } from "@/enforce";
import {
  HttpAgentConfig,
  HttpAgentFetchFn,
  RunAgentParameters,
  resolveIdleTimeoutMs,
} from "./types";
import { RunAgentInput, BaseEvent } from "@ag-ui/core";
import { structuredClone_ } from "@/utils";
import { sseStreamParser } from "@/transform/sse-http";
import { type HttpStreamParser } from "@/transform/http-stream";
import { defer, Observable } from "rxjs";
import { finalize, share, tap } from "rxjs/operators";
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
 * A signal that aborts, with the same reason, as soon as either input does.
 * `dispose` removes the listeners the manual fallback adds to the inputs.
 */
function anySignal(
  first: AbortSignal,
  second: AbortSignal,
): { signal: AbortSignal; dispose?: () => void } {
  // Older browsers and Node before 20.3 have no AbortSignal.any.
  if (typeof AbortSignal.any === "function") {
    return { signal: AbortSignal.any([first, second]) };
  }
  const combined = new AbortController();
  const dispose = () => {
    first.removeEventListener("abort", forwardAbort);
    second.removeEventListener("abort", forwardAbort);
  };
  function forwardAbort() {
    dispose();
    combined.abort(first.aborted ? first.reason : second.reason);
  }

  if (first.aborted || second.aborted) {
    forwardAbort();
  } else {
    first.addEventListener("abort", forwardAbort);
    second.addEventListener("abort", forwardAbort);
  }
  return { signal: combined.signal, dispose };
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
  public idleTimeoutMs?: number;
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
    const idleTimeoutMs = resolveIdleTimeoutMs(config.idleTimeoutMs);
    super(config);
    this.url = config.url;
    this.headers = structuredClone_(config.headers ?? {});
    this.idleTimeoutMs = idleTimeoutMs;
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
    const idleTimeoutMs = this.idleTimeoutMs;
    // Capture this run's controller so a later reassignment of the public
    // field cannot redirect the idle-timeout abort to a different run.
    const abortController = this.abortController;
    let events: Observable<BaseEvent> | undefined;
    // Parser selection and the outgoing enforcement check run inside defer so
    // a synchronous throw is an Observable error. During pipeline construction
    // those throws would escape catchError, skip onRunFailed/onRunFinalized,
    // and leave detachActiveRun waiting on an unsettled completion promise.
    // One HTTP request backs all observers of this run, so it is built once.
    return defer(() => (events ??= this.openRun(input, idleTimeoutMs, abortController)));
  }

  private openRun(
    input: RunAgentInput,
    idleTimeoutMs: number | undefined,
    abortController: AbortController,
  ): Observable<BaseEvent> {
    const parser = this.resolveStreamParser();
    let disposeSignal: (() => void) | undefined;
    // No redirect is followed: a 3xx fails the run, and on a runtime whose
    // fetch follows redirects itself nothing is sent (see fetchWithoutRedirects).
    const fetchResponse = async () => {
      try {
        // Enforced before requestInit, so a subclass overriding the request
        // shape still transmits enforced input.
        let requestInit = this.requestInit(
          enforceOutgoingInput(input, { maxEntries: this.maxEnforcedEntries }),
        );
        // A requestInit override can return its own signal. The idle timeout
        // aborts this run's controller, so fetch has to listen to both.
        if (idleTimeoutMs !== undefined && requestInit.signal !== abortController.signal) {
          const linked = requestInit.signal
            ? anySignal(abortController.signal, requestInit.signal)
            : undefined;
          disposeSignal = linked?.dispose;
          requestInit = { ...requestInit, signal: linked?.signal ?? abortController.signal };
        }
        return await fetchWithoutRedirects(
          (url: string, init: RequestInit) => this.fetch(url, init),
          this.url,
          requestInit,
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
    };
    // Omit the options argument when unset so existing callers (and tests)
    // still see a single-argument call.
    const httpEvents =
      idleTimeoutMs === undefined
        ? runHttpRequest(fetchResponse)
        : runHttpRequest(fetchResponse, {
            idleTimeoutMs,
            abortSignal: abortController.signal,
            onIdleTimeout: (error) => {
              if (!abortController.signal.aborted) {
                abortController.abort(error);
              }
            },
          }).pipe(
            finalize(() => {
              // Let the synchronous timeout abort reach fetch after subscriber.error().
              if (disposeSignal) queueMicrotask(disposeSignal);
            }),
          );
    // Shared, because a parser subscribes to the request once per observer.
    const events = parser(httpEvents, this.debugLogger).pipe(share());
    if (idleTimeoutMs === undefined) return events;
    // A detached run must not leave the idle timer armed. Abort the request,
    // which clears the timer.
    // One HTTP request backs all observers of this run, so abort only when the
    // last one leaves before the stream completes or errors.
    let activeObservers = 0;
    let settled = false;
    const markSettled = () => {
      settled = true;
    };
    return events.pipe(
      tap({
        subscribe: () => {
          activeObservers++;
        },
        complete: markSettled,
        error: markSettled,
        finalize: () => {
          activeObservers--;
          if (activeObservers === 0 && !settled) abortController.abort();
        },
      }),
    );
  }

  public clone(): HttpAgent {
    const cloned = super.clone() as HttpAgent;
    cloned.url = this.url;
    cloned.headers = structuredClone_(this.headers ?? {});
    cloned.fetch = this.fetch;
    cloned.idleTimeoutMs = this.idleTimeoutMs;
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
