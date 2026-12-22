/**
 * Keepalive events for a run that has gone quiet.
 *
 * A run can say nothing for a long time while a tool works: a job submitted to
 * a compute cluster may take an hour to come back. Hosts, proxies and load
 * balancers read a silent stream as a dead connection and cut it, so while a
 * run is open and nothing has been sent for the interval, the adapter sends a
 * `CUSTOM` event named {@link HEARTBEAT_EVENT_NAME}.
 *
 * Why a `CUSTOM` event and not an SSE comment (`: keep-alive`): a comment keeps
 * the TCP connection and byte-counting proxies busy, but never reaches an AG-UI
 * client as an event, so a host that watches for events (rather than bytes)
 * still sees a silent run. A `CUSTOM` event does both. It is not dropped by
 * clients: the TypeScript client forwards every `CUSTOM` event to
 * `onCustomEvent`, so subscribers should ignore names they do not recognise and
 * treat this one as a transport keepalive that says nothing about tool
 * progress. `CUSTOM` may appear anywhere within an open run; it is never sent
 * before `RUN_STARTED` or after `RUN_FINISHED`/`RUN_ERROR`.
 */

import { Observable } from "rxjs";
import { EventType } from "@ag-ui/client";
import type { CustomEvent } from "@ag-ui/core";

/** Name of the keepalive `CUSTOM` event. Subscribers that do not handle it should ignore it. */
export const HEARTBEAT_EVENT_NAME = "claude:heartbeat";

/** Environment variable (seconds) that sets the interval when the config does not. */
export const HEARTBEAT_ENV_VAR = "AG_UI_HEARTBEAT_SECONDS";

/** Default quiet time before a keepalive is sent. */
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;

/**
 * Smallest interval accepted (other than `0`, which turns heartbeats off). A
 * keepalive only has to beat a proxy's idle timeout, which is measured in tens
 * of seconds; a sub-second interval would flood the stream instead.
 */
export const MIN_HEARTBEAT_INTERVAL_MS = 1_000;

/**
 * Largest interval accepted: the longest delay `setTimeout` honours. Node
 * resets a longer one to 1 ms (with a `TimeoutOverflowWarning`), which would
 * send a keepalive every millisecond.
 */
export const MAX_HEARTBEAT_INTERVAL_MS = 2_147_483_647;

/**
 * The only form `AG_UI_HEARTBEAT_SECONDS` takes, here and in the Python
 * adapter: ASCII digits with an optional fraction (`15`, `2.5`). No sign,
 * exponent, hex/binary/octal prefix, underscore or non-ASCII digit, which the
 * two languages' own number parsers would read differently.
 */
const ENV_SECONDS = /^[0-9]+(?:\.[0-9]+)?$/;

function inRange(ms: number): boolean {
  return (
    ms === 0 ||
    (ms >= MIN_HEARTBEAT_INTERVAL_MS && ms <= MAX_HEARTBEAT_INTERVAL_MS)
  );
}

/**
 * The keepalive interval in ms: `value`, else `AG_UI_HEARTBEAT_SECONDS`, else
 * 30 s. `null` counts as unset, as it does for `queryTimeoutMs`. `0` disables;
 * anything else must be from 1 s to {@link MAX_HEARTBEAT_INTERVAL_MS}. The env
 * var must be plain decimal seconds (`15`, `2.5`); surrounding whitespace is
 * ignored, and an empty or blank value counts as unset. Throws on a bad value.
 */
export function resolveHeartbeatIntervalMs(
  value: number | null | undefined,
  env: Record<string, string | undefined> = typeof process === "undefined"
    ? {}
    : process.env,
): number {
  if (value !== undefined && value !== null) {
    if (typeof value !== "number" || !inRange(value)) {
      throw new Error(
        `heartbeatIntervalMs must be 0 (heartbeats off) or a number of ms at least ${MIN_HEARTBEAT_INTERVAL_MS} and at most ${MAX_HEARTBEAT_INTERVAL_MS}; got ${value}`,
      );
    }
    return value;
  }
  const raw = env[HEARTBEAT_ENV_VAR]?.trim();
  if (!raw) return DEFAULT_HEARTBEAT_INTERVAL_MS;
  // Range-checked in seconds, as Python checks it, so the bounds agree to the
  // last bit.
  const seconds = ENV_SECONDS.test(raw) ? Number(raw) : NaN;
  if (
    !(
      seconds === 0 ||
      (seconds >= MIN_HEARTBEAT_INTERVAL_MS / 1000 &&
        seconds <= MAX_HEARTBEAT_INTERVAL_MS / 1000)
    )
  ) {
    throw new Error(
      `${HEARTBEAT_ENV_VAR} must be 0 (heartbeats off) or plain decimal seconds at least ${MIN_HEARTBEAT_INTERVAL_MS / 1000} second and at most ${MAX_HEARTBEAT_INTERVAL_MS / 1000}; got ${JSON.stringify(raw)}`,
    );
  }
  return seconds * 1000;
}

export function heartbeatEvent(): CustomEvent {
  return { type: EventType.CUSTOM, name: HEARTBEAT_EVENT_NAME, value: {} };
}

/**
 * Pass `source` through, adding a keepalive after each `intervalMs` of quiet in
 * an open run. The source's events are never delayed or reordered. `0` returns
 * `source` itself. Unsubscribing clears the timer and tears down the source.
 * `intervalMs` is not checked here: {@link resolveHeartbeatIntervalMs} does.
 */
export function withHeartbeat<T extends { type: unknown }>(
  source: Observable<T>,
  intervalMs: number,
): Observable<T | CustomEvent> {
  if (!intervalMs) return source;
  return new Observable<T | CustomEvent>((subscriber) => {
    let runOpen = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const disarm = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    };
    const arm = () => {
      disarm();
      if (!runOpen || subscriber.closed) return;
      timer = setTimeout(beat, intervalMs);
      // Never the reason a process stays up; the run itself keeps it busy.
      (timer as { unref?: () => void }).unref?.();
    };
    function beat() {
      timer = undefined;
      if (!runOpen || subscriber.closed) return;
      subscriber.next(heartbeatEvent());
      arm();
    }

    const inner = source.subscribe({
      next: (event) => {
        if (event.type === EventType.RUN_STARTED) runOpen = true;
        else if (
          event.type === EventType.RUN_FINISHED ||
          event.type === EventType.RUN_ERROR
        )
          runOpen = false;
        subscriber.next(event);
        arm();
      },
      error: (error) => {
        runOpen = false;
        disarm();
        subscriber.error(error);
      },
      complete: () => {
        runOpen = false;
        disarm();
        subscriber.complete();
      },
    });

    return () => {
      runOpen = false;
      disarm();
      inner.unsubscribe();
    };
  });
}
