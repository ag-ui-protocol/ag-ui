import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Observable, Subject } from "rxjs";
// The real @ag-ui/client: every EventType the adapter emits has its real value.

// A long tool call: each query() says nothing until its own gate is released.
// One gate per call, so a test can only ever release the run it started.
const sdk = vi.hoisted(() => ({ gates: [] as Array<() => void> }));
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: vi.fn(() => {
    const gate = new Promise<void>((resolve) => {
      sdk.gates.push(resolve);
    });
    async function* messages() {
      await gate;
      yield { type: "result", result: "done", is_error: false };
    }
    return Object.assign(messages(), {
      interrupt: vi.fn(),
      close: vi.fn(),
    });
  }),
  createSdkMcpServer: vi.fn(() => ({})),
}));

vi.mock("@anthropic-ai/sdk/resources/beta/messages/messages", () => ({}));

import { ClaudeAgentAdapter } from "./adapter";
import {
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_ENV_VAR,
  HEARTBEAT_EVENT_NAME,
  MAX_HEARTBEAT_INTERVAL_MS,
  MIN_HEARTBEAT_INTERVAL_MS,
  resolveHeartbeatIntervalMs,
  withHeartbeat,
} from "./heartbeat";
import { HEARTBEAT_EVENT_NAME as EXPORTED_NAME } from "./index";

type Ev = { type: string; name?: string; value?: unknown; delta?: string };

const INTERVAL = 1_000;
const started: Ev = { type: "RUN_STARTED" };
const finished: Ev = { type: "RUN_FINISHED" };
const text = (delta = "x"): Ev => ({ type: "TEXT_MESSAGE_CONTENT", delta });
const isBeat = (e: Ev) =>
  e.type === "CUSTOM" && e.name === HEARTBEAT_EVENT_NAME;

function record(source: Observable<Ev>) {
  const seen: Ev[] = [];
  const state = { completed: false, error: undefined as unknown };
  const subscription = source.subscribe({
    next: (e) => seen.push(e),
    error: (e) => (state.error = e),
    complete: () => (state.completed = true),
  });
  return { seen, state, subscription };
}

describe("withHeartbeat", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("sends a heartbeat every interval of quiet in an open run", () => {
    const source = new Subject<Ev>();
    const { seen } = record(withHeartbeat(source, INTERVAL));

    source.next(started);
    vi.advanceTimersByTime(INTERVAL * 5.5);
    source.next(finished);

    expect(seen[0]).toBe(started);
    expect(seen.at(-1)).toBe(finished);
    const beats = seen.filter(isBeat);
    expect(beats).toHaveLength(5);
    expect(beats[0]).toEqual({
      type: "CUSTOM",
      name: HEARTBEAT_EVENT_NAME,
      value: {},
    });
  });

  it("sends none while events flow", () => {
    const source = new Subject<Ev>();
    const { seen } = record(withHeartbeat(source, INTERVAL));

    source.next(started);
    for (let i = 0; i < 10; i++) {
      vi.advanceTimersByTime(INTERVAL / 2);
      source.next(text());
    }
    source.next(finished);

    expect(seen.some(isBeat)).toBe(false);
    expect(seen).toHaveLength(12);
  });

  it("keeps the source's events and their order", () => {
    const source = new Subject<Ev>();
    const { seen } = record(withHeartbeat(source, INTERVAL));

    source.next(started);
    for (const delta of "abc") {
      vi.advanceTimersByTime(INTERVAL * 1.5);
      source.next(text(delta));
    }
    source.next(finished);

    const own = seen.filter((e) => !isBeat(e));
    expect(own.map((e) => e.type)).toEqual([
      "RUN_STARTED",
      "TEXT_MESSAGE_CONTENT",
      "TEXT_MESSAGE_CONTENT",
      "TEXT_MESSAGE_CONTENT",
      "RUN_FINISHED",
    ]);
    expect(own.slice(1, 4).map((e) => e.delta)).toEqual(["a", "b", "c"]);
  });

  it("sends none before RUN_STARTED", () => {
    const source = new Subject<Ev>();
    const { seen } = record(withHeartbeat(source, INTERVAL));

    vi.advanceTimersByTime(INTERVAL * 4);
    expect(seen).toEqual([]);
  });

  it.each([finished, { type: "RUN_ERROR", message: "boom" } as Ev])(
    "sends none after $type",
    (terminal) => {
      const source = new Subject<Ev>();
      const { seen } = record(withHeartbeat(source, INTERVAL));

      source.next(started);
      source.next(terminal);
      vi.advanceTimersByTime(INTERVAL * 4);

      expect(seen.map((e) => e.type)).toEqual(["RUN_STARTED", terminal.type]);
    },
  );

  it("returns the source itself when the interval is 0", () => {
    const source = new Subject<Ev>();
    expect(withHeartbeat(source, 0)).toBe(source);
  });

  it("passes errors through and stops beating", () => {
    const source = new Subject<Ev>();
    const { seen, state } = record(withHeartbeat(source, INTERVAL));
    source.next(started);
    expect(vi.getTimerCount()).toBe(1);
    source.error(new Error("broke"));
    // Cleared at once, not left to fire and find the run closed.
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(INTERVAL * 3);

    expect((state.error as Error).message).toBe("broke");
    expect(seen.some(isBeat)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("passes completion through and stops beating", () => {
    const source = new Subject<Ev>();
    const { seen, state } = record(withHeartbeat(source, INTERVAL));
    source.next(started);
    expect(vi.getTimerCount()).toBe(1);
    source.complete();
    // Cleared at once, not left to fire and find the run closed.
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(INTERVAL * 3);

    expect(state.completed).toBe(true);
    expect(state.error).toBeUndefined();
    expect(seen).toEqual([started]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("unsubscribing tears down the source and leaves no timer", () => {
    let tornDown = false;
    const source = new Observable<Ev>((sub) => {
      sub.next(started);
      return () => {
        tornDown = true;
      };
    });
    const { subscription } = record(withHeartbeat(source, INTERVAL));
    expect(vi.getTimerCount()).toBe(1);

    subscription.unsubscribe();

    expect(tornDown).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("withHeartbeat timers", () => {
  it("never keep the process alive on their own", () => {
    // Real timers: the fake ones do not model ref/unref.
    const handles: Array<ReturnType<typeof setTimeout>> = [];
    const realSetTimeout = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      ...args: Parameters<typeof setTimeout>
    ) => {
      const handle = realSetTimeout(...args);
      handles.push(handle);
      return handle;
    }) as typeof setTimeout);
    const source = new Subject<Ev>();
    const { subscription } = record(withHeartbeat(source, INTERVAL));
    try {
      source.next(started);
      expect(handles).toHaveLength(1);
      expect((handles[0] as { hasRef(): boolean }).hasRef()).toBe(false);
    } finally {
      subscription.unsubscribe();
      spy.mockRestore();
    }
  });
});

describe("resolveHeartbeatIntervalMs", () => {
  it("has a 1 second minimum and the largest delay setTimeout honours as maximum", () => {
    expect(MIN_HEARTBEAT_INTERVAL_MS).toBe(1_000);
    expect(MAX_HEARTBEAT_INTERVAL_MS).toBe(2_147_483_647);
    expect(resolveHeartbeatIntervalMs(1_000, {})).toBe(1_000);
    expect(resolveHeartbeatIntervalMs(2_147_483_647, {})).toBe(2_147_483_647);
  });

  it.each([0.001, 1, 20, 999])(
    "rejects heartbeatIntervalMs %s below the minimum",
    (ms) => {
      expect(() => resolveHeartbeatIntervalMs(ms, {})).toThrow(/at least 1000/);
    },
  );

  it.each([2_147_483_648, 3e9])(
    "rejects heartbeatIntervalMs %s, which setTimeout would turn into 1 ms",
    (ms) => {
      expect(() => resolveHeartbeatIntervalMs(ms, {})).toThrow(
        /at most 2147483647/,
      );
    },
  );

  it.each(["0.000001", "0.5", "2147484", "3000000"])(
    "rejects AG_UI_HEARTBEAT_SECONDS=%s out of range",
    (bad) => {
      expect(() =>
        resolveHeartbeatIntervalMs(undefined, { AG_UI_HEARTBEAT_SECONDS: bad }),
      ).toThrow(HEARTBEAT_ENV_VAR);
    },
  );

  it("reports a bad AG_UI_HEARTBEAT_SECONDS in seconds, as given", () => {
    expect(() =>
      resolveHeartbeatIntervalMs(undefined, { AG_UI_HEARTBEAT_SECONDS: "-1" }),
    ).toThrow(/AG_UI_HEARTBEAT_SECONDS must be .*seconds.*got "-1"$/);
    expect(() =>
      resolveHeartbeatIntervalMs(undefined, { AG_UI_HEARTBEAT_SECONDS: "0.5" }),
    ).toThrow(/at least 1 second.*got "0.5"$/);
  });

  it("defaults to 30 seconds", () => {
    expect(DEFAULT_HEARTBEAT_INTERVAL_MS).toBe(30_000);
    expect(resolveHeartbeatIntervalMs(undefined, {})).toBe(30_000);
  });

  it("reads AG_UI_HEARTBEAT_SECONDS", () => {
    expect(HEARTBEAT_ENV_VAR).toBe("AG_UI_HEARTBEAT_SECONDS");
    expect(
      resolveHeartbeatIntervalMs(undefined, {
        AG_UI_HEARTBEAT_SECONDS: "12.5",
      }),
    ).toBe(12_500);
    expect(
      resolveHeartbeatIntervalMs(undefined, { AG_UI_HEARTBEAT_SECONDS: "0" }),
    ).toBe(0);
  });

  it("treats null as unset, as queryTimeoutMs does", () => {
    expect(resolveHeartbeatIntervalMs(null, {})).toBe(30_000);
    expect(
      resolveHeartbeatIntervalMs(null, { AG_UI_HEARTBEAT_SECONDS: "12" }),
    ).toBe(12_000);
    expect(
      () => new ClaudeAgentAdapter({ heartbeatIntervalMs: null }),
    ).not.toThrow();
  });

  it("prefers the option over the env var", () => {
    const env = { AG_UI_HEARTBEAT_SECONDS: "12" };
    expect(resolveHeartbeatIntervalMs(5_000, env)).toBe(5_000);
    expect(resolveHeartbeatIntervalMs(0, env)).toBe(0);
  });

  // The Python adapter (heartbeat.py) accepts and rejects exactly these
  // strings too: plain decimal seconds only, so one value means the same
  // thing to both runtimes.
  it.each([
    "soon",
    "-1",
    "+5",
    "NaN",
    "nan",
    "Infinity",
    "inf",
    "0x10",
    "0b11",
    "0o7",
    "1e1",
    "1_000",
    "\u0661\u0660", // Arabic-Indic "10"
    "5.",
    ".5",
    "1 0",
    "2147483.648", // one ms over the maximum
  ])("fails loud on AG_UI_HEARTBEAT_SECONDS=%j", (bad) => {
    expect(() =>
      resolveHeartbeatIntervalMs(undefined, { AG_UI_HEARTBEAT_SECONDS: bad }),
    ).toThrow(HEARTBEAT_ENV_VAR);
  });

  it.each([
    ["15", 15_000],
    [" 15 ", 15_000],
    ["\t2.5\n", 2_500],
    ["1", 1_000],
    ["2147483.647", 2_147_483_647],
  ])("reads AG_UI_HEARTBEAT_SECONDS=%j as %i ms", (raw, ms) => {
    expect(
      resolveHeartbeatIntervalMs(undefined, { AG_UI_HEARTBEAT_SECONDS: raw }),
    ).toBe(ms);
  });

  it.each(["", " ", "\t\n "])(
    "treats a blank AG_UI_HEARTBEAT_SECONDS=%j as unset",
    (blank) => {
      expect(
        resolveHeartbeatIntervalMs(undefined, {
          AG_UI_HEARTBEAT_SECONDS: blank,
        }),
      ).toBe(DEFAULT_HEARTBEAT_INTERVAL_MS);
    },
  );

  it("rejects a negative option", () => {
    expect(() => resolveHeartbeatIntervalMs(-1, {})).toThrow(
      "heartbeatIntervalMs",
    );
  });
});

describe("ClaudeAgentAdapter heartbeat", () => {
  const input = {
    threadId: "hb",
    runId: "r1",
    messages: [{ id: "1", role: "user" as const, content: "hi" }],
    tools: [],
    context: [],
  };
  const originalEnv = process.env[HEARTBEAT_ENV_VAR];
  let thread = 0;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "debug").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    delete process.env[HEARTBEAT_ENV_VAR];
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (originalEnv === undefined) delete process.env[HEARTBEAT_ENV_VAR];
    else process.env[HEARTBEAT_ENV_VAR] = originalEnv;
  });

  /**
   * Run until the SDK stream goes quiet (a long tool call), let `quietMs` of
   * fake time pass, then let the tool finish. No real waiting: fake timers are
   * advanced only after the run has started, so the result does not depend on
   * how fast the machine is.
   */
  async function runWhileToolIsSlow(
    adapter: ClaudeAgentAdapter,
    quietMs: number,
  ) {
    const seen: Ev[] = [];
    let finished = false;
    let failure: unknown;
    const gate = sdk.gates.length; // this run's query() adds the next gate
    adapter.run({ ...input, threadId: `hb-${++thread}` }).subscribe({
      next: (e) => seen.push(e as Ev),
      error: (e) => {
        failure = e;
        finished = true;
      },
      complete: () => (finished = true),
    });
    for (
      let i = 0;
      i < 1_000 && !seen.some((e) => e.type === "RUN_STARTED");
      i++
    )
      await vi.advanceTimersByTimeAsync(0);
    expect(seen.map((e) => e.type)).toContain("RUN_STARTED");
    for (let i = 0; i < 1_000 && sdk.gates.length <= gate; i++)
      await vi.advanceTimersByTimeAsync(0);
    expect(sdk.gates.length, "the run never reached query()").toBe(gate + 1);
    await vi.advanceTimersByTimeAsync(quietMs);
    sdk.gates[gate]();
    for (let i = 0; i < 1_000 && !finished; i++)
      await vi.advanceTimersByTimeAsync(0);
    expect(finished).toBe(true);
    if (failure) throw failure;
    return seen;
  }

  it("exports the event name, pinned to the wire value", () => {
    expect(HEARTBEAT_EVENT_NAME).toBe("claude:heartbeat");
    expect(EXPORTED_NAME).toBe("claude:heartbeat");
  });

  it("sends a heartbeat for each interval the SDK stream is quiet", async () => {
    const adapter = new ClaudeAgentAdapter({ heartbeatIntervalMs: 1_000 });
    const seen = await runWhileToolIsSlow(adapter, 3_500);

    expect(seen[0].type).toBe("RUN_STARTED");
    expect(seen.at(-1)!.type).toBe("RUN_FINISHED");
    const beats = seen.filter(isBeat);
    expect(beats).toHaveLength(3);
    expect(beats[0]).toEqual({
      type: "CUSTOM",
      name: "claude:heartbeat",
      value: {},
    });
  });

  it("reads the interval from AG_UI_HEARTBEAT_SECONDS", async () => {
    process.env[HEARTBEAT_ENV_VAR] = "2";
    const seen = await runWhileToolIsSlow(new ClaudeAgentAdapter({}), 5_000);
    expect(seen.filter(isBeat)).toHaveLength(2);
    expect(seen.at(-1)!.type).toBe("RUN_FINISHED");
  });

  it("sends none with heartbeatIntervalMs: 0", async () => {
    process.env[HEARTBEAT_ENV_VAR] = "1";
    const seen = await runWhileToolIsSlow(
      new ClaudeAgentAdapter({ heartbeatIntervalMs: 0 }),
      5_000,
    );
    expect(seen.some(isBeat)).toBe(false);
    expect(seen.at(-1)!.type).toBe("RUN_FINISHED");
  });

  it("resolves the interval once: run() never throws when the env var changes later", async () => {
    process.env[HEARTBEAT_ENV_VAR] = "1";
    const adapter = new ClaudeAgentAdapter({});
    process.env[HEARTBEAT_ENV_VAR] = "soon";

    let seen: Ev[] = [];
    await expect(
      (async () => (seen = await runWhileToolIsSlow(adapter, 2_500)))(),
    ).resolves.toBeDefined();
    expect(seen.filter(isBeat)).toHaveLength(2);
    expect(seen.at(-1)!.type).toBe("RUN_FINISHED");
  });

  it("a clone keeps the interval resolved at construction", async () => {
    process.env[HEARTBEAT_ENV_VAR] = "1";
    const adapter = new ClaudeAgentAdapter({});
    process.env[HEARTBEAT_ENV_VAR] = "soon";
    const cloned = adapter.clone();

    const seen = await runWhileToolIsSlow(cloned, 2_500);
    expect(seen.filter(isBeat)).toHaveLength(2);
    expect(seen.at(-1)!.type).toBe("RUN_FINISHED");
  });

  it("does not hand heartbeatIntervalMs to the SDK", () => {
    const adapter = new ClaudeAgentAdapter({ heartbeatIntervalMs: 1_000 });
    expect(adapter.buildOptions(input)).not.toHaveProperty(
      "heartbeatIntervalMs",
    );
  });

  it.each([-5, 20, 3e9])(
    "fails loud on heartbeatIntervalMs %s at construction",
    (ms) => {
      expect(() => new ClaudeAgentAdapter({ heartbeatIntervalMs: ms })).toThrow(
        "heartbeatIntervalMs",
      );
    },
  );

  it("fails loud on a bad AG_UI_HEARTBEAT_SECONDS at construction", () => {
    process.env[HEARTBEAT_ENV_VAR] = "0.02";
    expect(() => new ClaudeAgentAdapter({})).toThrow(HEARTBEAT_ENV_VAR);
  });
});
