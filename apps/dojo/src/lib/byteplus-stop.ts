import type { AbstractAgent } from "@ag-ui/client";

export type BytePlusStopScope = { threadId: string; runId: string };

type RunSnapshot = {
  current?: BytePlusStopScope;
  disconnected: boolean;
};

const observedRuns = new WeakMap<
  AbstractAgent,
  ReturnType<typeof createRunObserver>
>();

function createRunObserver(agent: AbstractAgent) {
  let snapshot: RunSnapshot = { disconnected: false };
  let activeInput: BytePlusStopScope | undefined;
  const listeners = new Set<() => void>();
  const update = (next: RunSnapshot) => {
    snapshot = next;
    for (const listener of listeners) listener();
  };
  const matches = (scope: BytePlusStopScope) =>
    snapshot.current?.threadId === scope.threadId &&
    snapshot.current?.runId === scope.runId;
  const disconnect = (scope: BytePlusStopScope) => {
    // A connect request can replay a native run with a different runId.
    if (
      snapshot.current?.threadId === scope.threadId &&
      activeInput?.threadId === scope.threadId &&
      activeInput?.runId === scope.runId
    )
      update({ ...snapshot, disconnected: true });
  };
  agent.subscribe({
    onRunInitialized: ({ input }) => {
      activeInput = { threadId: input.threadId, runId: input.runId };
    },
    onRunStartedEvent: ({ event }) => {
      update({
        current: { threadId: event.threadId, runId: event.runId },
        disconnected: false,
      });
    },
    onRunFinishedEvent: ({ event }) => {
      if (matches(event)) update({ disconnected: false });
    },
    onRunErrorEvent: ({ input }) => disconnect(input),
    onRunFailed: ({ input }) => disconnect(input),
    // Local teardown does not prove that the server's draining run has ended.
    onRunFinalized: ({ input }) => disconnect(input),
  });
  return {
    get current() {
      return snapshot.current;
    },
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** One observer per agent keeps its scope through chat/sidebar remounts. */
export function observeBytePlusRun(agent: AbstractAgent) {
  const existing = observedRuns.get(agent);
  if (existing) return existing;
  const scope = createRunObserver(agent);
  observedRuns.set(agent, scope);
  return scope;
}

/** Retry only the same application request, never a native provider action. */
export async function requestBytePlusStop(
  agentId: string,
  scope: BytePlusStopScope,
  fetchRequest: typeof fetch = fetch,
): Promise<void> {
  const response = await fetchRequest(
    "/api/copilotkit/byteplus-managed-agents-typescript",
    {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        method: "agent/stop",
        params: { agentId, threadId: scope.threadId },
        body: { runId: scope.runId },
      }),
      signal: AbortSignal.timeout(15_000),
    },
  );
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("Stop submission failed");
  }
  const body: unknown = await response.json();
  if (
    !body ||
    typeof body !== "object" ||
    !("stopped" in body) ||
    body.stopped !== true
  )
    throw new Error("Stop was not accepted for this run");
}
