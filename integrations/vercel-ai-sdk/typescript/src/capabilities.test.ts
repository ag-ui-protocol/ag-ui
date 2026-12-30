import { describe, expect, it } from "vitest";

import { VercelAISDKAgent } from "./index";

/**
 * A host such as the CopilotKit runtime reports which framework an agent runs
 * on from `identity.type`. The class name is no help: a bundler renames it.
 * The value must stay stable, because usage dashboards count it.
 */
describe("VercelAISDKAgent.getCapabilities", () => {
  it('declares identity.type "vercel-ai-sdk"', async () => {
    // The method reads no instance state, so the prototype answers without a
    // configured model.
    expect(
      await VercelAISDKAgent.prototype.getCapabilities.call(undefined),
    ).toEqual({
      identity: { type: "vercel-ai-sdk" },
    });
  });
});
