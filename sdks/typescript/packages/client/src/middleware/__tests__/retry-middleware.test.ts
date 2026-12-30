import { AbstractAgent, HttpAgent } from "@/agent";
import {
  RetryMiddleware,
  isRetryableError,
  DEFAULT_RETRY_MAX_RETRIES,
  DEFAULT_RETRY_INITIAL_DELAY_MS,
} from "@/middleware";
import { BaseEvent, EventType, RunAgentInput } from "@ag-ui/core";
import {
  EMPTY,
  NEVER,
  Observable,
  Subject,
  Subscription,
  of,
  queueScheduler,
  throwError,
  type SchedulerLike,
} from "rxjs";
import { take } from "rxjs/operators";
import { afterEach, describe, expect, it, vi } from "vitest";

const input: RunAgentInput = {
  threadId: "test-thread",
  runId: "test-run",
  tools: [],
  context: [],
  forwardedProps: {},
  state: {},
  messages: [],
};

function httpError(status: number, message = `HTTP ${status}`): Error & { status: number } {
  const error = new Error(message) as Error & { status: number };
  error.status = status;
  return error;
}

function abortError(message = "aborted"): DOMException {
  return new DOMException(message, "AbortError");
}

function instantSleep() {
  return Promise.resolve();
}

class ScriptedAgent extends AbstractAgent {
  public attempts = 0;

  constructor(
    private readonly script: (attempt: number, input: RunAgentInput) => Observable<BaseEvent>,
  ) {
    super({ threadId: "test-thread" });
  }

  run(runInput: RunAgentInput): Observable<BaseEvent> {
    this.attempts += 1;
    return this.script(this.attempts, runInput);
  }
}

function failThenSucceed(
  failTimes: number,
  errorFactory: (attempt: number) => unknown = () => httpError(503),
): ScriptedAgent {
  return new ScriptedAgent((attempt, runInput) => {
    if (attempt <= failTimes) {
      return new Observable((subscriber) => {
        subscriber.error(errorFactory(attempt));
      });
    }
    return of(
      {
        type: EventType.RUN_STARTED,
        threadId: runInput.threadId,
        runId: runInput.runId,
      } as BaseEvent,
      {
        type: EventType.RUN_FINISHED,
        threadId: runInput.threadId,
        runId: runInput.runId,
      } as BaseEvent,
    );
  });
}

function collect(
  source: Observable<BaseEvent>,
): Promise<{ events: BaseEvent[]; error?: unknown; completed: boolean }> {
  return new Promise((resolve) => {
    const events: BaseEvent[] = [];
    source.subscribe({
      next: (event) => events.push(event),
      error: (error) => resolve({ events, error, completed: false }),
      complete: () => resolve({ events, completed: true }),
    });
  });
}

function sseResponse(events: object[]): Response {
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

function jsonErrorResponse(status: number, payload: object = { error: "unavailable" }): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("isRetryableError", () => {
  it.each([500, 502, 503, 504, 429, 408, 0])("retries HTTP %s", (status) => {
    expect(isRetryableError(httpError(status))).toBe(true);
  });

  it.each([400, 401, 403, 404, 409, 422])("does not retry HTTP %s", (status) => {
    expect(isRetryableError(httpError(status))).toBe(false);
  });

  it("retries a 503 whose status lives only in the message", () => {
    expect(isRetryableError(new Error("HTTP 503: unavailable"))).toBe(true);
  });

  it("retries fetch/network TypeErrors and node-style codes", () => {
    expect(isRetryableError(new TypeError("fetch failed"))).toBe(true);
    expect(isRetryableError(new TypeError("Failed to fetch"))).toBe(true);
    expect(isRetryableError(Object.assign(new Error("connect"), { code: "ECONNRESET" }))).toBe(
      true,
    );
    expect(
      isRetryableError(
        Object.assign(new TypeError("fetch failed"), {
          cause: Object.assign(new Error("timeout"), { code: "UND_ERR_CONNECT_TIMEOUT" }),
        }),
      ),
    ).toBe(true);
  });

  it("does not retry AbortError, programming TypeErrors, or unknown errors", () => {
    expect(isRetryableError(abortError())).toBe(false);
    expect(isRetryableError(new TypeError("Cannot read properties of undefined"))).toBe(false);
    expect(isRetryableError(new Error("something else"))).toBe(false);
    expect(isRetryableError(null)).toBe(false);
  });

  it("does not retry a fetch-failed wrapper whose cause is a 401", () => {
    expect(
      isRetryableError(
        Object.assign(new Error("fetch failed"), {
          cause: Object.assign(new Error("unauthorized"), { status: 401 }),
        }),
      ),
    ).toBe(false);
  });

  it.each([
    { status: 401, expected: false },
    { status: 403, expected: false },
    { status: 429, expected: true },
    { status: 503, expected: true },
  ])("honors HTTP $status inside network wrappers", ({ status, expected }) => {
    const cause = httpError(status);
    const coded = Object.assign(new Error("connect"), { code: "ECONNRESET", cause });
    const nested = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("wrapper"), { cause }),
    });

    expect(isRetryableError(coded)).toBe(expected);
    expect(isRetryableError(nested)).toBe(expected);
  });

  it("does not retry a fetch-failed wrapper whose cause is AbortError", () => {
    expect(
      isRetryableError(Object.assign(new Error("fetch failed"), { cause: abortError() })),
    ).toBe(false);
  });

  it("does not retry a fetch-failed wrapper with an AbortError deeper in the cause chain", () => {
    const wrapper = Object.assign(new Error("wrapper"), { cause: abortError() });
    expect(isRetryableError(Object.assign(new TypeError("fetch failed"), { cause: wrapper }))).toBe(
      false,
    );
  });

  it.each([
    [
      "a network code with an abort cause",
      () => Object.assign(new Error("connect"), { code: "ECONNRESET", cause: abortError() }),
    ],
    ["a 503 with an abort cause", () => Object.assign(httpError(503), { cause: abortError() })],
    [
      "a fetch-failed wrapper whose 503 cause has an abort cause",
      () =>
        Object.assign(new TypeError("fetch failed"), {
          cause: Object.assign(httpError(503), { cause: abortError() }),
        }),
    ],
  ])("does not retry %s", (_name, makeError) => {
    expect(isRetryableError(makeError())).toBe(false);
  });

  it.each([
    [
      "a network code with a plain cause",
      () => Object.assign(new Error("connect"), { code: "ECONNRESET", cause: new Error("inner") }),
    ],
    [
      "a fetch-failed wrapper with a 503 cause",
      () => Object.assign(new TypeError("fetch failed"), { cause: httpError(503) }),
    ],
  ])("still retries %s", (_name, makeError) => {
    expect(isRetryableError(makeError())).toBe(true);
  });

  it("classifies a fetch-failed wrapper whose cause chain is cyclic", () => {
    const inner: Error & { cause?: unknown } = new Error("inner");
    const outer = Object.assign(new TypeError("fetch failed"), { cause: inner });
    inner.cause = outer;
    expect(isRetryableError(outer)).toBe(true);
  });

  it("retries a fetch-failed wrapper whose cause is UND_ERR_CONNECT_TIMEOUT", () => {
    expect(
      isRetryableError(
        Object.assign(new TypeError("fetch failed"), {
          cause: Object.assign(new Error("timeout"), { code: "UND_ERR_CONNECT_TIMEOUT" }),
        }),
      ),
    ).toBe(true);
  });

  it("does not retry an abort even when a status is attached", () => {
    const error = abortError() as DOMException & { status: number };
    error.status = 503;
    expect(isRetryableError(error)).toBe(false);
  });
});

describe("RetryMiddleware", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("succeeds on the first try with zero delay and no onRetry", async () => {
    const sleep = vi.fn(instantSleep);
    const onRetry = vi.fn();
    const agent = failThenSucceed(0);
    const middleware = new RetryMiddleware({ sleep, onRetry, jitter: false });

    const result = await collect(middleware.run(input, agent));

    expect(result.completed).toBe(true);
    expect(result.error).toBeUndefined();
    expect(agent.attempts).toBe(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(onRetry).not.toHaveBeenCalled();
    expect(result.events.map((event) => event.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.RUN_FINISHED,
    ]);
  });

  it("retries transient failures and succeeds on attempt N with exponential backoff", async () => {
    const delays: number[] = [];
    const agent = failThenSucceed(3);
    const middleware = new RetryMiddleware({
      maxRetries: 3,
      initialDelayMs: 500,
      backoffMultiplier: 2,
      maxDelayMs: 10_000,
      jitter: false,
      sleep: (delayMs) => {
        delays.push(delayMs);
        return Promise.resolve();
      },
    });

    const result = await collect(middleware.run(input, agent));

    expect(result.completed).toBe(true);
    expect(agent.attempts).toBe(4);
    expect(delays).toEqual([500, 1000, 2000]);
    expect(result.events.map((event) => event.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.RUN_FINISHED,
    ]);
  });

  it("caps exponential delay at maxDelayMs before jitter", async () => {
    const delays: number[] = [];
    const agent = failThenSucceed(4);
    const middleware = new RetryMiddleware({
      maxRetries: 4,
      initialDelayMs: 500,
      backoffMultiplier: 2,
      maxDelayMs: 1500,
      jitter: false,
      sleep: (delayMs) => {
        delays.push(delayMs);
        return Promise.resolve();
      },
    });

    const result = await collect(middleware.run(input, agent));

    expect(result.completed).toBe(true);
    expect(delays).toEqual([500, 1000, 1500, 1500]);
  });

  it("applies full jitter as random() * exponentialDelay", async () => {
    const delays: number[] = [];
    const random = vi.fn().mockReturnValueOnce(0.5).mockReturnValueOnce(1);
    const agent = failThenSucceed(2);
    const middleware = new RetryMiddleware({
      maxRetries: 2,
      initialDelayMs: 1000,
      backoffMultiplier: 2,
      jitter: true,
      random,
      sleep: (delayMs) => {
        delays.push(delayMs);
        return Promise.resolve();
      },
    });

    await collect(middleware.run(input, agent));

    expect(delays).toEqual([500, 2000]);
    expect(random).toHaveBeenCalledTimes(2);
  });

  it("stops after maxRetries and propagates the final error", async () => {
    const errors = [httpError(503, "first"), httpError(502, "second"), httpError(500, "final")];
    const agent = failThenSucceed(99, (attempt) => errors[Math.min(attempt, errors.length) - 1]);
    const middleware = new RetryMiddleware({
      maxRetries: 2,
      jitter: false,
      sleep: instantSleep,
    });

    const result = await collect(middleware.run(input, agent));

    expect(result.completed).toBe(false);
    expect(agent.attempts).toBe(3);
    expect(result.error).toBe(errors[2]);
    expect((result.error as Error).message).toBe("final");
    expect(result.events).toEqual([]);
  });

  it("does not retry AbortError", async () => {
    const error = abortError();
    const agent = failThenSucceed(99, () => error);
    const middleware = new RetryMiddleware({
      maxRetries: 3,
      jitter: false,
      sleep: instantSleep,
    });

    const result = await collect(middleware.run(input, agent));

    expect(agent.attempts).toBe(1);
    expect(result.error).toBe(error);
  });

  it.each([400, 401, 403, 404])("does not retry HTTP %s", async (status) => {
    const error = httpError(status);
    const agent = failThenSucceed(99, () => error);
    const middleware = new RetryMiddleware({ maxRetries: 3, jitter: false, sleep: instantSleep });

    const result = await collect(middleware.run(input, agent));

    expect(agent.attempts).toBe(1);
    expect(result.error).toBe(error);
  });

  it("does not retry when custom retryable returns false", async () => {
    const error = httpError(503);
    const retryable = vi.fn().mockReturnValue(false);
    const agent = failThenSucceed(99, () => error);
    const middleware = new RetryMiddleware({
      retryable,
      maxRetries: 3,
      jitter: false,
      sleep: instantSleep,
    });

    const result = await collect(middleware.run(input, agent));

    expect(retryable).toHaveBeenCalledTimes(1);
    expect(retryable).toHaveBeenCalledWith(error, 1);
    expect(agent.attempts).toBe(1);
    expect(result.error).toBe(error);
  });

  it("retries a non-default error when custom retryable returns true", async () => {
    const error = httpError(400);
    const agent = failThenSucceed(1, () => error);
    const middleware = new RetryMiddleware({
      retryable: () => true,
      jitter: false,
      sleep: instantSleep,
    });

    const result = await collect(middleware.run(input, agent));

    expect(result.completed).toBe(true);
    expect(agent.attempts).toBe(2);
  });

  it("does not retry after events when retryAfterEvents is false (default)", async () => {
    const error = httpError(503);
    const agent = new ScriptedAgent((attempt, runInput) => {
      return new Observable((subscriber) => {
        subscriber.next({
          type: EventType.RUN_STARTED,
          threadId: runInput.threadId,
          runId: runInput.runId,
        });
        subscriber.error(error);
      });
    });
    const onRetry = vi.fn();
    const middleware = new RetryMiddleware({
      maxRetries: 3,
      jitter: false,
      sleep: instantSleep,
      onRetry,
    });

    const result = await collect(middleware.run(input, agent));

    expect(agent.attempts).toBe(1);
    expect(onRetry).not.toHaveBeenCalled();
    expect(result.events).toHaveLength(1);
    expect(result.events[0].type).toBe(EventType.RUN_STARTED);
    expect(result.error).toBe(error);
  });

  it("retries after events when retryAfterEvents is true, duplicating the prefix", async () => {
    const error = httpError(503);
    const agent = new ScriptedAgent((attempt, runInput) => {
      return new Observable((subscriber) => {
        subscriber.next({
          type: EventType.RUN_STARTED,
          threadId: runInput.threadId,
          runId: `attempt-${attempt}`,
        });
        if (attempt === 1) {
          subscriber.error(error);
          return;
        }
        subscriber.next({
          type: EventType.RUN_FINISHED,
          threadId: runInput.threadId,
          runId: `attempt-${attempt}`,
        });
        subscriber.complete();
      });
    });
    const middleware = new RetryMiddleware({
      retryAfterEvents: true,
      jitter: false,
      sleep: instantSleep,
    });

    const result = await collect(middleware.run(input, agent));

    expect(result.completed).toBe(true);
    expect(agent.attempts).toBe(2);
    expect(result.events.map((event) => event.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.RUN_ERROR,
      EventType.RUN_STARTED,
      EventType.RUN_FINISHED,
    ]);
    expect(result.events.map((event) => (event as unknown as { runId?: string }).runId)).toEqual([
      "attempt-1",
      undefined,
      "attempt-2",
      "attempt-2",
    ]);
    expect((result.events[1] as { message?: string }).message).toBe("HTTP 503");
  });

  it("calls onRetry with attempt, delay, maxRetries, and the error", async () => {
    const first = httpError(429, "slow down");
    const second = httpError(503, "unavailable");
    const infos: Array<{
      attempt: number;
      maxRetries: number;
      delayMs: number;
      error: unknown;
    }> = [];
    const agent = failThenSucceed(2, (attempt) => (attempt === 1 ? first : second));
    const middleware = new RetryMiddleware({
      maxRetries: 5,
      initialDelayMs: 100,
      backoffMultiplier: 3,
      jitter: false,
      sleep: instantSleep,
      onRetry: (info) => infos.push({ ...info }),
    });

    await collect(middleware.run(input, agent));

    expect(infos).toEqual([
      { attempt: 1, maxRetries: 5, delayMs: 100, error: first },
      { attempt: 2, maxRetries: 5, delayMs: 300, error: second },
    ]);
  });

  it("cancels a pending injectable backoff and never starts another attempt on unsubscribe", async () => {
    const gate = new Subject<void>();
    const agent = failThenSucceed(99);
    const middleware = new RetryMiddleware({
      jitter: false,
      sleep: () => gate.pipe(take(1)),
    });

    const errors: unknown[] = [];
    const subscription = middleware.run(input, agent).subscribe({
      error: (error) => errors.push(error),
    });

    await Promise.resolve();
    expect(agent.attempts).toBe(1);

    subscription.unsubscribe();
    gate.next();
    await Promise.resolve();
    await Promise.resolve();

    expect(agent.attempts).toBe(1);
    expect(errors).toEqual([]);
  });

  it("cancels the default timer backoff on unsubscribe", async () => {
    vi.useFakeTimers();
    const agent = failThenSucceed(99);
    const middleware = new RetryMiddleware({
      jitter: false,
      initialDelayMs: 5_000,
      maxRetries: 3,
    });

    const errors: unknown[] = [];
    const subscription = middleware.run(input, agent).subscribe({
      error: (error) => errors.push(error),
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(agent.attempts).toBe(1);

    subscription.unsubscribe();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(agent.attempts).toBe(1);
    expect(errors).toEqual([]);
  });

  it("uses the injected scheduler for the default backoff timer", async () => {
    const scheduledDelays: number[] = [];
    const agent = failThenSucceed(1);
    const scheduler: SchedulerLike = {
      now: () => Date.now(),
      schedule(work, delay = 0, state) {
        scheduledDelays.push(delay);
        const handle = setTimeout(() => {
          (work as (value?: unknown) => void)(state);
        }, 0);
        return new Subscription(() => clearTimeout(handle));
      },
    };
    const middleware = new RetryMiddleware({
      jitter: false,
      initialDelayMs: 250,
      maxRetries: 1,
      scheduler,
    });

    const result = await collect(middleware.run(input, agent));

    expect(result.completed).toBe(true);
    expect(scheduledDelays).toEqual([250]);
    expect(agent.attempts).toBe(2);
  });

  it("works end-to-end on AbstractAgent via .use()", async () => {
    const agent = failThenSucceed(2);
    agent.use(
      new RetryMiddleware({
        jitter: false,
        sleep: instantSleep,
        maxRetries: 3,
      }),
    );

    const { newMessages } = await agent.runAgent({ runId: "test-run" });

    expect(agent.attempts).toBe(3);
    expect(newMessages).toEqual([]);
  });

  it("works end-to-end on HttpAgent via .use() against transient HTTP failures", async () => {
    let calls = 0;
    const fetch = vi.fn(async () => {
      calls += 1;
      if (calls < 3) {
        return jsonErrorResponse(503);
      }
      return sseResponse([
        { type: "RUN_STARTED", threadId: "http-thread", runId: "http-run" },
        { type: "RUN_FINISHED", threadId: "http-thread", runId: "http-run" },
      ]);
    });

    const agent = new HttpAgent({
      url: "https://example.test/agent",
      threadId: "http-thread",
      fetch,
    });
    agent.use(
      new RetryMiddleware({
        jitter: false,
        sleep: instantSleep,
        maxRetries: 3,
      }),
    );

    const seen: BaseEvent[] = [];
    await agent.runAgent(
      { runId: "http-run" },
      {
        onEvent: ({ event }) => {
          seen.push(event);
        },
      },
    );

    expect(calls).toBe(3);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(seen.map((event) => event.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.RUN_FINISHED,
    ]);
  });

  it("exposes the documented default maxRetries", () => {
    expect(DEFAULT_RETRY_MAX_RETRIES).toBe(3);
    expect(DEFAULT_RETRY_INITIAL_DELAY_MS).toBe(500);
  });

  it("routes a synchronous throw from next.run() on a retry into the error stream", async () => {
    const agent = new ScriptedAgent((attempt) => {
      if (attempt === 1) {
        return new Observable((subscriber) => {
          subscriber.error(httpError(503));
        });
      }
      throw new Error("sync boom");
    });
    const middleware = new RetryMiddleware({
      jitter: false,
      sleep: instantSleep,
      maxRetries: 3,
    });

    const result = await collect(middleware.run(input, agent));

    expect(agent.attempts).toBe(2);
    expect(result.completed).toBe(false);
    expect((result.error as Error).message).toBe("sync boom");
  });

  it("retries when next.run() throws a retryable error synchronously", async () => {
    const agent = new ScriptedAgent((attempt, runInput) => {
      if (attempt < 3) {
        throw httpError(503, `sync ${attempt}`);
      }
      return of(
        {
          type: EventType.RUN_STARTED,
          threadId: runInput.threadId,
          runId: runInput.runId,
        } as BaseEvent,
        {
          type: EventType.RUN_FINISHED,
          threadId: runInput.threadId,
          runId: runInput.runId,
        } as BaseEvent,
      );
    });
    const middleware = new RetryMiddleware({
      jitter: false,
      sleep: instantSleep,
      maxRetries: 3,
    });

    const result = await collect(middleware.run(input, agent));

    expect(result.completed).toBe(true);
    expect(agent.attempts).toBe(3);
  });

  it("does not let a synchronously closed attempt overwrite the active subscription", async () => {
    const teardowns: number[] = [];
    const agent = new ScriptedAgent((attempt) => {
      return new Observable((subscriber) => {
        if (attempt === 1) {
          subscriber.error(httpError(503));
          return () => {
            teardowns.push(1);
          };
        }
        return () => {
          teardowns.push(attempt);
        };
      });
    });
    const middleware = new RetryMiddleware({
      jitter: false,
      maxRetries: 3,
      sleep: () => of(undefined),
    });

    const subscription = middleware.run(input, agent).subscribe({
      error: () => {},
    });

    expect(agent.attempts).toBe(2);
    expect(teardowns).toEqual([1]);

    subscription.unsubscribe();
    expect(teardowns).toEqual([1, 2]);
  });

  it("fails the run when random() throws while computing backoff", async () => {
    const rngError = new Error("rng failed");
    const agent = failThenSucceed(99);
    const middleware = new RetryMiddleware({
      jitter: true,
      random: () => {
        throw rngError;
      },
      sleep: instantSleep,
    });

    const result = await collect(middleware.run(input, agent));

    expect(agent.attempts).toBe(1);
    expect(result.error).toBe(rngError);
  });

  it("does not start backoff when onRetry unsubscribes the run", async () => {
    const sleep = vi.fn(() => of(undefined));
    const runSub: { current?: Subscription } = {};
    const agent = new ScriptedAgent(
      () =>
        new Observable((subscriber) => {
          queueMicrotask(() => subscriber.error(httpError(503)));
        }),
    );
    const middleware = new RetryMiddleware({
      jitter: false,
      sleep,
      onRetry: () => runSub.current?.unsubscribe(),
    });

    runSub.current = middleware.run(input, agent).subscribe({
      error: () => {},
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(agent.attempts).toBe(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("propagates the attempt error when sleep completes without emitting", async () => {
    const error = httpError(503);
    const agent = failThenSucceed(99, () => error);
    const middleware = new RetryMiddleware({
      jitter: false,
      maxRetries: 3,
      sleep: () => EMPTY,
    });

    const result = await collect(middleware.run(input, agent));

    expect(agent.attempts).toBe(1);
    expect(result.completed).toBe(false);
    expect(result.error).toBe(error);
  });

  it("retryAfterEvents works through .use() and runAgent() after a partial RUN_STARTED", async () => {
    const agent = new ScriptedAgent((attempt, runInput) => {
      return new Observable((subscriber) => {
        subscriber.next({
          type: EventType.RUN_STARTED,
          threadId: runInput.threadId,
          runId: runInput.runId,
        });
        if (attempt === 1) {
          subscriber.error(httpError(503));
          return;
        }
        subscriber.next({
          type: EventType.RUN_FINISHED,
          threadId: runInput.threadId,
          runId: runInput.runId,
        });
        subscriber.complete();
      });
    });
    agent.use(
      new RetryMiddleware({
        retryAfterEvents: true,
        jitter: false,
        sleep: instantSleep,
        maxRetries: 3,
      }),
    );

    const seen: BaseEvent[] = [];
    const { newMessages } = await agent.runAgent(
      { runId: "test-run" },
      {
        onEvent: ({ event }) => {
          seen.push(event);
        },
      },
    );

    expect(agent.attempts).toBe(2);
    expect(newMessages).toEqual([]);
    expect(seen.map((event) => event.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.RUN_ERROR,
      EventType.RUN_STARTED,
      EventType.RUN_FINISHED,
    ]);
  });

  it("closes a second sequential run that fails after the first one finished", async () => {
    const agent = new ScriptedAgent((attempt, runInput) => {
      const started = (runId: string): BaseEvent => ({
        type: EventType.RUN_STARTED,
        threadId: runInput.threadId,
        runId,
      });
      const finished = (runId: string): BaseEvent => ({
        type: EventType.RUN_FINISHED,
        threadId: runInput.threadId,
        runId,
      });
      return new Observable((subscriber) => {
        subscriber.next(started("run-a"));
        subscriber.next(finished("run-a"));
        subscriber.next(started("run-b"));
        if (attempt === 1) {
          subscriber.error(httpError(503));
          return;
        }
        subscriber.next(finished("run-b"));
        subscriber.complete();
      });
    });
    agent.use(
      new RetryMiddleware({
        retryAfterEvents: true,
        jitter: false,
        sleep: instantSleep,
        maxRetries: 3,
      }),
    );

    const seen: EventType[] = [];
    await agent.runAgent(
      { runId: "run-a" },
      {
        onEvent: ({ event }) => {
          seen.push(event.type);
        },
      },
    );

    expect(agent.attempts).toBe(2);
    expect(seen).toEqual([
      EventType.RUN_STARTED,
      EventType.RUN_FINISHED,
      EventType.RUN_STARTED,
      EventType.RUN_ERROR,
      EventType.RUN_STARTED,
      EventType.RUN_FINISHED,
      EventType.RUN_STARTED,
      EventType.RUN_FINISHED,
    ]);
  });

  it("clears a pending backoff timer registered during a synchronous wait", () => {
    vi.useFakeTimers();
    const agent = failThenSucceed(99);
    // queueScheduler runs a zero delay synchronously and a positive one on a timer.
    const randomValues = [0, 1];
    const middleware = new RetryMiddleware({
      initialDelayMs: 1000,
      random: () => randomValues.shift() ?? 1,
      scheduler: queueScheduler,
    });

    const subscription = middleware.run(input, agent).subscribe({ error: () => {} });
    expect(agent.attempts).toBe(2);
    expect(vi.getTimerCount()).toBe(1);

    subscription.unsubscribe();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not retry A under B's controller when B starts during backoff", async () => {
    const gate = new Subject<void>();
    const posts: string[] = [];
    const agent = new HttpAgent({
      url: "https://example.test/agent",
      threadId: "http-thread",
      fetch: async (_url, init) => {
        const { runId } = JSON.parse(String(init.body)) as { runId: string };
        posts.push(runId);
        if (runId === "run-a") return jsonErrorResponse(503);
        return sseResponse([
          { type: "RUN_STARTED", threadId: "http-thread", runId },
          { type: "RUN_FINISHED", threadId: "http-thread", runId },
        ]);
      },
    });
    const sleep = vi.fn(() => gate);
    agent.use(new RetryMiddleware({ maxRetries: 1, sleep }));

    const runA = agent.runAgent({ runId: "run-a" });
    await vi.waitFor(() => expect(sleep).toHaveBeenCalledOnce());
    await agent.runAgent({ runId: "run-b" });
    gate.next();

    await expect(runA).rejects.toMatchObject({ status: 503 });
    expect(posts).toEqual(["run-a", "run-b"]);
  });

  it("abortRun during backoff cancels retry even if another run starts after", async () => {
    const gate = new Subject<void>();
    const posts: string[] = [];
    let enteredBackoff = false;
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = String(init?.body ?? "");
      posts.push(body);
      const parsed = JSON.parse(body) as { runId: string };
      if (parsed.runId === "run-a") {
        return jsonErrorResponse(503);
      }
      return sseResponse([
        { type: "RUN_STARTED", threadId: "http-thread", runId: parsed.runId },
        { type: "RUN_FINISHED", threadId: "http-thread", runId: parsed.runId },
      ]);
    });

    const agent = new HttpAgent({
      url: "https://example.test/agent",
      threadId: "http-thread",
      fetch,
    });
    agent.use(
      new RetryMiddleware({
        jitter: false,
        sleep: () => gate.pipe(take(1)),
        maxRetries: 3,
        onRetry: () => {
          enteredBackoff = true;
        },
      }),
    );

    const runA = agent.runAgent({ runId: "run-a" });
    await vi.waitFor(() => expect(enteredBackoff).toBe(true));
    expect(posts.filter((body) => body.includes('"runId":"run-a"')).length).toBe(1);

    agent.abortRun();
    const runB = agent.runAgent({ runId: "run-b" });
    gate.next();

    await expect(runA).resolves.toEqual(expect.objectContaining({ newMessages: [] }));
    await expect(runB).resolves.toEqual(expect.objectContaining({ newMessages: [] }));

    expect(posts.filter((body) => body.includes('"runId":"run-a"')).length).toBe(1);
    expect(posts.some((body) => body.includes('"runId":"run-b"'))).toBe(true);
  });

  it("abortRun during a legacy bridged run's backoff cancels its retry", async () => {
    const gate = new Subject<void>();
    const posts: string[] = [];
    let enteredBackoff = false;
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const { runId } = JSON.parse(String(init?.body ?? "")) as { runId: string };
      posts.push(runId);
      if (runId === "run-a") {
        return jsonErrorResponse(503);
      }
      return sseResponse([
        { type: "RUN_STARTED", threadId: "http-thread", runId },
        { type: "RUN_FINISHED", threadId: "http-thread", runId },
      ]);
    });

    const agent = new HttpAgent({
      url: "https://example.test/agent",
      threadId: "http-thread",
      fetch,
    });
    agent.use(
      new RetryMiddleware({
        jitter: false,
        sleep: () => gate.pipe(take(1)),
        maxRetries: 3,
        onRetry: () => {
          enteredBackoff = true;
        },
      }),
    );

    const onError = vi.fn();
    const runA = agent
      .legacy_to_be_removed_runAgentBridged({ runId: "run-a" })
      .subscribe({ error: onError });
    await vi.waitFor(() => expect(enteredBackoff).toBe(true));

    agent.abortRun();
    const runB = agent.runAgent({ runId: "run-b" });
    gate.next();
    await runB;

    expect(posts).toEqual(["run-a", "run-b"]);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toMatchObject({ name: "AbortError" });
    runA.unsubscribe();
  });

  it("lets a subclass keep its own private abortController", async () => {
    // LangChainAgent declares this field privately. A public member with the
    // same name on AbstractAgent would stop such a subclass from compiling.
    class PrivateControllerAgent extends AbstractAgent {
      private abortController?: AbortController = new AbortController();
      attempts = 0;

      override abortRun() {
        this.abortController?.abort();
      }

      run(): Observable<BaseEvent> {
        this.attempts++;
        return throwError(() => new TypeError("fetch failed"));
      }
    }

    const onRetry = vi.fn();
    const agent = new PrivateControllerAgent();
    agent.use(new RetryMiddleware({ jitter: false, sleep: () => NEVER, onRetry }));
    const onError = vi.fn();
    const run = agent.runAgent({}, { onRunFailed: onError }).catch(() => {});
    await vi.waitFor(() => expect(onRetry).toHaveBeenCalledTimes(1));

    agent.abortRun();
    await run;

    expect(agent.attempts).toBe(1);
  });
});
