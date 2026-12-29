import { describe, expect, it } from "vitest";

import { ManagedAgentsAgent } from "./agent";

/**
 * A host such as the CopilotKit runtime reports which framework an agent runs
 * on from `identity.type`. The class name is no help: a bundler renames it.
 * The value must stay stable, because usage dashboards count it.
 */
describe("ManagedAgentsAgent.getCapabilities", () => {
  it('declares identity.type "claude-managed-agents"', async () => {
    // The method reads no instance state, so the prototype answers without a
    // configured client.
    expect(
      await ManagedAgentsAgent.prototype.getCapabilities.call(undefined),
    ).toEqual({
      identity: { type: "claude-managed-agents" },
    });
  });
});
