import { describe, expect, it } from "vitest";

import { ClaudeAgentAdapter } from "./adapter";

/**
 * A host such as the CopilotKit runtime reports which framework an agent runs
 * on from `identity.type`. The class name is no help: a bundler renames it.
 * The value must stay stable, because usage dashboards count it.
 */
describe("ClaudeAgentAdapter.getCapabilities", () => {
  it('declares identity.type "claude-agent-sdk"', async () => {
    // The method reads no instance state, so the prototype answers without a
    // configured client.
    expect(
      await ClaudeAgentAdapter.prototype.getCapabilities.call(undefined),
    ).toEqual({
      identity: { type: "claude-agent-sdk" },
    });
  });
});
