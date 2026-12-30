import type { Interrupt, ResumeEntry, ToolCall } from "@ag-ui/client";

/** Most calls remembered at once; the oldest is dropped first. */
const MAX_INTERRUPTED_CALLS = 1000;

interface InterruptedCall {
  threadId: string;
  /** The interrupts that must all be answered before the call may run. */
  interruptIds: string[];
  call: ToolCall;
}

/**
 * `resolved` carries the user's answer in the payload, and the protocol's
 * example of a denial is `{ approved: false }`. Any other payload is for the
 * agent to interpret.
 */
function isApproval({ status, payload }: ResumeEntry): boolean {
  const denied =
    typeof payload === "object" &&
    payload !== null &&
    "approved" in payload &&
    payload.approved === false;
  return status === "resolved" && !denied;
}

/**
 * The calls that interrupted runs left open, as the agent streamed them, kept
 * until the user answers the interrupt.
 */
export class InterruptedCalls {
  private readonly entries = new Map<string, InterruptedCall>();

  /**
   * Remember the calls the interrupts are about: the one an interrupt names
   * in `toolCallId`, or, for an interrupt that names none, every call no other
   * interrupt names.
   */
  remember(threadId: string, interrupts: Interrupt[], calls: ToolCall[]): void {
    const unbound = interrupts.filter((i) => i.toolCallId === undefined);
    for (const call of calls) {
      const bound = interrupts.filter((i) => i.toolCallId === call.id);
      const interruptIds = (bound.length > 0 ? bound : unbound).map(
        (i) => i.id,
      );
      if (interruptIds.length === 0) continue;

      const key = JSON.stringify([threadId, call.id]);
      this.entries.delete(key); // Re-inserting makes it the newest.
      this.entries.set(key, { threadId, interruptIds, call });
    }
    for (const key of this.entries.keys()) {
      if (this.entries.size <= MAX_INTERRUPTED_CALLS) break;
      this.entries.delete(key);
    }
  }

  /**
   * Remove the calls whose interrupts `resume` answers and return the approved
   * ones. Removing them here lets each answer count only once.
   */
  take(threadId: string, resume: ResumeEntry[] = []): ToolCall[] {
    const approved: ToolCall[] = [];
    for (const [key, entry] of this.entries) {
      if (entry.threadId !== threadId) continue;
      const answered = entry.interruptIds.every((id) =>
        resume.some((r) => r.interruptId === id),
      );
      if (!answered) continue;

      this.entries.delete(key);
      const answers = resume.filter((r) =>
        entry.interruptIds.includes(r.interruptId),
      );
      if (answers.every(isApproval)) approved.push(entry.call);
    }
    return approved;
  }
}
