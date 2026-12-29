import { Observable, from, defer, throwError } from "rxjs";
import { switchMap } from "rxjs/operators";
import { resolveIdleTimeoutMs } from "../agent/types";

export enum HttpEventType {
  HEADERS = "headers",
  DATA = "data",
}

export interface HttpDataEvent {
  type: HttpEventType.DATA;
  data?: Uint8Array;
}

export interface HttpHeadersEvent {
  type: HttpEventType.HEADERS;
  status: number;
  headers: Headers;
}

export type HttpEvent = HttpDataEvent | HttpHeadersEvent;

/**
 * Thrown when `idleTimeoutMs` elapses with no response headers and no body
 * bytes. Distinct from a user `abortRun()`, which remains an AbortError.
 */
export class HttpAgentIdleTimeoutError extends Error {
  readonly code = "IDLE_TIMEOUT" as const;
  readonly idleTimeoutMs: number;

  constructor(idleTimeoutMs: number) {
    super(`HttpAgent idle timeout: no data received for ${idleTimeoutMs}ms`);
    this.name = "HttpAgentIdleTimeoutError";
    this.idleTimeoutMs = idleTimeoutMs;
  }
}

export interface RunHttpRequestOptions {
  /**
   * Abort when headers do not arrive within this many milliseconds, or when no
   * body bytes arrive for this long. Any body chunk — including SSE comment
   * keepalives — resets the timer. Unset means wait indefinitely.
   */
  idleTimeoutMs?: number;
  /**
   * Called after the idle timer fires so the caller can abort the in-flight
   * fetch. Invoked after the timeout error is emitted so a racing AbortError
   * cannot replace it.
   */
  onIdleTimeout?: (error: HttpAgentIdleTimeoutError) => void;
  /**
   * When this signal aborts for a reason other than the idle timeout, the
   * timer is cleared immediately so a later tick cannot report a timeout.
   */
  abortSignal?: AbortSignal;
}

export const runHttpRequest = (
  fetchResponse: () => Promise<Response>,
  options?: RunHttpRequestOptions,
): Observable<HttpEvent> => {
  const idleTimeoutMs = resolveIdleTimeoutMs(options?.idleTimeoutMs);
  if (idleTimeoutMs === undefined) {
    return buildHttpRequest(fetchResponse);
  }

  return withIdleTimeout(
    (onActivity) => buildHttpRequest(fetchResponse, onActivity),
    idleTimeoutMs,
    options,
  );
};

function buildHttpRequest(
  fetchResponse: () => Promise<Response>,
  onActivity?: () => void,
): Observable<HttpEvent> {
  // Defer the fetch so that it's executed when subscribed to
  return defer(() => from(fetchResponse())).pipe(
    switchMap((response) => {
      onActivity?.();
      if (!response.ok) {
        return readHttpError(response, onActivity);
      }
      // Emit headers event first
      const headersEvent: HttpHeadersEvent = {
        type: HttpEventType.HEADERS,
        status: response.status,
        headers: response.headers,
      };

      const reader = response.body?.getReader();
      if (!reader) {
        return throwError(() => new Error("Failed to getReader() from response"));
      }

      return new Observable<HttpEvent>((subscriber) => {
        let settled = false;
        // Emit headers event first
        subscriber.next(headersEvent);

        (async () => {
          try {
            while (!subscriber.closed) {
              const { done, value } = await reader.read();
              if (done) {
                settled = true;
                break;
              }
              onActivity?.();
              // Emit data event instead of raw Uint8Array
              const dataEvent: HttpDataEvent = {
                type: HttpEventType.DATA,
                data: value,
              };
              subscriber.next(dataEvent);
            }
            subscriber.complete();
          } catch (error) {
            settled = true;
            subscriber.error(error);
          }
        })();

        return () => {
          // An errored reader rejects cancel() with the already-delivered
          // stream error. Only early unsubscribe needs cancellation.
          if (settled) return;
          void reader.cancel().catch((error) => {
            if ((error as DOMException)?.name === "AbortError") {
              return;
            }

            // Teardown runs after the subscriber closes: there is no caller
            // to receive a rejection from this cleanup promise.
            console.warn("Failed to cancel HTTP response stream:", error);
          });
        };
      });
    }),
  );
}

// Bound both the decoded payload and the diagnostic copied into the message.
const MAX_ERROR_BODY_BYTES = 64 * 1024;
const MAX_ERROR_MESSAGE_CHARS = 4 * 1024;
const TRUNCATED = " [truncated]";

function errorMessageExcerpt(payload: unknown, text: string): string {
  let detail: string;
  try {
    detail = typeof payload === "string" ? payload : JSON.stringify(payload);
  } catch {
    // Deep JSON can parse successfully but exceed the serializer's stack limit.
    detail = text;
  }
  if (detail.length <= MAX_ERROR_MESSAGE_CHARS) return detail;

  // If a surrogate pair straddles the cutoff, omit the entire code point.
  let end = MAX_ERROR_MESSAGE_CHARS;
  const last = detail.codePointAt(end - 1);
  if (last !== undefined && last > 0xffff) end--;
  return detail.slice(0, end) + TRUNCATED;
}

function readHttpError(response: Response, onActivity?: () => void): Observable<never> {
  return new Observable((subscriber) => {
    const reader = response.body?.getReader();
    let finished = false;
    let cancelled = false;
    const cancel = () => {
      if (reader && !finished && !cancelled) {
        cancelled = true;
        // Cleanup must not replace the HTTP error or produce an unhandled rejection.
        void reader.cancel().catch((error) => {
          if ((error as DOMException)?.name === "AbortError") {
            return;
          }
          console.warn("Failed to cancel HTTP response reader:", error);
        });
      }
    };

    void (async () => {
      let text = "";
      let truncated = false;
      const decoder = new TextDecoder();
      try {
        let bytes = 0;
        if (reader) {
          while (!subscriber.closed) {
            const { done, value } = await reader.read();
            if (subscriber.closed) return;
            if (done) {
              finished = true;
              text += decoder.decode();
              break;
            }
            onActivity?.();
            const accepted = value.subarray(0, MAX_ERROR_BODY_BYTES - bytes);
            text += decoder.decode(accepted, { stream: true });
            bytes += accepted.byteLength;
            if (bytes === MAX_ERROR_BODY_BYTES) {
              // Do not fetch another chunk to probe for EOF, or flush an
              // incomplete UTF-8 character at the preview boundary.
              truncated = true;
              cancel();
              break;
            }
          }
        }
        if (subscriber.closed) return;
        let payload: unknown = text;
        if (truncated) {
          payload = text + TRUNCATED;
        } else if (response.headers.get("content-type")?.includes("application/json")) {
          try {
            payload = JSON.parse(text);
          } catch {
            // Preserve the readable text for non-JSON error responses.
          }
        }
        const excerpt = errorMessageExcerpt(payload, text);
        const error: Error & { status?: number; payload?: unknown } = new Error(
          `HTTP ${response.status}: ${excerpt}`,
        );
        error.status = response.status;
        error.payload = payload;
        subscriber.error(error);
      } catch (error) {
        // Teardown runs synchronously on error. Cancelling an errored reader
        // would report the same read failure again as a cleanup warning.
        finished = true;
        subscriber.error(error);
      } finally {
        cancel();
        reader?.releaseLock();
      }
    })();
    return cancel;
  });
}

/**
 * Arms a timer on subscribe (time-to-headers) and resets it on `onActivity`
 * (response headers, then every body chunk across both 2xx and error responses).
 * Parsed AG-UI events are irrelevant; an SSE `: ping` comment is still a body
 * chunk. Completing, erroring, unsubscribing, or a user abort all clear the
 * timer so it cannot fire after the run ends.
 */
function withIdleTimeout(
  buildSource: (onActivity: () => void) => Observable<HttpEvent>,
  idleTimeoutMs: number,
  options?: RunHttpRequestOptions,
): Observable<HttpEvent> {
  return new Observable<HttpEvent>((subscriber) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const abortSignal = options?.abortSignal;

    const clearIdleTimer = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };

    const isExternallyAborted = () =>
      Boolean(abortSignal?.aborted && !(abortSignal.reason instanceof HttpAgentIdleTimeoutError));

    const armIdleTimer = () => {
      clearIdleTimer();
      if (timedOut || subscriber.closed || isExternallyAborted()) {
        return;
      }
      timer = setTimeout(() => {
        if (timedOut || isExternallyAborted()) {
          return;
        }
        timedOut = true;
        clearIdleTimer();
        const error = new HttpAgentIdleTimeoutError(idleTimeoutMs);
        subscriber.error(error);
        options?.onIdleTimeout?.(error);
      }, idleTimeoutMs);
    };

    const onAbort = () => {
      if (timedOut) return;
      clearIdleTimer();
    };
    abortSignal?.addEventListener("abort", onAbort);

    armIdleTimer();
    const subscription = buildSource(armIdleTimer).subscribe({
      next: (event) => {
        if (timedOut) return;
        subscriber.next(event);
      },
      error: (err) => {
        if (timedOut) return;
        clearIdleTimer();
        subscriber.error(err);
      },
      complete: () => {
        if (timedOut) return;
        clearIdleTimer();
        subscriber.complete();
      },
    });

    return () => {
      abortSignal?.removeEventListener("abort", onAbort);
      clearIdleTimer();
      subscription.unsubscribe();
    };
  });
}
