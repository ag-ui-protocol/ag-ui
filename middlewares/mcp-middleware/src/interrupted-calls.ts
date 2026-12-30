import type { Interrupt, ResumeEntry, ToolCall } from "@ag-ui/client";
import type { ResolvedMCPTool } from "./index";

/**
 * Most calls remembered at once. Beyond that, the one whose latest interrupt is
 * the oldest is dropped, blocked or not. If the agent issues a dropped call
 * again, it counts as a new one.
 */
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
  /**
   * The call was declined, its approval was used, or a later interrupt left it
   * out. No answer approves it anymore; only a new entry can replace it.
   */
  blocked: boolean;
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
 * The calls that interrupted runs left open, as the agent streamed them. A call
 * once put to the user runs only by claiming an approval, and an approval can be
 * claimed once. Its entry is only replaced by a new interrupt for the same call,
 * or dropped at the limit.
 */
export class InterruptedCalls {
  private readonly entries = new Map<string, InterruptedCall>();

  constructor(private readonly isApproved: IsApproved = hasApprovedTrue) {}

  /**
   * Remember the calls the interrupts are about: the one an interrupt names
   * in `toolCallId`, or, for an interrupt that names none, every call no other
   * interrupt names.
   *
   * The thread's earlier interrupts no longer count, because interrupt ids are
   * unique only within a run. An earlier call that a new interrupt names waits
   * for that interrupt's answer, unless it was blocked or the agent started it
   * again since (`startedIds`). Every other earlier call is blocked until an
   * interrupt covers it as issued again.
   */
  remember(
    threadId: string,
    interrupts: Interrupt[],
    issued: MCPToolCall[],
    startedIds: { has(id: string): boolean },
  ): void {
    const askedAgain: MCPToolCall[] = [];
    for (const entry of this.entries.values()) {
      const { call, tool } = entry;
      if (entry.threadId !== threadId) continue;
      if (
        !entry.blocked &&
        interrupts.some((i) => i.toolCallId === call.id) &&
        !startedIds.has(call.id)
      ) {
        askedAgain.push({ call, tool });
      }
      entry.blocked = true;
      entry.interrupts = [];
    }

    const unbound = interrupts.filter((i) => i.toolCallId === undefined);
    for (const { call, tool } of [...askedAgain, ...issued]) {
      const bound = interrupts.filter((i) => i.toolCallId === call.id);
      const relevant = bound.length > 0 ? bound : unbound;
      if (relevant.length === 0) continue;

      const key = keyOf(threadId, call);
      this.entries.delete(key); // The new entry goes to the end.
      this.entries.set(key, {
        threadId,
        interrupts: relevant,
        call,
        tool,
        blocked: false,
      });
    }
    for (const key of this.entries.keys()) {
      if (this.entries.size <= MAX_INTERRUPTED_CALLS) break;
      this.entries.delete(key);
    }
  }

  /**
   * Apply the answers a run starts with and return the thread's remembered
   * calls. A declined call is blocked, however the run ends. The approved ones
   * are for `claim`; until then their approval isn't used, so that a run that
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
      if (entry.blocked) continue;
      const answered = entry.interrupts.map((interrupt) => ({
        interrupt,
        answers: resume.filter((r) => r.interruptId === interrupt.id),
      }));
      const noneDeclined = answered.every(({ interrupt, answers }) =>
        answers.every((answer) => this.approves(answer, interrupt)),
      );
      if (!noneDeclined) {
        entry.blocked = true;
      } else if (answered.every(({ answers }) => answers.length > 0)) {
        approved.push(entry);
      }
    }
    return { remembered, approved };
  }

  /**
   * Use the approvals and return the calls that got theirs. A call that another
   * run claimed, or that a later interrupt replaced or blocked, is left out.
   */
  claim(approved: InterruptedCall[]): InterruptedCall[] {
    return approved.filter((entry) => {
      const key = keyOf(entry.threadId, entry.call);
      if (this.entries.get(key) !== entry || entry.blocked) return false;
      entry.blocked = true;
      return true;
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
