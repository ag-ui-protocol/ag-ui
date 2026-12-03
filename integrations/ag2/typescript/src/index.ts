/**
 * AG2 (formerly AutoGen) integration for the AG-UI protocol.
 * Connects to AG2 servers exposing AG-UI via AGUIStream.
 * @see https://docs.ag2.ai/latest/docs/user-guide/ag-ui/
 */

import { HttpAgent } from "@ag-ui/client";
import type { AgentCapabilities } from "@ag-ui/core";

export class Ag2Agent extends HttpAgent {
  /**
   * Declares this agent's framework. A host reads `identity.type` to tell
   * which framework an agent runs on; a bundler can rename the class, so the
   * class name cannot tell it. Other capabilities stay undeclared, which AG-UI
   * reads as unknown, not as unsupported.
   */
  override async getCapabilities(): Promise<AgentCapabilities> {
    return { identity: { type: "ag2" } };
  }
}
