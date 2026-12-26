import { AbstractAgent } from "@/agent";
import { RunAgentInput, BaseEvent, EventType } from "@ag-ui/core";
import { defer, Observable, Subscription, isObservable, timer, type SchedulerLike } from "rxjs";
import { take } from "rxjs/operators";
import { Middleware } from "./middleware";

export const DEFAULT_RETRY_MAX_RETRIES = 3;
export const DEFAULT_RETRY_INITIAL_DELAY_MS = 500;
export const DEFAULT_RETRY_MAX_DELAY_MS = 10_000;
export const DEFAULT_RETRY_BACKOFF_MULTIPLIER = 2;

/**
 * Called immediately before each retry wait. `attempt` is 1-based: the first
 * retry after the initial failure is `1`.
 */
export interface RetryInfo {
  attempt: number;
  maxRetries: number;
  delayMs: number;
  error: unknown;
}

/**
 * Backoff wait used between attempts. Returning an Observable is preferred:
 * unsubscribing the run cancels it. A Promise is still accepted; pass `signal`
 * through to any timer so it can be cleared, otherwise the Promise may settle
 * after teardown (the middleware will not start another attempt either way).
 */
export type RetrySleep = (
  delayMs: number,
  signal: AbortSignal,
) => Observable<unknown> | PromiseLike<unknown>;

export interface RetryMiddlewareConfig {
  /** Maximum retry attempts after the first failure. Default `3` (4 tries total). */
  maxRetries?: number;
  /** Base delay in milliseconds before the first retry. Default `500`. */
  initialDelayMs?: number;
  /** Cap on the exponential delay (applied before jitter). Default `10000`. */
  maxDelayMs?: number;
  /** Multiplier applied per retry: `initialDelayMs * backoffMultiplier^(attempt-1)`. Default `2`. */
  backoffMultiplier?: number;
  /**
   * When `true` (default), the delay is `random() * exponentialDelay` (full jitter).
   * Set `false` for exact delays. Inject `random` to keep jitter deterministic in tests.
   */
  jitter?: boolean;
  /**
   * Whether a given error should be retried. `attempt` is the 1-based retry that
   * would run next. Defaults to {@link isRetryableError}.
   */
  retryable?: (error: unknown, attempt: number) => boolean;
  /** Observability hook invoked after a retry is accepted and before the backoff wait. */
  onRetry?: (info: RetryInfo) => void;
  /**
   * When `false` (the default), a failure is **not** retried once any event has
   * already been forwarded to the subscriber. Retrying a stream that has already
   * emitted would replay that prefix (duplicate `RUN_STARTED`, text deltas, and so
   * on).
   *
   * Set `true` only if the caller can tolerate a replayed stream. Before the next
   * attempt, the middleware emits `RUN_ERROR` for the failed attempt so the
   * agent's lifecycle verifier (`verifyEvents`) treats that attempt as finished
   * and accepts the following `RUN_STARTED`. That is independent of endpoint
   * idempotency: see {@link RetryMiddleware}.
   */
  retryAfterEvents?: boolean;
  /** Source of jitter in `[0, 1]`. Default `Math.random`. Ignored when `jitter` is `false`. */
  random?: () => number;
  /** Replaces the default RxJS `timer` backoff. See {@link RetrySleep}. */
  sleep?: RetrySleep;
  /** Scheduler passed to the default `timer` backoff. Ignored when `sleep` is set. */
  scheduler?: SchedulerLike;
}

const RETRYABLE_CLIENT_STATUS = new Set([408, 429]);

const RETRYABLE_NETWORK_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "ENOTFOUND",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "EAI_AGAIN",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

/**
 * Default retry predicate: transient network failures, HTTP 5xx, 408, and 429.
 * Never retries `AbortError` / `ABORT_ERR`, and never retries other 4xx client
 * errors (400, 401, 403, 404, …). Explicit `cause` abort and HTTP status values
 * take precedence over network-message heuristics on the wrapping error.
 */
export function isRetryableError(error: unknown, _attempt?: number): boolean {
  if (error == null) return false;
  if (isAbortError(error)) return false;

  const status = getHttpStatus(error);
  if (status !== undefined) {
    if (status === 0) return true;
    if (RETRYABLE_CLIENT_STATUS.has(status)) return true;
    if (status >= 500 && status <= 599) return true;
    if (status >= 400 && status <= 499) return false;
  }

  return isNetworkError(error, 0);
}

function isAbortError(error: unknown): boolean {
  if (error == null || typeof error !== "object") return false;
  const e = error as { name?: string; code?: string | number };
  if (e.name === "AbortError") return true;
  if (e.code === "ABORT_ERR" || e.code === 20) return true;
  if (typeof DOMException !== "undefined" && error instanceof DOMException) {
    return error.name === "AbortError" || error.code === DOMException.ABORT_ERR;
  }
  return false;
}

/** True when any error below `error` in its `cause` chain is an abort. */
function hasAbortCause(error: object): boolean {
  const seen = new Set<unknown>([error]);
  let cause = (error as { cause?: unknown }).cause;
  while (cause != null && typeof cause === "object" && !seen.has(cause)) {
    if (isAbortError(cause)) return true;
    seen.add(cause);
    cause = (cause as { cause?: unknown }).cause;
  }
  return false;
}

function getHttpStatus(error: unknown): number | undefined {
  if (error == null) return undefined;
  if (typeof Response !== "undefined" && error instanceof Response) {
    return error.status;
  }
  if (typeof error !== "object") return undefined;

  const e = error as {
    status?: unknown;
    statusCode?: unknown;
    response?: { status?: unknown };
    message?: unknown;
  };

  const fromFields =
    readStatus(e.status) ?? readStatus(e.statusCode) ?? readStatus(e.response?.status);
  if (fromFields !== undefined) return fromFields;

  if (typeof e.message === "string") {
    const match = /^HTTP (\d{3})\b/.exec(e.message);
    if (match) return Number(match[1]);
  }

  return undefined;
}

function readStatus(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^\d{3}$/.test(value)) return Number(value);
  return undefined;
}

function isNetworkError(error: unknown, depth: number): boolean {
  if (depth > 3 || error == null || typeof error !== "object") return false;

  const e = error as {
    name?: string;
    message?: string;
    code?: unknown;
    cause?: unknown;
    errno?: unknown;
  };

  const code =
    typeof e.code === "string" ? e.code : typeof e.errno === "string" ? e.errno : undefined;
  if (code && RETRYABLE_NETWORK_CODES.has(code)) return true;

  // Classify an explicit cause before treating this error's message as a
  // transient network failure. A wrapper such as `fetch failed` must not retry
  // when the cause is an AbortError or a non-retryable HTTP status.
  if (e.cause && e.cause !== error) {
    if (isAbortError(e.cause)) return false;
    const causeStatus = getHttpStatus(e.cause);
    if (causeStatus !== undefined) {
      if (RETRYABLE_CLIENT_STATUS.has(causeStatus) || causeStatus === 0) return true;
      if (causeStatus >= 500 && causeStatus <= 599) return true;
      if (causeStatus >= 400 && causeStatus <= 499) return false;
    }
    if (isNetworkError(e.cause, depth + 1)) return true;
  }

  // An abort can sit below an intermediate wrapper, so check the whole chain
  // before trusting this error's message.
  if (hasAbortCause(error)) return false;

  if (typeof e.message === "string" && isNetworkMessage(e.message)) return true;
  if (
    e.name === "TypeError" &&
    typeof e.message === "string" &&
    /fetch|network|load failed/i.test(e.message)
  ) {
    return true;
  }

  return false;
}

function isNetworkMessage(message: string): boolean {
  return /fetch failed|failed to fetch|network error|networkerror|load failed|socket hang up|econnreset|etimedout|econnrefused|enotfound|eai_again/i.test(
    message,
  );
}

function nonNegativeInteger(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

function nonNegativeNumber(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, value);
}

function positiveNumber(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback;
  return value;
}

function clampUnitInterval(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function abortSignalOf(agent: AbstractAgent): AbortSignal | undefined {
  const controller = agent.abortController;
  return controller instanceof AbortController ? controller.signal : undefined;
}

function createAbortError(): Error {
  if (typeof DOMException !== "undefined") {
    return new DOMException("The operation was aborted.", "AbortError");
  }
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error) return error;
  return "Run failed";
}

function runErrorFrom(error: unknown): BaseEvent {
  return {
    type: EventType.RUN_ERROR,
    message: errorMessage(error),
    rawEvent: error,
  };
}

/**
 * Opt-in middleware that resubscribes to `next` when a run fails with a
 * transient error, using exponential backoff.
 *
 * Each retry **resends the original run request** with the same `runId` and
 * input. The middleware cannot know whether the receiving endpoint already
 * accepted an earlier attempt whose response was lost. Callers that enable
 * retries must ensure that endpoint is **idempotent / replay-safe** for a
 * repeated POST of the same run (deduplicating by `runId`, or making a
 * duplicate execution harmless). That obligation is independent of
 * {@link RetryMiddlewareConfig.retryAfterEvents}, which only controls whether
 * events already forwarded to the local subscriber may be replayed.
 *
 * Safety: unless `retryAfterEvents` is set, the first forwarded event locks the
 * stream — a later failure is propagated and never retried, so a partial
 * stream cannot be replayed into the subscriber. When `retryAfterEvents` is
 * set, a failed attempt that already emitted events is closed with `RUN_ERROR`
 * before the next attempt starts, so `verifyEvents` (used by `runAgent()`)
 * accepts the following `RUN_STARTED`.
 *
 * Cancellation: unsubscribing the run, or `HttpAgent.abortRun()` while this
 * middleware sits on that agent, cancels a pending backoff immediately and
 * does not start another attempt. That abort is bound to the originating run's
 * `AbortController` at subscribe time, so a later run on the same instance
 * cannot inherit the aborted run's timer.
 */
export class RetryMiddleware extends Middleware {
  private readonly maxRetries: number;
  private readonly initialDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly backoffMultiplier: number;
  private readonly jitter: boolean;
  private readonly retryAfterEvents: boolean;
  private readonly retryable: (error: unknown, attempt: number) => boolean;
  private readonly onRetry?: (info: RetryInfo) => void;
  private readonly random: () => number;
  private readonly sleep?: RetrySleep;
  private readonly scheduler?: SchedulerLike;

  constructor(config: RetryMiddlewareConfig = {}) {
    super();
    this.maxRetries = nonNegativeInteger(config.maxRetries, DEFAULT_RETRY_MAX_RETRIES);
    this.initialDelayMs = nonNegativeNumber(config.initialDelayMs, DEFAULT_RETRY_INITIAL_DELAY_MS);
    this.maxDelayMs = nonNegativeNumber(config.maxDelayMs, DEFAULT_RETRY_MAX_DELAY_MS);
    this.backoffMultiplier = positiveNumber(
      config.backoffMultiplier,
      DEFAULT_RETRY_BACKOFF_MULTIPLIER,
    );
    this.jitter = config.jitter !== false;
    this.retryAfterEvents = config.retryAfterEvents === true;
    this.retryable = config.retryable ?? isRetryableError;
    this.onRetry = config.onRetry;
    this.random = config.random ?? Math.random;
    this.sleep = config.sleep;
    this.scheduler = config.scheduler;
  }

  run(input: RunAgentInput, next: AbstractAgent): Observable<BaseEvent> {
    return new Observable<BaseEvent>((subscriber) => {
      let stopped = false;
      let tries = 0;
      let attemptGeneration = 0;
      let attemptSub: Subscription | undefined;
      let delaySub: Subscription | undefined;
      let delayAbort: AbortController | undefined;
      const abortSignal = abortSignalOf(next);

      const teardownDelay = () => {
        delaySub?.unsubscribe();
        delaySub = undefined;
        if (delayAbort && !delayAbort.signal.aborted) {
          delayAbort.abort();
        }
        delayAbort = undefined;
      };

      const stop = () => {
        stopped = true;
        attemptSub?.unsubscribe();
        attemptSub = undefined;
        teardownDelay();
      };

      const fail = (error: unknown) => {
        if (stopped || subscriber.closed) return;
        stopped = true;
        attemptSub?.unsubscribe();
        attemptSub = undefined;
        teardownDelay();
        subscriber.error(error);
      };

      const delayForAttempt = (attempt: number): number => {
        const exponential =
          this.initialDelayMs * Math.pow(this.backoffMultiplier, Math.max(0, attempt - 1));
        const capped = Math.max(0, Math.min(exponential, this.maxDelayMs));
        if (!this.jitter) return capped;
        return capped * clampUnitInterval(this.random());
      };

      const delay$ = (delayMs: number, signal: AbortSignal): Observable<unknown> => {
        if (this.sleep) {
          return fromRetrySleep(this.sleep, delayMs, signal);
        }
        return timer(delayMs, this.scheduler).pipe(take(1));
      };

      const onAbort = () => {
        fail(createAbortError());
      };

      const runAttempt = () => {
        if (stopped || subscriber.closed || abortSignal?.aborted) return;

        tries += 1;
        let emittedEvents = false;
        let lifecycleClosed = false;
        const generation = ++attemptGeneration;

        attemptSub?.unsubscribe();
        attemptSub = undefined;

        const inner = defer(() => this.runNext(input, next)).subscribe({
          next: (event) => {
            if (stopped || subscriber.closed || generation !== attemptGeneration) return;
            emittedEvents = true;
            if (event.type === EventType.RUN_STARTED) {
              lifecycleClosed = false;
            } else if (
              event.type === EventType.RUN_FINISHED ||
              event.type === EventType.RUN_ERROR
            ) {
              lifecycleClosed = true;
            }
            subscriber.next(event);
          },
          complete: () => {
            if (stopped || subscriber.closed || generation !== attemptGeneration) return;
            subscriber.complete();
          },
          error: (error: unknown) => {
            if (stopped || subscriber.closed || generation !== attemptGeneration) return;

            const nextAttempt = tries;
            if (emittedEvents && !this.retryAfterEvents) {
              fail(error);
              return;
            }
            if (nextAttempt > this.maxRetries) {
              fail(error);
              return;
            }

            let shouldRetry = false;
            try {
              shouldRetry = this.retryable(error, nextAttempt);
            } catch (predicateError) {
              fail(predicateError);
              return;
            }
            if (!shouldRetry) {
              fail(error);
              return;
            }

            if (emittedEvents && this.retryAfterEvents && !lifecycleClosed) {
              subscriber.next(runErrorFrom(error));
              if (stopped || subscriber.closed) return;
            }

            let delayMs = 0;
            try {
              delayMs = delayForAttempt(nextAttempt);
              this.onRetry?.({
                attempt: nextAttempt,
                maxRetries: this.maxRetries,
                delayMs,
                error,
              });
            } catch (hookError) {
              fail(hookError);
              return;
            }

            if (stopped || subscriber.closed) return;

            teardownDelay();
            delayAbort = new AbortController();
            const signal = delayAbort.signal;
            let waitEmitted = false;
            // Register the wait before subscribing: a synchronous emission can start
            // the next attempt, whose own wait must not be overwritten here.
            const waitSub = new Subscription();
            delaySub = waitSub;
            waitSub.add(
              delay$(delayMs, signal).subscribe({
                next: () => {
                  if (stopped || subscriber.closed || signal.aborted) return;
                  waitEmitted = true;
                  teardownDelay();
                  runAttempt();
                },
                complete: () => {
                  if (stopped || subscriber.closed || signal.aborted) return;
                  if (!waitEmitted) {
                    fail(error);
                  }
                },
                error: (delayError: unknown) => {
                  if (stopped || subscriber.closed || signal.aborted) return;
                  fail(delayError);
                },
              }),
            );
          },
        });

        if (stopped || attemptGeneration !== generation) {
          inner.unsubscribe();
          return;
        }
        attemptSub = inner;
      };

      if (abortSignal) {
        if (abortSignal.aborted) {
          fail(createAbortError());
          return stop;
        }
        abortSignal.addEventListener("abort", onAbort);
      }

      runAttempt();
      return () => {
        abortSignal?.removeEventListener("abort", onAbort);
        stop();
      };
    });
  }
}

function fromRetrySleep(
  sleep: RetrySleep,
  delayMs: number,
  signal: AbortSignal,
): Observable<unknown> {
  return new Observable<unknown>((subscriber) => {
    let inner: Subscription | undefined;
    let cancelled = false;

    const onAbort = () => {
      cancelled = true;
      inner?.unsubscribe();
      inner = undefined;
      if (!subscriber.closed) {
        subscriber.complete();
      }
    };

    if (signal.aborted) {
      onAbort();
      return;
    }

    signal.addEventListener("abort", onAbort, { once: true });

    try {
      const result = sleep(delayMs, signal);
      if (isObservable(result)) {
        inner = result.pipe(take(1)).subscribe({
          next: (value) => {
            if (!cancelled) subscriber.next(value);
          },
          error: (err) => {
            if (!cancelled) subscriber.error(err);
          },
          complete: () => {
            if (!cancelled) subscriber.complete();
          },
        });
      } else {
        Promise.resolve(result).then(
          (value) => {
            if (cancelled || subscriber.closed) return;
            subscriber.next(value);
            subscriber.complete();
          },
          (err) => {
            if (cancelled || subscriber.closed) return;
            subscriber.error(err);
          },
        );
      }
    } catch (err) {
      signal.removeEventListener("abort", onAbort);
      subscriber.error(err);
      return;
    }

    return () => {
      cancelled = true;
      signal.removeEventListener("abort", onAbort);
      inner?.unsubscribe();
    };
  });
}
