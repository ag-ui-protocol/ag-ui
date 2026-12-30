import { describe, expect, it } from "vitest";

import { AWSStrandsAgent } from "./index";

/**
 * A host such as the CopilotKit runtime reports which framework an agent runs
 * on from `identity.type`. The class name is no help: a bundler renames it.
 * The value must stay stable, because usage dashboards count it.
 */
describe("AWSStrandsAgent.getCapabilities", () => {
  it('declares identity.type "aws-strands"', async () => {
    const agent = new AWSStrandsAgent({ url: "http://localhost:8000/" });

    expect(await agent.getCapabilities()).toEqual({
      identity: { type: "aws-strands" },
    });
  });
});
