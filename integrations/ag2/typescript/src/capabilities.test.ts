import { describe, expect, it } from "vitest";

import { Ag2Agent } from "./index";

/**
 * A host such as the CopilotKit runtime reports which framework an agent runs
 * on from `identity.type`. The class name is no help: a bundler renames it.
 * The value must stay stable, because usage dashboards count it.
 */
describe("Ag2Agent.getCapabilities", () => {
  it('declares identity.type "ag2"', async () => {
    const agent = new Ag2Agent({ url: "http://localhost:8000/" });

    expect(await agent.getCapabilities()).toEqual({
      identity: { type: "ag2" },
    });
  });
});
