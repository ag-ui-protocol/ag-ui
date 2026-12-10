/**
 * AG2 (formerly AutoGen) integration for the AG-UI protocol.
 * Connects to AG2 servers exposing AG-UI via AGUIStream.
 * @see https://docs.ag2.ai/latest/docs/user-guide/ag-ui/
 */

import { HttpAgent } from "@ag-ui/client";

/**
 * The return type of `getCapabilities()`, as the installed SDK declares it.
 * From `@ag-ui/client` 0.0.48 the SDK declares the method and this resolves
 * to its `AgentCapabilities`, so a subclass that overrides the method with
 * `Promise<AgentCapabilities>` still compiles. Earlier releases have no such
 * method, and the fallback keeps the published types valid there.
 */
type CompatibleCapabilities = HttpAgent extends {
  getCapabilities?: () => Promise<infer Capabilities>;
}
  ? Capabilities
  : { identity?: { type?: string } };

export class Ag2Agent extends HttpAgent {
  /**
   * Declares this agent's framework. A host reads `identity.type` to tell
   * which framework an agent runs on; a bundler can rename the class, so the
   * class name cannot tell it. Other capabilities stay undeclared, which AG-UI
   * reads as unknown, not as unsupported.
   *
   * The return type follows the installed SDK (see `CompatibleCapabilities`):
   * this package supports `@ag-ui/core` from 0.0.37, and `AgentCapabilities`
   * first shipped in 0.0.48.
   */
  override async getCapabilities(): Promise<CompatibleCapabilities> {
    return { identity: { type: "ag2" } };
  }
}
