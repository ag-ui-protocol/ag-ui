import { EventType } from "@ag-ui/core";
import { expect, it, vi } from "vitest";
import { HttpAgent } from "../http";
import type { HttpAgentFetchFn } from "../types";

it("a detached run must not abort its replacement at the old idle deadline", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  vi.spyOn(console, "error").mockImplementation(() => {});
  const enc = new TextEncoder();
  const bodies: Array<{ push(chunk: Uint8Array): void; cancel: ReturnType<typeof vi.fn> }> = [];
  const signals: AbortSignal[] = [];
  const controllers: AbortController[] = [];
  const handled: Promise<unknown>[] = [];
  const bAbortEvents: string[] = [];

  const fetchFixture: HttpAgentFetchFn = (_url, init) => {
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        streamController = c;
      },
      cancel,
    });
    const signal = init.signal!;
    signals.push(signal);
    const abort = () => {
      try {
        // Same body-abort fixture behavior as the PR's existing focused tests.
        streamController.error(new DOMException("The operation was aborted.", "AbortError"));
      } catch {
        /* already closed or errored */
      }
    };
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    bodies.push({ push: (chunk) => streamController.enqueue(chunk), cancel });
    return Promise.resolve(
      new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
    );
  };
  const frame = (event: object) => enc.encode("data: " + JSON.stringify(event) + "\n\n");
  const agent = new HttpAgent({
    url: "https://example.test/no-network-fixture",
    threadId: "idle-detach-thread",
    idleTimeoutMs: 2_000,
    fetch: fetchFixture,
  });

  try {
    const a = agent.runAgent({ runId: "A" });
    handled.push(
      a.then(
        () => "resolved",
        (error) => ({ rejected: String(error) }),
      ),
    );
    controllers.push(agent.abortController);
    await vi.advanceTimersByTimeAsync(0);
    expect(bodies).toHaveLength(1);
    bodies[0].push(frame({ type: EventType.RUN_STARTED, threadId: agent.threadId, runId: "A" }));
    await vi.advanceTimersByTimeAsync(0);

    await vi.advanceTimersByTimeAsync(500);
    await agent.detachActiveRun();
    expect(await handled[0]).toBe("resolved");

    const b = agent.runAgent(
      { runId: "B" },
      {
        onRunErrorEvent: ({ event }) => {
          bAbortEvents.push(event.code ?? "");
        },
      },
    );
    handled.push(
      b.then(
        () => "resolved",
        (error) => ({ rejected: String(error) }),
      ),
    );
    controllers.push(agent.abortController);
    await vi.advanceTimersByTimeAsync(0);
    expect(bodies).toHaveLength(2);
    expect(signals[0]).not.toBe(signals[1]);
    bodies[1].push(frame({ type: EventType.RUN_STARTED, threadId: agent.threadId, runId: "B" }));
    await vi.advanceTimersByTimeAsync(0);

    await vi.advanceTimersByTimeAsync(1_000); // t=1500: B is demonstrably live.
    bodies[1].push(enc.encode(": B is alive\n\n"));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(499);
    expect(Date.now()).toBe(1_999);
    expect(signals[1].aborted).toBe(false); // Control: no failure before A's deadline.

    await vi.advanceTimersByTimeAsync(1); // t=2000: only A's old deadline is due.
    expect(signals[1].aborted, "B must survive A's stale 2000 ms deadline").toBe(false);
    expect(bAbortEvents).toEqual([]);
  } finally {
    for (const controller of controllers) {
      if (!controller.signal.aborted) controller.abort();
    }
    await vi.advanceTimersByTimeAsync(0);
    await Promise.allSettled(handled);
    expect(vi.getTimerCount()).toBe(0);
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
}, 10_000);

it("aborts a shared run only when its last observer leaves", async () => {
  vi.useFakeTimers();
  const enc = new TextEncoder();
  let streamController!: ReadableStreamDefaultController<Uint8Array>;
  const aborted = vi.fn();
  const fetchFixture = vi.fn<HttpAgentFetchFn>((_url, init) => {
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        streamController = c;
      },
    });
    init.signal!.addEventListener("abort", () => {
      aborted();
      streamController.error(new DOMException("The operation was aborted.", "AbortError"));
    });
    return Promise.resolve(
      new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
    );
  });
  const frame = (event: object) => enc.encode("data: " + JSON.stringify(event) + "\n\n");
  const agent = new HttpAgent({
    url: "https://example.test/no-network-fixture",
    threadId: "idle-shared-thread",
    idleTimeoutMs: 2_000,
    fetch: fetchFixture,
  });

  try {
    const events = agent.run({
      threadId: agent.threadId,
      runId: "shared",
      messages: [],
      state: {},
      tools: [],
      context: [],
      forwardedProps: {},
    });
    const seenByA: string[] = [];
    const seenByB: string[] = [];
    const onError = vi.fn();
    const a = events.subscribe({ next: (event) => seenByA.push(event.type), error: onError });
    const b = events.subscribe({ next: (event) => seenByB.push(event.type), error: onError });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchFixture).toHaveBeenCalledOnce();

    streamController.enqueue(
      frame({ type: EventType.RUN_STARTED, threadId: agent.threadId, runId: "shared" }),
    );
    await vi.advanceTimersByTimeAsync(0);

    a.unsubscribe();
    await vi.advanceTimersByTimeAsync(0);
    expect(aborted).not.toHaveBeenCalled();

    streamController.enqueue(frame({ type: EventType.STEP_STARTED, stepName: "after A left" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(seenByA).toEqual([EventType.RUN_STARTED]);
    expect(seenByB).toEqual([EventType.RUN_STARTED, EventType.STEP_STARTED]);

    b.unsubscribe();
    await vi.advanceTimersByTimeAsync(0);
    expect(aborted).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    expect(onError).not.toHaveBeenCalled();
  } finally {
    if (!agent.abortController.signal.aborted) agent.abortController.abort();
    await vi.advanceTimersByTimeAsync(0);
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});
