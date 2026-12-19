import { describe, expect, it } from "vitest";

import { SpringAiAgent } from "./index";

/**
 * A host such as the CopilotKit runtime reports which framework an agent runs
 * on from `identity.type`. The class name is no help: a bundler renames it.
 * The value must stay stable, because usage dashboards count it.
 */
describe("SpringAiAgent.getCapabilities", () => {
  it('declares identity.type "spring-ai"', async () => {
    const agent = new SpringAiAgent({ url: "http://localhost:8080/" });

    expect(await agent.getCapabilities()).toEqual({
      identity: { type: "spring-ai" },
    });
  });
});
