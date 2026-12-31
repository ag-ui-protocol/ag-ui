import { Agent } from "@mastra/core/agent";

// The page provides the generate_haiku tool, so the agent declares no tool of
// its own: a server tool with the same name takes precedence over the page's.
export const toolBasedGenerativeUIAgent = new Agent({
  id: 'tool_based_generative_ui',
  name: "tool_based_generative_ui",
  instructions: `
    You are a helpful assistant for creating haikus.
  `,
  model: "openai/gpt-4.1-mini",
});
