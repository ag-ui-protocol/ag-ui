import { describe, expect, it } from "vitest";

import { LangGraphHttpAgent } from "./index";

/**
 * A host such as the CopilotKit runtime reports which framework an agent runs
 * on from `identity.type`. The class name is no help: a bundler renames it.
 * The value must stay stable, because usage dashboards count it.
 */
describe("LangGraphHttpAgent.getCapabilities", () => {
  it('declares identity.type "langgraph", as LangGraphAgent does', async () => {
    const agent = new LangGraphHttpAgent({ url: "http://localhost:8000/" });

    expect(await agent.getCapabilities()).toEqual({
      identity: { type: "langgraph" },
    });
  });
});
