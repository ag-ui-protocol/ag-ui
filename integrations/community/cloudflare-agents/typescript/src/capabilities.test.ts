import { describe, expect, it } from "vitest";

import { CloudflareAgentsClient, CloudflareAgentsHttpAgent } from "./client";

/**
 * A host such as the CopilotKit runtime reports which framework an agent runs
 * on from `identity.type`. The class name is no help: a bundler renames it.
 * The value must stay stable, because usage dashboards count it.
 */
describe("Cloudflare agent clients.getCapabilities", () => {
  it('declares identity.type "cloudflare-agents" over HTTP', async () => {
    const agent = new CloudflareAgentsHttpAgent({
      url: "http://localhost:8787/",
    });

    expect(await agent.getCapabilities()).toEqual({
      identity: { type: "cloudflare-agents" },
    });
  });

  it('declares identity.type "cloudflare-agents" over WebSocket', async () => {
    // The method reads no instance state, so the prototype answers without
    // opening a socket.
    expect(
      await CloudflareAgentsClient.prototype.getCapabilities.call(undefined),
    ).toEqual({ identity: { type: "cloudflare-agents" } });
  });
});
