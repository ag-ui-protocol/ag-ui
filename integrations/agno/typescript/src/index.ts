/**
 * Agno is a framework for building Multi-Agent Systems with memory, knowledge and reasoning.
 * Check more about using Agno: https://docs.agno.com/
 */

import { HttpAgent } from "@ag-ui/client";
import type { AgentCapabilities } from "@ag-ui/core";

export class AgnoAgent extends HttpAgent {
  /**
   * Declares this agent's framework. A host reads `identity.type` to tell
   * which framework an agent runs on; a bundler can rename the class, so the
   * class name cannot tell it. Other capabilities stay undeclared, which AG-UI
   * reads as unknown, not as unsupported.
   */
  override async getCapabilities(): Promise<AgentCapabilities> {
    return { identity: { type: "agno" } };
  }
}
