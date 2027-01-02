"use client";
import React, {
  useCallback,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  CopilotChat,
  useAgent,
  useConfigureSuggestions,
  useCopilotKit,
} from "@copilotkit/react-core/v2";
import {
  ApprovalPanel,
  type SkippedNotice,
} from "@/components/tool-approval-panel";
import {
  ApprovalSession,
  batchAtClick,
  collectApprovals,
  settleAnswer,
  type ResumeAgent,
  type ResumeHost,
} from "@/tool-approval";

// The Tool Approval chat for the CLI Agent Orchestrator integration only. It
// shows a card for every pending CAO interrupt, sends one resume run once all
// are answered, locks answers that were sent in a failed batch, and shows a
// "Delivery unconfirmed" notice. The Mastra page is unchanged and does not use it.

const CAO_SUGGESTIONS = [
  {
    title: "Show what the team is waiting on",
    message: "Show me which agents are waiting on an approval.",
  },
  {
    title: "Check pending approvals",
    message: "Check which agents have a pending approval.",
  },
];

export const CaoApprovalChat = () => {
  useConfigureSuggestions({
    suggestions: CAO_SUGGESTIONS,
    available: "always",
  });

  const { copilotkit } = useCopilotKit();
  const { agent } = useAgent({ agentId: "tool_approval", updates: [] });

  // The open interrupts are the agent's own pending interrupts, read after
  // every run. A run that fails leaves them pending (the client refuses any
  // run that does not answer them), so the cards stay until a resume works.
  // The client replaces the array and never mutates it, so it is a stable
  // snapshot.
  const subscribe = useCallback(
    (onChange: () => void) => {
      const subscription = agent.subscribe({ onRunFinalized: onChange });
      return () => subscription.unsubscribe();
    },
    [agent],
  );
  const pending = () => agent.pendingInterrupts;
  const open = useSyncExternalStore(subscribe, pending, pending);
  const [, refresh] = useReducer((count: number) => count + 1, 0);

  const session = useMemo(
    () =>
      new ApprovalSession(
        copilotkit as unknown as ResumeHost,
        agent as unknown as ResumeAgent,
      ),
    [copilotkit, agent],
  );
  const [answered, setAnswered] = useState<ReadonlyMap<string, boolean>>(
    new Map(),
  );
  const [locked, setLocked] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Answers CAO skipped: the card is gone and this says why.
  const [notices, setNotices] = useState<SkippedNotice[]>([]);
  const busy = useRef(false);

  const visible = () =>
    collectApprovals(undefined, open).filter(
      (entry) => entry.id === undefined || !session.skippedIds().has(entry.id),
    );

  // CAO publishes each waiting terminal as a standard interrupt, and answering
  // resumes the run with `{ approved }`.
  const decide = async (id: string, approved: boolean) => {
    if (busy.current) return;
    // Build the batch from the agent's pending interrupts now, not from the
    // last render: a card whose interrupt was already resolved sends nothing.
    const fresh = [...agent.pendingInterrupts];
    const batchEntries = collectApprovals(undefined, fresh);
    const batch = batchAtClick(batchEntries, session.skippedIds(), id);
    if (!batch) {
      refresh();
      return;
    }
    busy.current = true;
    setSending(true);
    setError(null);
    setNotices([]);
    const outcome = await settleAnswer(
      () => session.answer(batch, id, approved),
      () => {
        busy.current = false;
        setSending(false);
      },
    );
    // Nothing was sent or recorded. A blocked click may mean CAO changed its
    // options since the last render, so render again from the agent's
    // pending interrupts to show the cards as they are now.
    if (outcome === "blocked") refresh();
    if (outcome === "locked" || outcome === "blocked") return;
    // The card keeps showing its answer until the whole batch is delivered.
    setAnswered((all) => new Map(all).set(id, approved));
    if (outcome !== "waiting") {
      if (outcome.ok) {
        setAnswered(new Map());
        setLocked(new Map());
        if (outcome.notices)
          setNotices(
            outcome.notices.map((notice) => ({
              ...notice,
              label: batchEntries.find((entry) => entry.id === notice.id)
                ?.request.cao?.terminalId,
            })),
          );
      } else {
        // Lock what was dispatched: CAO may have applied some of it. A setup
        // failure dispatched nothing, so nothing is locked.
        setLocked(new Map(session.sentAnswers()));
        setError(outcome.message);
      }
    }
  };

  return (
    <div className="flex justify-center items-center h-full w-full">
      <div className="flex flex-col h-full w-full md:w-8/10 md:h-8/10 rounded-lg">
        <ApprovalPanel
          approvals={visible()}
          notices={notices}
          answered={answered}
          locked={locked}
          sending={sending}
          error={error}
          onDecide={decide}
        />
        <CopilotChat
          agentId="tool_approval"
          className="min-h-0 flex-1 rounded-2xl max-w-6xl mx-auto"
        />
      </div>
    </div>
  );
};
