import type { AbstractAgent } from "@ag-ui/client";
import type { CopilotKitCore } from "@copilotkit/react-core/v2";

type DecisionStatus = "submitting" | "submitted" | "failed";
type ApprovalSnapshot = {
  decisions: ReadonlyMap<string, DecisionStatus>;
  recovery: "idle" | "reconnecting" | "replayed" | "failed";
};
type ApprovalCore = Pick<CopilotKitCore, "subscribe" | "connectAgent">;

const decisionKey = (threadId: string, interruptId: string) =>
  JSON.stringify([threadId, interruptId]);
const observers = new WeakMap<
  AbstractAgent,
  ReturnType<typeof createObserver>
>();

function createObserver(agent: AbstractAgent) {
  let snapshot: ApprovalSnapshot = { decisions: new Map(), recovery: "idle" };
  const listeners = new Set<() => void>();
  const update = (next: ApprovalSnapshot) => {
    snapshot = next;
    for (const listener of listeners) listener();
  };
  const setDecision = (
    threadId: string,
    id: string,
    status: DecisionStatus,
  ) => {
    const decisions = new Map(snapshot.decisions);
    decisions.set(decisionKey(threadId, id), status);
    update({ ...snapshot, decisions });
  };
  const failResume = ({
    input,
  }: {
    input: { threadId: string; resume?: { interruptId: string }[] };
  }) => {
    for (const { interruptId } of input.resume ?? []) {
      if (snapshot.decisions.has(decisionKey(input.threadId, interruptId)))
        setDecision(input.threadId, interruptId, "failed");
    }
  };
  agent.subscribe({
    onRunErrorEvent: failResume,
    onRunFailed: failResume,
  });
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    decision: (id: string, threadId = agent.threadId) =>
      snapshot.decisions.get(decisionKey(threadId, id)),
    setDecision,
    setRecovery: (recovery: ApprovalSnapshot["recovery"]) =>
      update({ ...snapshot, recovery }),
  };
}

/** Retained attempts prevent a remounted, stale interrupt from resending a decision. */
export function observeBytePlusApproval(agent: AbstractAgent) {
  const existing = observers.get(agent);
  if (existing) return existing;
  const observer = createObserver(agent);
  observers.set(agent, observer);
  return observer;
}

/** CopilotKit reports some failures through onError and fulfills runAgent/resolve. */
async function withLifecycleErrors(
  agent: AbstractAgent,
  core: ApprovalCore,
  operation: () => Promise<unknown>,
) {
  const threadId = agent.threadId;
  let failed = false;
  const unfinishedRuns = new Set<string>();
  const subscription = core.subscribe({
    onError: ({ context }) => {
      if (
        context.agentId === agent.agentId &&
        (context.threadId === undefined || context.threadId === threadId)
      )
        failed = true;
    },
  });
  const agentSubscription = agent.subscribe({
    onRunInitialized: ({ input }) => {
      if (input.threadId === threadId && input.resume?.length)
        unfinishedRuns.add(input.runId);
    },
    onRunStartedEvent: ({ event }) => {
      if (event.threadId === threadId) unfinishedRuns.add(event.runId);
    },
    onRunFinishedEvent: ({ event }) => {
      if (event.threadId === threadId) unfinishedRuns.delete(event.runId);
    },
    onRunErrorEvent: ({ input }) => {
      if (input.threadId === threadId) failed = true;
    },
    onRunFailed: ({ input }) => {
      if (input.threadId === threadId) failed = true;
    },
  });
  try {
    await operation();
    if (failed || unfinishedRuns.size)
      throw new Error(
        "Approval operation failed or detached without completion",
      );
  } finally {
    subscription.unsubscribe();
    agentSubscription.unsubscribe();
  }
}

export async function requestBytePlusApproval(
  agent: AbstractAgent,
  core: ApprovalCore,
  interruptId: string,
  decide: () => Promise<unknown>,
) {
  const observer = observeBytePlusApproval(agent);
  const threadId = agent.threadId;
  if (observer.decision(interruptId, threadId))
    throw new Error(
      "This decision was already attempted; retained metadata cannot authorize a retry",
    );
  // Fail closed rather than evicting old attempts and permitting a stale retry.
  if (observer.getSnapshot().decisions.size >= 128)
    throw new Error("Approval attempt limit reached");
  observer.setDecision(threadId, interruptId, "submitting");
  try {
    await withLifecycleErrors(agent, core, decide);
    if (observer.decision(interruptId, threadId) === "failed")
      throw new Error("Approval submission failed");
    observer.setDecision(threadId, interruptId, "submitted");
  } catch {
    observer.setDecision(threadId, interruptId, "failed");
    throw new Error("Approval submission failed; native acceptance is unknown");
  }
}

/** Explicit runtime replay only. It neither resends a decision nor proves native acceptance. */
export async function reconnectBytePlusApproval(
  agent: AbstractAgent,
  core: ApprovalCore,
) {
  const observer = observeBytePlusApproval(agent);
  if (observer.getSnapshot().recovery === "reconnecting") return;
  observer.setRecovery("reconnecting");
  try {
    await withLifecycleErrors(agent, core, () => core.connectAgent({ agent }));
    observer.setRecovery("replayed");
  } catch {
    observer.setRecovery("failed");
  }
}
