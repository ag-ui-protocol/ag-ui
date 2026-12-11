import { HttpAgent } from "@ag-ui/client";
import type { AgentSubscriber, RunAgentInput } from "@ag-ui/client";
import type { AgentCapabilities } from "@ag-ui/core";
import { reconcileLegacyResumeInterrupts } from "./interrupts";

export * from './agent'
export {
  langGraphInterruptToAGUI,
  langGraphInterruptsToAGUI,
  buildLgCommandResumeFromAgui,
  isLegacyCommandResume,
  reconcileLegacyResumeInterrupts,
  DEFAULT_RESUME_SENTINEL_CANCELLED,
  DEFAULT_RESUME_SENTINEL_MAP,
} from './interrupts'
export {
  getA2UITools,
  A2UI_OPERATIONS_KEY,
  BASIC_CATALOG_ID,
  type A2UIToolParams,
  type A2UISubagentModel,
} from './a2ui-tool'
// Re-export the toolkit types consumers need to type the shared params object
// and its callbacks (e.g. `onA2UIAttempt`) without depending on the toolkit
// package directly.
export type {
  A2UIGuidelines,
  A2UIRecoveryConfig,
  A2UIValidationCatalog,
  A2UIAttemptRecord,
} from '@ag-ui/a2ui-toolkit'
export class LangGraphHttpAgent extends HttpAgent {
  /**
   * Declares this agent's framework. A host reads `identity.type` to tell
   * which framework an agent runs on; a bundler can rename the class, so the
   * class name cannot tell it. Other capabilities stay undeclared, which AG-UI
   * reads as unknown, not as unsupported.
   */
  override async getCapabilities(): Promise<AgentCapabilities> {
    return { identity: { type: "langgraph" } };
  }

  // Mirror LangGraphAgent: keep legacy forwardedProps.command.resume working
  // when an upstream agent emits RUN_FINISHED.outcome=interrupt (which records
  // pendingInterrupts on the base AbstractAgent). Harmless otherwise — with a
  // plain RUN_FINISHED, pendingInterrupts stays empty and the bridge is a no-op.
  protected async onInitialize(
    input: RunAgentInput,
    subscribers: AgentSubscriber[],
  ) {
    reconcileLegacyResumeInterrupts(this, input);
    return super.onInitialize(input, subscribers);
  }
}