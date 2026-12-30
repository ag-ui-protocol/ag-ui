import type { Interrupt, ResumeEntry, ToolCall } from "@ag-ui/client";
import type { ResolvedMCPTool } from "./index";

/** Most calls remembered at once; the oldest is dropped first. */
const MAX_INTERRUPTED_CALLS = 1000;

/** Decides whether a `resolved` answer to an interrupt approves its call. */
export type IsApproved = (answer: ResumeEntry, interrupt: Interrupt) => boolean;

/**
 * A call with the tool it was issued for. The name in the call identifies that
 * tool only within one run: the exposed names depend on the run's other tools.
 */
export interface MCPToolCall {
  call: ToolCall;
  tool: ResolvedMCPTool;
}

interface InterruptedCall extends MCPToolCall {
  threadId: string;
  /** The interrupts that must all be approved before the call may run. */
  interrupts: Interrupt[];
  /** Kept until the next interrupt, so the call can't come back before it. */
  declined: boolean;
}

const keyOf = (threadId: string, call: ToolCall) =>
  JSON.stringify([threadId, call.id]);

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
   *
   * This replaces what the thread's earlier interrupts left, because interrupt
   * ids are unique only within a run. An earlier call stays only if a new
   * interrupt names it, and then waits for that interrupt's answer. One that
   * was declined or that the agent started again since (`startedIds`) doesn't
   * stay.
   */
  remember(
    threadId: string,
    interrupts: Interrupt[],
    issued: MCPToolCall[],
    startedIds: { has(id: string): boolean },
  ): void {
    const askedAgain: MCPToolCall[] = [];
    for (const [key, entry] of this.entries) {
      const { call, tool, declined } = entry;
      if (entry.threadId !== threadId) continue;
      this.entries.delete(key);
      if (
        !declined &&
        interrupts.some((i) => i.toolCallId === call.id) &&
        !startedIds.has(call.id)
      ) {
        askedAgain.push({ call, tool });
      }
    }

    const unbound = interrupts.filter((i) => i.toolCallId === undefined);
    for (const { call, tool } of [...askedAgain, ...issued]) {
      const bound = interrupts.filter((i) => i.toolCallId === call.id);
      const relevant = bound.length > 0 ? bound : unbound;
      if (relevant.length === 0) continue;

      const key = keyOf(threadId, call);
      this.entries.set(key, {
        threadId,
        interrupts: relevant,
        call,
        tool,
        declined: false,
      });
    }
    for (const key of this.entries.keys()) {
      if (this.entries.size <= MAX_INTERRUPTED_CALLS) break;
      this.entries.delete(key);
    }
  }

  /**
   * Apply the answers a run starts with and return the thread's remembered
   * calls. A declined call stays declined, however the run ends. The approved
   * ones are for `take`; until then they stay remembered, so that a run that
   * fails can be repeated.
   */
  answer(
    threadId: string,
    resume: ResumeEntry[] = [],
  ): { remembered: InterruptedCall[]; approved: InterruptedCall[] } {
    const remembered: InterruptedCall[] = [];
    const approved: InterruptedCall[] = [];
    for (const entry of this.entries.values()) {
      if (entry.threadId !== threadId) continue;
      remembered.push(entry);
      if (entry.declined) continue;
      const answered = entry.interrupts.map((interrupt) => ({
        interrupt,
        answers: resume.filter((r) => r.interruptId === interrupt.id),
      }));
      const noneDeclined = answered.every(({ interrupt, answers }) =>
        answers.every((answer) => this.approves(answer, interrupt)),
      );
      if (!noneDeclined) {
        entry.declined = true;
      } else if (answered.every(({ answers }) => answers.length > 0)) {
        approved.push(entry);
      }
    }
    return { remembered, approved };
  }

  /**
   * Remove the approved calls and return those that were still remembered. A
   * call another run took, or a later interrupt replaced, is left out.
   */
  take(approved: InterruptedCall[]): InterruptedCall[] {
    return approved.filter((entry) => {
      const key = keyOf(entry.threadId, entry.call);
      if (this.entries.get(key) !== entry || entry.declined) return false;
      return this.entries.delete(key);
    });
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
