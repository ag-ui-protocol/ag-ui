import { CopilotAgent, type CopilotAgentConfig, type CopilotClientPort } from "../dist/index.js";

export function defineAgent(
  client: CopilotClientPort,
  config: Omit<CopilotAgentConfig, "client">,
): CopilotAgent {
  return new CopilotAgent({
    client,
    model: process.env.COPILOT_MODEL,
    skipFrontendPermission: true,
    ...config,
    sessionConfig: { enableConfigDiscovery: false, hooks: { enableHostHooks: false }, ...config.sessionConfig },
  });
}
