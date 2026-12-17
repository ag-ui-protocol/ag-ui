import { describe, expect, it } from "vitest";

import { WatsonxAgent } from "./index";
import { WatsonxRunsAgent } from "./runs-agent";

/**
 * A host such as the CopilotKit runtime reports which framework an agent runs
 * on from `identity.type`. The class name is no help: a bundler renames it.
 * The value must stay stable, because usage dashboards count it.
 */
describe("WatsonxAgent.getCapabilities", () => {
  it('declares identity.type "watsonx"', async () => {
    // The method reads no instance state, so the prototype answers without a
    // configured client.
    expect(
      await WatsonxAgent.prototype.getCapabilities.call(undefined),
    ).toEqual({
      identity: { type: "watsonx" },
    });
    expect(
      await WatsonxRunsAgent.prototype.getCapabilities.call(undefined),
    ).toEqual({
      identity: { type: "watsonx" },
    });
  });
});
