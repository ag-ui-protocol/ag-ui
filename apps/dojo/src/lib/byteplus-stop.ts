import type { AbstractAgent } from "@ag-ui/client";

export type BytePlusStopScope = { threadId: string; runId: string };

const observedRuns = new WeakMap<
  AbstractAgent,
  { current?: BytePlusStopScope }
>();

/** One observer per agent keeps its scope through chat/sidebar remounts. */
export function observeBytePlusRun(agent: AbstractAgent) {
  const existing = observedRuns.get(agent);
  if (existing) return existing;
  const scope: { current?: BytePlusStopScope } = {};
  observedRuns.set(agent, scope);
  agent.subscribe({
    onRunStartedEvent: ({ event }) => {
      scope.current = { threadId: event.threadId, runId: event.runId };
    },
    onRunFinishedEvent: ({ event }) => {
      if (scope.current?.runId === event.runId) scope.current = undefined;
    },
    onRunFinalized: ({ input }) => {
      if (scope.current?.runId === input.runId) scope.current = undefined;
    },
  });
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
