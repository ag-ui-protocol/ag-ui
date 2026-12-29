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
});
