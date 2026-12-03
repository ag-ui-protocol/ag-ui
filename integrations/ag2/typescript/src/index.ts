/**
 * AG2 (formerly AutoGen) integration for the AG-UI protocol.
 * Connects to AG2 servers exposing AG-UI via AGUIStream.
 * @see https://docs.ag2.ai/latest/docs/user-guide/ag-ui/
 */

import { HttpAgent } from "@ag-ui/client";

export class Ag2Agent extends HttpAgent {
  /**
   * Declares this agent's framework. A host reads `identity.type` to tell
   * which framework an agent runs on; a bundler can rename the class, so the
   * class name cannot tell it. Other capabilities stay undeclared, which AG-UI
   * reads as unknown, not as unsupported.
   *
   * The return type is written out rather than named `AgentCapabilities`:
   * this package supports `@ag-ui/core` from 0.0.37, and that type first
   * shipped in 0.0.48, so naming it would break the published types there.
   */
  override async getCapabilities(): Promise<{ identity: { type: string } }> {
    return { identity: { type: "ag2" } };
  }
}
