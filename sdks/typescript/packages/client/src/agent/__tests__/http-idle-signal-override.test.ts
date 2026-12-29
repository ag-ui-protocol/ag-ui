import { EventEmitter } from "node:events";
import type { RunAgentInput } from "@ag-ui/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpAgent } from "../http";

class OwnSignalAgent extends HttpAgent {
  readonly own = new AbortController();
  readonly returned: RequestInit[] = [];

  protected requestInit(input: RunAgentInput): RequestInit {
    const init = { ...super.requestInit(input), signal: this.own.signal };
    this.returned.push(init);
    return init;
  }
}

describe.each(["AbortSignal.any", "fallback"])("requestInit signal override (%s)", (mode) => {
  const nativeAny = Object.getOwnPropertyDescriptor(AbortSignal, "any")!;
  let signals: AbortSignal[];
  let agent: OwnSignalAgent;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    if (mode === "fallback") {
      Object.defineProperty(AbortSignal, "any", { value: undefined, configurable: true });
    }
    signals = [];
    agent = new OwnSignalAgent({
      url: "https://example.test/no-network-fixture",
      idleTimeoutMs: 1_000,
      // Headers never arrive; only an abort settles the request.
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          const signal = init.signal!;
          signals.push(signal);
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    });
  });

  afterEach(() => {
    Object.defineProperty(AbortSignal, "any", nativeAny);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("aborts the pending fetch on idle timeout", async () => {
    const run = agent.runAgent().catch((error) => error);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(true);
    expect(signals[0].reason).toMatchObject({ code: "IDLE_TIMEOUT" });
    expect(agent.own.signal.aborted).toBe(false);
    expect(agent.returned[0].signal).toBe(agent.own.signal);
    await run;
  });

  it("still honors the override's own abort", async () => {
    const run = agent.runAgent().catch((error) => error);
    await vi.advanceTimersByTimeAsync(0);
    agent.own.abort(new Error("cancelled by the subclass"));
    await vi.advanceTimersByTimeAsync(0);

    expect(signals[0].aborted).toBe(true);
    expect(signals[0].reason).toMatchObject({ message: "cancelled by the subclass" });
    await run;
  });

  it("releases listeners on a reused override signal after EOF and fetch failure", async () => {
    const listeners = (signal: AbortSignal) => EventEmitter.getEventListeners(signal, "abort");
    const count = () => listeners(agent.own.signal).length;
    const baseline = count();

    for (const runId of ["one", "two"]) {
      const ids = { threadId: agent.threadId, runId };
      const body = ["RUN_STARTED", "RUN_FINISHED"]
        .map((type) => "data: " + JSON.stringify({ type, ...ids }) + "\n\n")
        .join("");
      agent.fetch = async () =>
        new Response(body, { headers: { "content-type": "text/event-stream" } });
      await agent.runAgent({ runId });
      expect(count()).toBe(baseline);
      expect(listeners(agent.abortController.signal)).toHaveLength(0);
    }

    agent.fetch = async () => {
      throw new Error("fixture fetch failed");
    };
    await expect(agent.runAgent()).rejects.toThrow("fixture fetch failed");
    expect(count()).toBe(baseline);
    expect(agent.own.signal.aborted).toBe(false);
  });

  it("releases listeners on a reused override signal after a detach", async () => {
    const count = () => EventEmitter.getEventListeners(agent.own.signal, "abort").length;
    const baseline = count();
    const run = agent.runAgent();
    await vi.advanceTimersByTimeAsync(0);
    await agent.detachActiveRun();
    await run;
    await vi.advanceTimersByTimeAsync(0);

    expect(signals[0].aborted).toBe(true);
    expect(count()).toBe(baseline);
    expect(agent.own.signal.aborted).toBe(false);
  });

  it("keeps the override linked while the response body is pending", async () => {
    const pull = vi.fn();
    agent.fetch = async (_url, init) => {
      const signal = init.signal!;
      signals.push(signal);
      const body = new ReadableStream<Uint8Array>(
        {
          pull,
          start(controller) {
            signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    };
    const run = agent.runAgent().catch((error) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(pull).toHaveBeenCalled();
    expect(signals[0].aborted).toBe(false);
    const reason = new Error("cancel during body read");
    agent.own.abort(reason);
    expect(signals[0].reason).toBe(reason);
    expect(await run).toBe(reason);
    expect(vi.getTimerCount()).toBe(0);
  });
});
