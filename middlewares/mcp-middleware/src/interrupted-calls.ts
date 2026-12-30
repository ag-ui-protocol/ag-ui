import type { Interrupt, ResumeEntry, ToolCall } from "@ag-ui/client";

/** Most calls remembered at once; the oldest is dropped first. */
const MAX_INTERRUPTED_CALLS = 1000;

/** Decides whether a `resolved` answer to an interrupt approves its call. */
export type IsApproved = (answer: ResumeEntry, interrupt: Interrupt) => boolean;

interface InterruptedCall {
  threadId: string;
  /** The interrupts that must all be approved before the call may run. */
  interrupts: Interrupt[];
  call: ToolCall;
}

/** The default approval: a payload object with `approved: true`. */
const hasApprovedTrue: IsApproved = ({ payload }) =>
  typeof payload === "object" &&
  payload !== null &&
  "approved" in payload &&
  payload.approved === true;

/**
 * The calls that interrupted runs left open, as the agent streamed them, kept
 * until the user answers the interrupt.
 */
export class InterruptedCalls {
  private readonly entries = new Map<string, InterruptedCall>();

  constructor(private readonly isApproved: IsApproved = hasApprovedTrue) {}

  /**
   * Remember the calls the interrupts are about: the one an interrupt names
   * in `toolCallId`, or, for an interrupt that names none, every call no other
   * interrupt names.
   */
  remember(threadId: string, interrupts: Interrupt[], calls: ToolCall[]): void {
    const unbound = interrupts.filter((i) => i.toolCallId === undefined);
    for (const call of calls) {
      const bound = interrupts.filter((i) => i.toolCallId === call.id);
      const relevant = bound.length > 0 ? bound : unbound;
      if (relevant.length === 0) continue;

      const key = JSON.stringify([threadId, call.id]);
      this.entries.delete(key); // Re-inserting makes it the newest.
      this.entries.set(key, { threadId, interrupts: relevant, call });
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
      const answered = entry.interrupts.map((interrupt) => ({
        interrupt,
        answers: resume.filter((r) => r.interruptId === interrupt.id),
      }));
      if (answered.some(({ answers }) => answers.length === 0)) continue;

      this.entries.delete(key);
      const allApproved = answered.every(({ interrupt, answers }) =>
        answers.every((answer) => this.approves(answer, interrupt)),
      );
      if (allApproved) approved.push(entry.call);
    }
    return approved;
  }

  /** Anything but `true` from the callback, or a throw, is no approval. */
  private approves(answer: ResumeEntry, interrupt: Interrupt): boolean {
    if (answer.status !== "resolved") return false;
    try {
      return this.isApproved(answer, interrupt) === true;
    } catch (error) {
      console.error(
        `[MCPMiddleware] isApproved failed for interrupt ${interrupt.id}:`,
        error,
      );
      return false;
    }
  }
}
