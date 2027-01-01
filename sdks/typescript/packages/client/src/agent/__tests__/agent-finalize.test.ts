import { describe, it, expect, vi } from "vitest";
import { Observable, Subject, of } from "rxjs";
import { AbstractAgent } from "../agent";
import { AgentSubscriber } from "../subscriber";
import { BaseEvent, EventType, RunAgentInput } from "@ag-ui/core";

class SnapshotAgent extends AbstractAgent {
  run(input: RunAgentInput): Observable<BaseEvent> {
    return of(
      { type: EventType.RUN_STARTED, threadId: input.threadId, runId: input.runId } as BaseEvent,
      { type: EventType.STATE_SNAPSHOT, snapshot: { value: input.runId } } as BaseEvent,
      {
        type: EventType.RUN_FINISHED,
        threadId: input.threadId,
        runId: input.runId,
        outcome: { type: "success" },
      } as BaseEvent,
    );
  }
  protected connect(input: RunAgentInput): Observable<BaseEvent> {
    return this.run(input);
  }
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const methods = ["runAgent", "connectAgent"] as const;

describe("async onRunFinalized", () => {
  it.each(methods)(
    "%s does not resolve until the finalizer has settled and applied its mutation",
    async (method) => {
      const agent = new SnapshotAgent({ threadId: "t" });
      const release = deferred();
      const entered = deferred();
      const subscriber: AgentSubscriber = {
        async onRunFinalized() {
          entered.resolve();
          await release.promise;
          return { state: { value: "finalized" } };
        },
      };

      let settled = false;
      const run = agent[method]({ runId: "first" }, subscriber).then((r) => {
        settled = true;
        return r;
      });
      await entered.promise;
      // Give the run every chance to resolve early.
      for (let i = 0; i < 20; i++) await Promise.resolve();
      await new Promise((r) => setTimeout(r, 5));
      expect(settled).toBe(false);

      release.resolve();
      await run;
      expect(agent.state).toEqual({ value: "finalized" });
    },
  );

  it.each(methods)(
    "a finalizer from a finished run cannot overwrite state written by the next run (%s)",
    async (method) => {
      const agent = new SnapshotAgent({ threadId: "t" });
      const release = deferred();
      const entered = deferred();
      const first = agent[method](
        { runId: "first" },
        {
          async onRunFinalized() {
            entered.resolve();
            await release.promise;
            return { state: { value: "first-finalized" } };
          },
        },
      );
      await entered.promise;
      // A sequential caller only moves on once the run has resolved. Wait for
      // that, or for a grace period if the run is (correctly) still held open.
      const resolvedEarly = await Promise.race([
        first.then(() => true),
        new Promise<boolean>((r) => setTimeout(() => r(false), 20)),
      ]);
      expect(resolvedEarly).toBe(false);
      release.resolve();
      await first;

      await agent.runAgent({ runId: "second" });
      expect(agent.state).toEqual({ value: "second" });
      await new Promise((r) => setTimeout(r, 5));
      expect(agent.state).toEqual({ value: "second" });
    },
  );

  it("detachActiveRun waits for the finalizer", async () => {
    let opened = false;
    class Hanging extends AbstractAgent {
      run(): Observable<BaseEvent> {
        return new Observable<BaseEvent>((s) => {
          opened = true;
          s.next({ type: EventType.RUN_STARTED, threadId: "t", runId: "r" } as BaseEvent);
        });
      }
    }
    const agent = new Hanging({ threadId: "t" });
    const release = deferred();
    const entered = deferred();
    const finished = vi.fn();
    const run = agent.runAgent(
      { runId: "r" },
      {
        async onRunFinalized() {
          entered.resolve();
          await release.promise;
          finished();
        },
      },
    );
    await vi.waitFor(() => expect(opened).toBe(true));
    const detached = agent.detachActiveRun().then(() => finished.mock.calls.length);
    await entered.promise;
    await new Promise((r) => setTimeout(r, 5));
    release.resolve();
    expect(await detached).toBe(1);
    await run;
    expect(finished).toHaveBeenCalledTimes(1);
  });

  it.each(methods)(
    "%s survives a throwing finalizer without an unhandled rejection",
    async (method) => {
      const agent = new SnapshotAgent({ threadId: "t" });
      const unhandled = vi.fn();
      process.on("unhandledRejection", unhandled);
      try {
        // Subscriber errors are contained by runSubscribersWithMutation.
        await agent[method](
          { runId: "r" },
          {
            async onRunFinalized() {
              throw new Error("finalizer boom");
            },
          },
        );
        await new Promise((r) => setTimeout(r, 5));
        expect(unhandled).not.toHaveBeenCalled();
        // The agent stays usable.
        await agent.runAgent({ runId: "next" });
        expect(agent.state).toEqual({ value: "next" });
      } finally {
        process.off("unhandledRejection", unhandled);
      }
    },
  );

  it("keeps the run's own error when both the run and the finalizer fail", async () => {
    class Failing extends AbstractAgent {
      run(): Observable<BaseEvent> {
        return new Observable<BaseEvent>((s) => s.error(new Error("run boom")));
      }
    }
    const agent = new Failing({ threadId: "t" });
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      await expect(
        agent.runAgent(
          { runId: "r" },
          {
            async onRunFinalized() {
              await Promise.resolve();
              throw new Error("finalizer boom");
            },
          },
        ),
      ).rejects.toThrow("run boom");
      await new Promise((r) => setTimeout(r, 5));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });
  it.each(methods)(
    "%s still resolves with its result when a subscriber throws on the finalizer's mutation",
    async (method) => {
      const agent = new SnapshotAgent({ threadId: "t" });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const result = await agent[method](
          { runId: "r" },
          {
            async onRunFinalized() {
              await Promise.resolve();
              return { state: { value: "finalized" } };
            },
            onStateChanged({ state }) {
              if ((state as { value: string }).value === "finalized")
                throw new Error("notify boom");
            },
          },
        );
        expect(result.newMessages).toEqual([]);
        expect(agent.state).toEqual({ value: "finalized" });
      } finally {
        errorSpy.mockRestore();
      }
    },
  );

  it.each(methods)(
    "%s: detachActiveRun after the stream ended still waits for a pending finalizer",
    async (method) => {
      const agent = new SnapshotAgent({ threadId: "t" });
      const release = deferred();
      const entered = deferred();
      const run = agent[method](
        { runId: "first" },
        {
          async onRunFinalized() {
            entered.resolve();
            await release.promise;
            return { state: { value: "finalized" } };
          },
        },
      );
      await entered.promise;
      // The stream is over: its active-run handles are gone, the finalizer is not.
      let detached = false;
      const detach = agent.detachActiveRun().then(() => {
        detached = true;
      });
      await new Promise((r) => setTimeout(r, 5));
      expect(detached).toBe(false);
      release.resolve();
      await detach;
      expect(agent.state).toEqual({ value: "finalized" });
      await run;
    },
  );

  it.each(methods)(
    "%s: a detachActiveRun call made synchronously inside onRunFinalized does not deadlock",
    async (method) => {
      const agent = new SnapshotAgent({ threadId: "t" });
      let reentrant: Promise<void> | undefined;
      const run = agent[method](
        { runId: "r" },
        {
          onRunFinalized() {
            reentrant = agent.detachActiveRun();
          },
        },
      );
      await expect(run).resolves.toBeDefined();
      await expect(reentrant).resolves.toBeUndefined();
    },
  );

  it.each(methods)(
    "%s: documented limitation: awaiting detachActiveRun after an async boundary inside onRunFinalized never settles the run",
    async (method) => {
      const agent = new SnapshotAgent({ threadId: "t" });
      let runSettled = false;
      const run = agent[method](
        { runId: "r" },
        {
          async onRunFinalized() {
            await Promise.resolve();
            await agent.detachActiveRun();
          },
        },
      ).finally(() => {
        runSettled = true;
      });
      run.catch(() => {});
      await new Promise((r) => setTimeout(r, 50));
      // The finalizer waits on itself; the run is intentionally left pending.
      expect(runSettled).toBe(false);
    },
  );

  it.each(methods)(
    "%s: a synchronous detachActiveRun inside onRunFinalized is not blocked by its own pending finalizer",
    async (method) => {
      const agent = new SnapshotAgent({ threadId: "t" });
      // Reach the guarded branch: the callback only runs once the stream's
      // active-run handles are gone (an earlier subscriber's await has passed),
      // so detachActiveRun() consults pendingFinalizations, which holds the
      // very finalizer that is calling it.
      let settledWhileInsideCallback: boolean | undefined;
      const run = agent[method](
        { runId: "r" },
        {
          async onRunFinalized() {
            let settled = false;
            const detach = agent.detachActiveRun().then(() => {
              settled = true;
            });
            await Promise.race([detach, new Promise((r) => setTimeout(r, 20))]);
            // Sampled while this callback is still running: a detach that waits
            // for its own finalizer cannot have settled yet.
            settledWhileInsideCallback = settled;
          },
        },
      );
      await expect(run).resolves.toBeDefined();
      expect(settledWhileInsideCallback).toBe(true);
    },
  );

  it.each(methods)(
    "%s: an older run's late completion does not clear a newer run's isRunning",
    async (method) => {
      const agent = new SnapshotAgent({ threadId: "t" });
      const release = deferred();
      const entered = deferred();
      const first = agent[method](
        { runId: "first" },
        {
          async onRunFinalized() {
            entered.resolve();
            await release.promise;
          },
        },
      );
      await entered.promise;
      // Second run starts while the first run's finalizer is still pending.
      const gate = deferred();
      class Slow extends SnapshotAgent {
        run(input: RunAgentInput): Observable<BaseEvent> {
          return new Observable<BaseEvent>((s) => {
            s.next({ type: EventType.RUN_STARTED, threadId: "t", runId: input.runId } as BaseEvent);
            void gate.promise.then(() => s.complete());
          });
        }
      }
      // Reuse the same instance: swap in the slow stream for the second run.
      const original = agent.run.bind(agent);
      agent.run = Slow.prototype.run.bind(agent) as typeof agent.run;
      const second = agent[method]({ runId: "second" });
      await new Promise((r) => setTimeout(r, 5));
      expect(agent.isRunning).toBe(true);
      release.resolve();
      await first;
      expect(agent.isRunning).toBe(true);
      gate.resolve();
      await second.catch(() => undefined);
      expect(agent.isRunning).toBe(false);
      agent.run = original;
    },
  );
  it.each(methods)(
    "%s applies both messages and state when an onMessagesChanged observer throws",
    async (method) => {
      const agent = new SnapshotAgent({ threadId: "t" });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const stateSeen = vi.fn();
      try {
        await agent[method](
          { runId: "r" },
          {
            async onRunFinalized() {
              await Promise.resolve();
              return {
                messages: [{ id: "m", role: "user", content: "hi" }],
                state: { value: "finalized" },
              };
            },
            onMessagesChanged() {
              throw new Error("observer boom");
            },
            onStateChanged({ state }) {
              stateSeen(state);
            },
          },
        );
        // The finalizer's mutation is applied as a unit, whatever the observers do.
        expect(agent.messages).toEqual([{ id: "m", role: "user", content: "hi" }]);
        expect(agent.state).toEqual({ value: "finalized" });
        // The remaining observers are still told.
        expect(stateSeen).toHaveBeenCalledWith({ value: "finalized" });
      } finally {
        errorSpy.mockRestore();
      }
    },
  );
  it.each(methods)(
    "%s settles when an onFinalize override returns detachActiveRun()",
    async (method) => {
      class DetachingAgent extends SnapshotAgent {
        protected onFinalize(): Promise<void> {
          return this.detachActiveRun();
        }
      }

      const agent = new DetachingAgent({ threadId: "t" });
      await expect(agent[method]({ runId: "r" })).resolves.toBeDefined();
    },
  );

  it.each(methods)(
    "%s tolerates a subclass whose onFinalize override returns synchronously",
    async (method) => {
      class SyncFinalize extends SnapshotAgent {
        protected onFinalize(): any {
          return undefined;
        }
      }
      const agent = new SyncFinalize({ threadId: "t" });
      await expect(agent[method]({ runId: "r" })).resolves.toBeDefined();
      // Handles were released: a second run is accepted and detach returns.
      await agent[method]({ runId: "r2" });
      await agent.detachActiveRun();
    },
  );

  it.each(methods)(
    "%s contains a synchronous throw from an onFinalize override",
    async (method) => {
      class ThrowingFinalize extends SnapshotAgent {
        protected onFinalize(): any {
          throw new Error("sync boom");
        }
      }
      const agent = new ThrowingFinalize({ threadId: "t" });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await expect(agent[method]({ runId: "r" })).resolves.toBeDefined();
        expect(errorSpy).toHaveBeenCalled();
      } finally {
        errorSpy.mockRestore();
      }
    },
  );

  it.each(methods)(
    "%s detach does not wait for a run started after the request",
    async (method) => {
      const opened = deferred();
      const enteredA = deferred();
      const releaseA = deferred();
      const enteredB = deferred();
      const releaseB = deferred();
      class TwoRuns extends SnapshotAgent {
        run(input: RunAgentInput): Observable<BaseEvent> {
          if (input.runId === "B") return super.run(input);
          return new Observable<BaseEvent>((s) => {
            s.next({ type: EventType.RUN_STARTED, threadId: "t", runId: "A" } as BaseEvent);
            opened.resolve();
          });
        }
      }

      const agent = new TwoRuns({ threadId: "t" });
      const runA = agent[method](
        { runId: "A" },
        {
          async onRunFinalized() {
            enteredA.resolve();
            await releaseA.promise;
          },
        },
      );
      await opened.promise;
      let detached = false;
      const detach = agent.detachActiveRun().then(() => {
        detached = true;
      });
      await enteredA.promise;

      const runB = agent[method](
        { runId: "B" },
        {
          async onRunFinalized() {
            enteredB.resolve();
            await releaseB.promise;
          },
        },
      );
      await enteredB.promise;
      releaseA.resolve();
      try {
        await runA;
        await vi.waitFor(() => expect(detached).toBe(true));
      } finally {
        releaseB.resolve();
        await Promise.all([runB, detach]);
      }
    },
  );

  it("detachActiveRun on a later run also waits for an earlier run's pending finalizer", async () => {
    let calls = 0;
    let opened = false;
    class TwoRuns extends AbstractAgent {
      run(input: RunAgentInput): Observable<BaseEvent> {
        if (++calls === 1) {
          return of(
            { type: EventType.RUN_STARTED, threadId: "t", runId: input.runId } as BaseEvent,
            {
              type: EventType.RUN_FINISHED,
              threadId: "t",
              runId: input.runId,
              outcome: { type: "success" },
            } as BaseEvent,
          );
        }
        return new Observable<BaseEvent>((s) => {
          opened = true;
          s.next({ type: EventType.RUN_STARTED, threadId: "t", runId: input.runId } as BaseEvent);
        });
      }
    }
    const agent = new TwoRuns({ threadId: "t" });
    const release = deferred();
    const entered = deferred();
    const runA = agent.runAgent(
      { runId: "A" },
      {
        async onRunFinalized() {
          entered.resolve();
          await release.promise;
          return { state: { value: "A-finalized" } };
        },
      },
    );
    await entered.promise;
    // A's stream ended and released ownership; B starts while A's finalizer is pending.
    const runB = agent.runAgent({ runId: "B" });
    await vi.waitFor(() => expect(opened).toBe(true));
    let detached = false;
    const detach = agent.detachActiveRun().then(() => {
      detached = true;
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(detached).toBe(false);
    release.resolve();
    await detach;
    expect(agent.state).toEqual({ value: "A-finalized" });
    await Promise.all([runA, runB]);
  });

  it("a detachActiveRun made synchronously inside a finalizer does not wait on that finalizer after awaiting a newer run", async () => {
    const agent = new SnapshotAgent({ threadId: "t" });
    // Stand in for a newer run B that is still active while A's finalizer runs.
    const newerRun = deferred();
    const gate = deferred();
    let reentrant: Promise<void> | undefined;
    agent.subscribe({
      async onRunFinalized() {
        await gate.promise;
      },
    });
    agent.subscribe({
      onRunFinalized() {
        (agent as any).activeRunDetach$ = new Subject<void>();
        (agent as any).activeRunCompletionPromise = newerRun.promise;
        reentrant = agent.detachActiveRun();
        // The finalizer awaits the call it made: any wait on itself deadlocks.
        return reentrant;
      },
    });
    const runA = agent.runAgent({ runId: "A" });
    await Promise.resolve();
    gate.resolve();
    await vi.waitFor(() => expect(reentrant).toBeDefined());
    // B finishes only now. Had the call re-checked the callback depth after
    // this await it would wait on A's own finalizer, which waits on it.
    newerRun.resolve();
    await expect(
      Promise.race([
        Promise.all([runA, reentrant]).then(() => "ok"),
        new Promise((r) => setTimeout(() => r("deadlock"), 500)),
      ]),
    ).resolves.toBe("ok");
  });
});
