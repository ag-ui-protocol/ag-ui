import { describe, expect, it } from "vitest";

import { OmnaraAgent } from "./agent";

/**
 * A host such as the CopilotKit runtime reports which framework an agent runs
 * on from `identity.type`. The class name is no help: a bundler renames it.
 * The value must stay stable, because usage dashboards count it.
 */
describe("OmnaraAgent.getCapabilities", () => {
  it('declares identity.type "omnara"', async () => {
    // The method reads no instance state, so the prototype answers without a
    // configured API client.
    expect(await OmnaraAgent.prototype.getCapabilities.call(undefined)).toEqual(
      {
        identity: { type: "omnara" },
      },
    );
  });
});
