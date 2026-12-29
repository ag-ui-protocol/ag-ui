import { describe, expect, it } from "vitest";

import { LlamaIndexAgent } from "./index";

/**
 * A host such as the CopilotKit runtime reports which framework an agent runs
 * on from `identity.type`. The class name is no help: a bundler renames it.
 * The value must stay stable, because usage dashboards count it.
 */
describe("LlamaIndexAgent.getCapabilities", () => {
  it('declares identity.type "llamaindex"', async () => {
    const agent = new LlamaIndexAgent({ url: "http://localhost:8000/" });

    expect(await agent.getCapabilities()).toEqual({
      identity: { type: "llamaindex" },
    });
  });
});
