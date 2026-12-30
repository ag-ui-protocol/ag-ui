import "server-only";

import type { AbstractAgent } from "@ag-ui/client";
import type { AgentsMap } from "./types/agents";
import { mapAgents } from "./utils/agents";
import { MiddlewareStarterAgent } from "@ag-ui/middleware-starter";
import { ServerStarterAgent } from "@ag-ui/server-starter";
import { ServerStarterAllFeaturesAgent } from "@ag-ui/server-starter-all-features";
import { MastraClient } from "@mastra/client-js";
import { MastraAgent } from "@ag-ui/mastra";

// pnpm may resolve separate @mastra/* installations for dojo vs @ag-ui/mastra,
// which makes the client/agent types mismatch nominally on private fields. The
// casts below are deliberate, but target these exact expected types rather than
// widening to `any`.
type RemoteAgentsOptions = Parameters<typeof MastraAgent.getRemoteAgents>[0];
type LocalAgentsOptions = Parameters<typeof MastraAgent.getLocalAgents>[0];
type MastraAgentOptions = ConstructorParameters<typeof MastraAgent>[0];
// import { VercelAISDKAgent } from "@ag-ui/vercel-ai-sdk";
// import { openai } from "@ai-sdk/openai";
import { LangGraphAgent, LangGraphHttpAgent } from "@ag-ui/langgraph";
import { AgnoAgent } from "@ag-ui/agno";
import { LlamaIndexAgent } from "@ag-ui/llamaindex";
import { CrewAIAgent } from "@ag-ui/crewai";
import getEnvVars from "./env";
import { mastra } from "./mastra";
import {
  a2uiDynamicSchemaAgent,
  a2uiRecoveryAgent,
  a2uiInjectConfig,
} from "./mastra/agents/a2ui";
import { a2uiFixedSchemaAgent } from "./mastra/agents/a2ui-fixed";
import { PydanticAIAgent } from "@ag-ui/pydantic-ai";
import { ADKAgent } from "@ag-ui/adk";
import { AntigravityAgent } from "@ag-ui/antigravity";
import { createADKJSDojoAgents } from "@ag-ui/adk-js-examples";
import { SpringAiAgent } from "@ag-ui/spring-ai";
import { HttpAgent } from "@ag-ui/client";
import { A2ADojoAgent } from "./lib/a2a-run-guidance";
import { AWSStrandsAgent } from "@ag-ui/aws-strands";
import { A2AAgent } from "@ag-ui/a2a";
import { A2AClient } from "@a2a-js/sdk/client";
import { LangChainAgent } from "@ag-ui/langchain";
import { Ag2Agent } from "@ag-ui/ag2";
import { LangroidHttpAgent } from "@ag-ui/langroid";
import { WatsonxAgent } from "@ag-ui/watsonx";
import { OmnaraAgent, type BackendTool } from "@ag-ui/omnara";
import { A2UIMiddleware } from "@ag-ui/a2ui-middleware";
import { DOJO_A2UI_MIDDLEWARE_CONFIG } from "./a2ui-config";
import {
  CREWAI_CONVERSATIONAL_AGENT_PATHS,
  CREWAI_FLOW_AGENT_PATHS,
} from "./crewai";

const envVars = getEnvVars();

// Per-agent A2UI inject whitelist for the adk-middleware integration. These
// subagent demos wire no a2ui tool themselves and rely on the adapter
// auto-injecting `generate_a2ui` when it sees `injectA2UITool`. Injection is
// applied per-agent (NOT integration-wide) so `a2ui_fixed_schema` — which uses
// direct tools — never gets `generate_a2ui` injected. These agents are excluded
// from the runtime-level a2ui config in route.ts to avoid double-applying the
// middleware (the per-request clone copies construction-time `.use()`).
export const ADK_A2UI_INJECT_AGENTS: string[] = ["a2ui_dynamic_schema"];

// Per-agent A2UI inject whitelist for the AWS Strands integrations (TS + Py).
// These demos are plain Strands agents with no a2ui tool of their own and rely
// on the adapter auto-injecting `generate_a2ui`. `a2ui_fixed_schema` is
// deliberately excluded: it wires its OWN backend tools (search_flights /
// search_hotels) that return a fixed-layout envelope, so it must NOT get
// `generate_a2ui` injected alongside them. Injection is applied per-agent here
// (NOT integration-wide) and these agents are excluded from the runtime-level
// a2ui config in route.ts to avoid double-applying the middleware.
// `a2ui_advanced` runs the SAME backend agent as `a2ui_dynamic_schema` (the
// demo is frontend-only: a custom progress renderer plus action handlers), so
// it needs the same per-agent injection.
export const STRANDS_A2UI_INJECT_AGENTS: string[] = [
  "a2ui_dynamic_schema",
  "a2ui_advanced",
  "a2ui_recovery",
];

// Per-agent A2UI inject whitelist for the CrewAI integration. Its dynamic and
// recovery demos wire no A2UI tool and rely on the adapter auto-injecting
// `generate_a2ui` when it sees `injectA2UITool`; `a2ui_fixed_schema` wires its
// own backend tools (search_flights / search_hotels) and must NOT get
// `generate_a2ui` injected alongside them. Applied per-agent here and excluded
// from the runtime-level a2ui config in route.ts to avoid double-applying.
export const CREWAI_A2UI_INJECT_AGENTS: string[] = [
  "a2ui_dynamic_schema",
  "a2ui_recovery",
];

function createCrewAIIntegrationAgents<const T extends Record<string, string>>(
  paths: T,
) {
  const agents = mapAgents(
    (path) => new CrewAIAgent({ url: `${envVars.crewAiUrl}/${path}` }),
    paths,
  );
  for (const id of CREWAI_A2UI_INJECT_AGENTS) {
    (agents as Record<string, AbstractAgent>)[id]?.use(
      new A2UIMiddleware(DOJO_A2UI_MIDDLEWARE_CONFIG),
    );
  }
  return agents;
}

export const agentsIntegrations = {
  "middleware-starter": async () => ({
    agentic_chat: new MiddlewareStarterAgent(),
  }),

  "pydantic-ai": async () =>
    mapAgents(
      (path) =>
        new PydanticAIAgent({ url: `${envVars.pydanticAIUrl}/${path}` }),
      {
        agentic_chat: "agentic_chat",
        // A chat agent that writes the client's context into its prompt.
        generative_ui_markdown: "generative_ui",
        generative_ui_tool: "generative_ui",
        agentic_chat_multimodal: "agentic_chat_multimodal",
        agentic_generative_ui: "agentic_generative_ui",
        human_in_the_loop: "human_in_the_loop",
        // TODO: Re-enable this once production builds no longer break
        // predictive_state_updates: "predictive_state_updates",
        shared_state: "shared_state",
        tool_based_generative_ui: "tool_based_generative_ui",
        backend_tool_rendering: "backend_tool_rendering",
      },
    ),

  "server-starter": async () => ({
    agentic_chat: new ServerStarterAgent({ url: envVars.serverStarterUrl }),
  }),

  "adk-middleware": async () => {
    const agents = mapAgents(
      (path) => new ADKAgent({ url: `${envVars.adkMiddlewareUrl}/${path}/` }),
      {
        agentic_chat: "chat",
        agentic_generative_ui: "adk-agentic-generative-ui",
        tool_based_generative_ui: "adk-tool-based-generative-ui",
        human_in_the_loop: "adk-human-in-loop-agent",
        backend_tool_rendering: "backend_tool_rendering",
        shared_state: "adk-shared-state-agent",
        predictive_state_updates: "adk-predictive-state-agent",
        a2ui_fixed_schema: "adk-a2ui-fixed-schema",
        a2ui_dynamic_schema: "adk-a2ui-dynamic-schema",
        a2ui_recovery: "adk-a2ui-recovery",
        interrupt: "adk-interrupt-agent",
      },
    );
    // Whitelist-driven per-agent A2UI injection (see ADK_A2UI_INJECT_AGENTS).
    for (const id of ADK_A2UI_INJECT_AGENTS) {
      (agents as Record<string, AbstractAgent>)[id]?.use(
        new A2UIMiddleware(DOJO_A2UI_MIDDLEWARE_CONFIG),
      );
    }
    return agents;
  },

  antigravity: async () =>
    mapAgents(
      (path) => new AntigravityAgent({ url: `${envVars.antigravityUrl}/${path}` }),
      {
        agentic_chat: "agentic_chat",
        human_in_the_loop: "human_in_the_loop",
        shared_state: "shared_state",
        tool_based_generative_ui: "tool_based_generative_ui",
        backend_tool_rendering: "backend_tool_rendering",
        v1_agentic_chat: "agentic_chat",
        agentic_chat_multimodal: "agentic_chat_multimodal",
        agentic_chat_reasoning: "agentic_chat_reasoning",
        agentic_generative_ui: "agentic_generative_ui",
        a2ui_fixed_schema: "a2ui_fixed_schema",
        a2ui_dynamic_schema: "a2ui_dynamic_schema",
        a2ui_advanced: "a2ui_advanced",
        a2ui_recovery: "a2ui_recovery",
        interrupt: "interrupt",
        subgraphs: "subgraphs",
      },
    ),
  "adk-js": async () => createADKJSDojoAgents(),

  "server-starter-all-features": async () =>
    mapAgents(
      (path) =>
        new ServerStarterAllFeaturesAgent({
          url: `${envVars.serverStarterAllFeaturesUrl}/${path}`,
        }),
      {
        agentic_chat: "agentic_chat",
        // TODO: Add agent for agentic_chat_reasoning
        backend_tool_rendering: "backend_tool_rendering",
        human_in_the_loop: "human_in_the_loop",
        agentic_generative_ui: "agentic_generative_ui",
        tool_based_generative_ui: "tool_based_generative_ui",
        shared_state: "shared_state",
        predictive_state_updates: "predictive_state_updates",
      },
    ),

  mastra: async () => {
    const mastraClient = new MastraClient({
      baseUrl: envVars.mastraUrl,
    });

    const { generative_ui, ...agents } = (await MastraAgent.getRemoteAgents({
      mastraClient:
        mastraClient as unknown as RemoteAgentsOptions["mastraClient"],
      resourceId: "mastra-agent-remote",
      // Surface Observational Memory background work as AG-UI activity events
      // for the `observational_memory` demo only (default OFF for all others).
      observationalMemory: ["observational_memory"],
    })) as Record<string, AbstractAgent>;
    return {
      ...agents,
      // An agent whose instructions include the run's context serves both
      // generative UI demos.
      generative_ui_markdown: generative_ui,
      generative_ui_tool: generative_ui,
    } as Record<
      | "agentic_chat"
      | "agentic_chat_reasoning"
      | "agentic_chat_multimodal"
      | "backend_tool_rendering"
      | "human_in_the_loop"
      | "interrupt"
      | "shared_state"
      | "tool_based_generative_ui"
      | "a2ui_dynamic_schema"
      | "a2ui_recovery"
      | "a2ui_fixed_schema"
      | "observational_memory"
      | "tool_approval"
      | "generative_ui_markdown"
      | "generative_ui_tool",
      AbstractAgent
    >;
  },

  "mastra-agent-local": async () => {
    const base = MastraAgent.getLocalAgents({
      mastra: mastra as unknown as LocalAgentsOptions["mastra"],
      resourceId: "mastra-agent-local",
      // Surface Observational Memory background work as AG-UI activity events
      // for the `observational_memory` demo only (default OFF for all others).
      observationalMemory: ["observational_memory"],
    });
    // Override the A2UI agents with wrappers carrying the a2ui auto-inject
    // config. The underlying agents wire NO tool — the bridge auto-injects
    // `generate_a2ui` per run (pillar 1). Config MUST go through the constructor
    // so the runtime's per-request `clone()` preserves it.
    const wrapA2UI = (agent: unknown): AbstractAgent =>
      new MastraAgent({
        agent: agent as unknown as MastraAgentOptions["agent"],
        resourceId: "mastra-agent-local",
        a2ui: a2uiInjectConfig,
      }) as unknown as AbstractAgent;
    // Fixed-schema owns its own direct tools — opt OUT of auto-injection so the
    // bridge never adds generate_a2ui alongside search_flights/search_hotels.
    const wrapA2UIFixed = (agent: unknown): AbstractAgent =>
      new MastraAgent({
        agent: agent as unknown as MastraAgentOptions["agent"],
        resourceId: "mastra-agent-local",
        a2ui: { injectA2UITool: false },
      }) as unknown as AbstractAgent;
    const { generative_ui, ...agents } = base as Record<string, AbstractAgent>;
    return {
      ...agents,
      a2ui_dynamic_schema: wrapA2UI(a2uiDynamicSchemaAgent),
      a2ui_recovery: wrapA2UI(a2uiRecoveryAgent),
      a2ui_fixed_schema: wrapA2UIFixed(a2uiFixedSchemaAgent),
      // An agent whose instructions include the run's context serves both
      // generative UI demos.
      generative_ui_markdown: generative_ui,
      generative_ui_tool: generative_ui,
    } as Record<
      | "agentic_chat"
      | "backend_tool_rendering"
      | "human_in_the_loop"
      | "interrupt"
      | "shared_state"
      | "tool_based_generative_ui"
      | "background_agents"
      | "a2ui_dynamic_schema"
      | "a2ui_recovery"
      | "a2ui_fixed_schema"
      | "observational_memory"
      | "tool_approval"
      | "generative_ui_markdown"
      | "generative_ui_tool",
      AbstractAgent
    >;
  },

  // Disabled until we can support Vercel AI SDK v5
  // "vercel-ai-sdk": async () => ({
  //   agentic_chat: new VercelAISDKAgent({ model: openai("gpt-4o") }),
  // }),

  langgraph: async () => ({
    ...mapAgents(
      (graphId) => {
        return new LangGraphAgent({
          deploymentUrl: envVars.langgraphPythonUrl,
          graphId,
        });
      },
      {
        agentic_chat: "agentic_chat",
        agentic_chat_reasoning: "agentic_chat_reasoning",
        agentic_chat_multimodal: "agentic_chat_multimodal",
        backend_tool_rendering: "backend_tool_rendering",
        agentic_generative_ui: "agentic_generative_ui",
        human_in_the_loop: "human_in_the_loop",
        predictive_state_updates: "predictive_state_updates",
        shared_state: "shared_state",
        tool_based_generative_ui: "tool_based_generative_ui",
        subgraphs: "subgraphs",
        // deepagents_subagents is deliberately absent: LangGraphAgent (the
        // TypeScript client) does not emit the SUBAGENT_* events the demo needs.
        // See the matching note in menu.ts; the demo lives on langgraph-fastapi.
      },
    ),
    a2ui_dynamic_schema: new LangGraphAgent({
      deploymentUrl: envVars.langgraphPythonUrl,
      graphId: "a2ui_dynamic_schema",
    }),
    a2ui_fixed_schema: new LangGraphAgent({
      deploymentUrl: envVars.langgraphPythonUrl,
      graphId: "a2ui_fixed_schema",
    }),
    // Advanced: same backend agent, frontend adds custom progress renderer + action handlers
    a2ui_advanced: new LangGraphAgent({
      deploymentUrl: envVars.langgraphPythonUrl,
      graphId: "a2ui_dynamic_schema",
    }),
  }),

  "langgraph-fastapi": async () => ({
    ...mapAgents(
      (path) =>
        new LangGraphHttpAgent({
          url: `${envVars.langgraphFastApiUrl}/agent/${path}`,
        }),
      {
        agentic_chat: "agentic_chat",
        // The adapter puts the client's context into the prompt, so the
        // plain chat agent serves the generative UI demos.
        generative_ui_markdown: "agentic_chat",
        generative_ui_tool: "agentic_chat",
        agentic_chat_multimodal: "agentic_chat_multimodal",
        agentic_chat_reasoning: "agentic_chat_reasoning",
        backend_tool_rendering: "backend_tool_rendering",
        agentic_generative_ui: "agentic_generative_ui",
        human_in_the_loop: "human_in_the_loop",
        predictive_state_updates: "predictive_state_updates",
        shared_state: "shared_state",
        tool_based_generative_ui: "tool_based_generative_ui",
        subgraphs: "subgraphs",
        deepagents_subagents: "deepagents_subagents",
      },
    ),
    a2ui_fixed_schema: new LangGraphHttpAgent({
      url: `${envVars.langgraphFastApiUrl}/agent/a2ui_fixed_schema`,
    }),
    a2ui_dynamic_schema: new LangGraphHttpAgent({
      url: `${envVars.langgraphFastApiUrl}/agent/a2ui_dynamic_schema`,
    }),
    // Advanced: same backend agent, frontend adds custom progress renderer + action handlers
    a2ui_advanced: new LangGraphHttpAgent({
      url: `${envVars.langgraphFastApiUrl}/agent/a2ui_dynamic_schema`,
    }),
  }),

  "langgraph-typescript": async () => ({
    ...mapAgents(
      (graphId) => {
        return new LangGraphAgent({
          deploymentUrl: envVars.langgraphTypescriptUrl,
          graphId,
        });
      },
      {
        agentic_chat: "agentic_chat",
        agentic_chat_multimodal: "agentic_chat_multimodal",
        agentic_chat_reasoning: "agentic_chat_reasoning",
        // TODO: Add agent for backend_tool_rendering
        agentic_generative_ui: "agentic_generative_ui",
        human_in_the_loop: "human_in_the_loop",
        predictive_state_updates: "predictive_state_updates",
        shared_state: "shared_state",
        tool_based_generative_ui: "tool_based_generative_ui",
        subgraphs: "subgraphs",
      },
    ),
    a2ui_dynamic_schema: new LangGraphAgent({
      deploymentUrl: envVars.langgraphTypescriptUrl,
      graphId: "a2ui_dynamic_schema",
    }),
    a2ui_fixed_schema: new LangGraphAgent({
      deploymentUrl: envVars.langgraphTypescriptUrl,
      graphId: "a2ui_fixed_schema",
    }),
    // Advanced: same backend agent, frontend adds custom progress renderer + action handlers
    a2ui_advanced: new LangGraphAgent({
      deploymentUrl: envVars.langgraphTypescriptUrl,
      graphId: "a2ui_dynamic_schema",
    }),
    // OSS-162: A2UI error-recovery showcase (sub-agent emits a structural error,
    // then recovers). Use the workspace middleware so browser tests cover it.
    a2ui_recovery: new LangGraphAgent({
      deploymentUrl: envVars.langgraphTypescriptUrl,
      graphId: "a2ui_recovery",
    }).use(
      new A2UIMiddleware({
        injectA2UITool: true,
        defaultCatalogId: "https://a2ui.org/demos/dojo/dynamic_catalog.json",
      }),
    ),
  }),

  langchain: async () => {
    const agent = new LangChainAgent({
      chainFn: async ({ messages, tools, threadId }) => {
        const { ChatOpenAI } = await import("@langchain/openai");
        const chatOpenAI = new ChatOpenAI({ model: "gpt-4o" });
        const model = chatOpenAI.bindTools(tools, {
          strict: true,
        });
        return model.stream(messages, {
          tools,
          metadata: { conversation_id: threadId },
        });
      },
    });
    // Writes the run's context (CopilotKit's generative UI guide) into the
    // system prompt.
    const generativeUIAgent = new LangChainAgent({
      chainFn: async ({ messages, tools, threadId, context }) => {
        const { ChatOpenAI } = await import("@langchain/openai");
        const entries = context.map(
          (item) => `${item.description}:\n${item.value}`,
        );
        const system = {
          role: "system",
          content: ["You are a helpful assistant.", ...entries].join("\n\n"),
        };
        const model = new ChatOpenAI({ model: "gpt-4o" }).bindTools(tools);
        return model.stream([system, ...messages], {
          tools,
          metadata: { conversation_id: threadId },
        });
      },
    });
    return {
      agentic_chat: agent,
      tool_based_generative_ui: agent,
      generative_ui_markdown: generativeUIAgent,
      generative_ui_tool: generativeUIAgent,
    };
  },

  agno: async () =>
    mapAgents(
      (path) => new AgnoAgent({ url: `${envVars.agnoUrl}/${path}/agui` }),
      {
        agentic_chat: "agentic_chat",
        // The adapter puts the client's context into the prompt, so the
        // plain chat agent serves the generative UI demos.
        generative_ui_markdown: "agentic_chat",
        generative_ui_tool: "agentic_chat",
        agentic_chat_reasoning: "agentic_chat_reasoning",
        agentic_chat_multimodal: "agentic_chat_multimodal",
        agentic_generative_ui: "agentic_generative_ui",
        backend_tool_rendering: "backend_tool_rendering",
        human_in_the_loop: "human_in_the_loop",
        predictive_state_updates: "predictive_state_updates",
        shared_state: "shared_state",
        tool_based_generative_ui: "tool_based_generative_ui",
      },
    ),

  "spring-ai": async () =>
    mapAgents(
      (path) =>
        new SpringAiAgent({ url: `${envVars.springAiUrl}/agent/${path}` }),
      {
        agentic_chat: "agentic_chat",
        shared_state: "shared_state",
        tool_based_generative_ui: "tool_based_generative_ui",
        human_in_the_loop: "human_in_the_loop",
      },
    ),

  "llama-index": async () =>
    mapAgents(
      (path) =>
        new LlamaIndexAgent({ url: `${envVars.llamaIndexUrl}/${path}/run` }),
      {
        agentic_chat: "agentic_chat",
        agentic_chat_multimodal: "agentic_chat_multimodal",
        human_in_the_loop: "human_in_the_loop",
        agentic_generative_ui: "agentic_generative_ui",
        shared_state: "shared_state",
        backend_tool_rendering: "backend_tool_rendering",
      },
    ),

  crewai: async () => createCrewAIIntegrationAgents(CREWAI_FLOW_AGENT_PATHS),

  "crewai-conversational-flows": async () =>
    createCrewAIIntegrationAgents(CREWAI_CONVERSATIONAL_AGENT_PATHS),

  "agent-spec-langgraph": async () =>
    mapAgents(
      (path) =>
        new HttpAgent({
          url: `${envVars.agentSpecUrl}/langgraph/${path}`,
        }),
      {
        agentic_chat: "agentic_chat",
        backend_tool_rendering: "backend_tool_rendering",
        human_in_the_loop: "human_in_the_loop",
        tool_based_generative_ui: "tool_based_generative_ui",
      },
    ),

  "agent-spec-wayflow": async () =>
    mapAgents(
      (path) =>
        new HttpAgent({
          url: `${envVars.agentSpecUrl}/wayflow/${path}`,
        }),
      {
        agentic_chat: "agentic_chat",
        backend_tool_rendering: "backend_tool_rendering",
        tool_based_generative_ui: "tool_based_generative_ui",
        human_in_the_loop: "human_in_the_loop",
      },
    ),

  "microsoft-agent-framework-python": async () =>
    mapAgents(
      (path) =>
        new HttpAgent({ url: `${envVars.agentFrameworkPythonUrl}/${path}` }),
      {
        agentic_chat: "agentic_chat",
        agentic_chat_multimodal: "agentic_chat_multimodal",
        backend_tool_rendering: "backend_tool_rendering",
        human_in_the_loop: "human_in_the_loop",
        agentic_generative_ui: "agentic_generative_ui",
        shared_state: "shared_state",
        tool_based_generative_ui: "tool_based_generative_ui",
        predictive_state_updates: "predictive_state_updates",
        // A2UI: generate_a2ui is auto-injected and handled server-side by the MAF
        // Python adapter (plan_a2ui_injection → subagent + recovery), driven by the
        // runtime forwarding injectA2UITool (see the copilotkit route). No client-side
        // tool injection or per-agent middleware, so these are plain HttpAgents.
        // Fixed-schema needs no generation tool — its search tools return the surface
        // envelope directly and simply never emit a generate_a2ui call.
        a2ui_fixed_schema: "a2ui_fixed_schema",
        a2ui_dynamic_schema: "a2ui_dynamic_schema",
        a2ui_advanced: "a2ui_advanced",
        a2ui_recovery: "a2ui_recovery",
      },
    ),

  "a2a-basic": async () => {
    const a2aClient = new A2AClient(envVars.a2aUrl);
    return {
      vnext_chat: new A2AAgent({
        description: "Direct A2A agent",
        a2aClient,
        debug: process.env.NODE_ENV !== "production",
      }),
    };
  },

  "microsoft-agent-framework-dotnet": async () =>
    mapAgents(
      (path) =>
        new HttpAgent({ url: `${envVars.agentFrameworkDotnetUrl}/${path}` }),
      {
        agentic_chat: "agentic_chat",
        // A chat agent that writes the client's context into its prompt.
        generative_ui_markdown: "generative_ui",
        generative_ui_tool: "generative_ui",
        backend_tool_rendering: "backend_tool_rendering",
        human_in_the_loop: "human_in_the_loop",
        agentic_generative_ui: "agentic_generative_ui",
        shared_state: "shared_state",
        tool_based_generative_ui: "tool_based_generative_ui",
        predictive_state_updates: "predictive_state_updates",
        subgraphs: "subgraphs",
      },
    ),

  "ag-ui-dotnet": async () =>
    mapAgents(
      (path) => new HttpAgent({ url: `${envVars.aguiDotnetUrl}/${path}` }),
      {
        agentic_chat: "agentic_chat",
        // A chat agent that writes the client's context into its prompt.
        generative_ui_markdown: "generative_ui",
        generative_ui_tool: "generative_ui",
        v1_agentic_chat: "agentic_chat",
        backend_tool_rendering: "backend_tool_rendering",
        human_in_the_loop: "human_in_the_loop",
        agentic_generative_ui: "agentic_generative_ui",
        shared_state: "shared_state",
        tool_based_generative_ui: "tool_based_generative_ui",
        predictive_state_updates: "predictive_state_updates",
        // A2UI: generate_a2ui is auto-injected and handled server-side by the .NET
        // AGUI.A2UI adapter (subagent + recovery). The dojo runtime attaches the A2UI
        // painting middleware (no client-side tool injection, since injectsA2UITool is
        // false for this integration), so these are plain HttpAgents. Fixed-schema needs no
        // generation tool at all — its search tools return the surface envelope directly.
        a2ui_fixed_schema: "a2ui_fixed_schema",
        a2ui_dynamic_schema: "a2ui_dynamic_schema",
        a2ui_advanced: "a2ui_advanced",
        a2ui_recovery: "a2ui_recovery",
      },
    ),

  a2a: async () => {
    // A2A agents: building management, finance, it agents
    const agentUrls = [
      envVars.a2aMiddlewareBuildingsManagementUrl,
      envVars.a2aMiddlewareFinanceUrl,
      envVars.a2aMiddlewareItUrl,
    ];
    // AGUI orchestration/routing agent
    const orchestrationAgent = new HttpAgent({
      url: envVars.a2aMiddlewareOrchestratorUrl,
    });
    return {
      a2a_chat: new A2ADojoAgent({
        description: "Middleware that connects to remote A2A agents",
        agentUrls,
        orchestrationAgent,
        instructions: `
          You are an HR agent. You are responsible for hiring employees and other typical HR tasks.

          It's very important to contact all the departments necessary to complete the task.
          For example, to hire an employee, you must contact all 3 departments: Finance, IT and Buildings Management. Help the Buildings Management department to find a table.

          You can make tool calls on behalf of other agents.
          DO NOT FORGET TO COMMUNICATE BACK TO THE RELEVANT AGENT IF MAKING A TOOL CALL ON BEHALF OF ANOTHER AGENT!!!

          When choosing a seat with the buildings management agent, You MUST use the \`pickTable\` tool to have the user pick a seat.
          The buildings management agent will then use the \`pickSeat\` tool to pick a seat.
          `,
      }),
    };
  },

  "aws-strands": async () => {
    const agents = {
      ...mapAgents(
        (path) =>
          new AWSStrandsAgent({ url: `${envVars.awsStrandsUrl}/${path}/` }),
        {
          agentic_chat: "agentic-chat",
          // The adapter puts the client's context into the prompt, so the
          // plain chat agent serves the generative UI demos.
          generative_ui_markdown: "agentic-chat",
          generative_ui_tool: "agentic-chat",
          agentic_chat_reasoning: "agentic-chat-reasoning",
          agentic_chat_citations: "agentic-chat-citations",
          agentic_chat_multimodal: "agentic-chat-multimodal",
          // v1 page reuses the agentic-chat endpoint (menu advertises the
          // feature; this mapping was missing).
          v1_agentic_chat: "agentic-chat",
          backend_tool_rendering: "backend-tool-rendering",
          agentic_generative_ui: "agentic-generative-ui",
          shared_state: "shared-state",
          predictive_state_updates: "predictive-state-updates",
          tool_based_generative_ui: "tool-based-generative-ui",
          interrupt: "interrupt",
          multi_agent: "multi-agent",
          // A2UI dynamic/recovery: plain Strands agents with no a2ui wiring;
          // they get per-agent `generate_a2ui` injection below. fixed_schema
          // wires its own backend tools, so it is NOT in the inject whitelist.
          a2ui_dynamic_schema: "a2ui-dynamic-schema",
          a2ui_fixed_schema: "a2ui-fixed-schema",
          // Advanced reuses the dynamic-schema backend; the demo is frontend-only.
          a2ui_advanced: "a2ui-dynamic-schema",
          a2ui_recovery: "a2ui-recovery",
        },
      ),
      human_in_the_loop: new AWSStrandsAgent({
        url: `${envVars.awsStrandsUrl}/human-in-the-loop/`,
        debug: true,
      }),
    };
    for (const id of STRANDS_A2UI_INJECT_AGENTS) {
      (agents as Record<string, AbstractAgent>)[id]?.use(
        new A2UIMiddleware(DOJO_A2UI_MIDDLEWARE_CONFIG),
      );
    }
    return agents;
  },

  // The Strands harness (`strands-harness`), served by `StrandsHarnessAgent`:
  // the Python demos of the lane above, each on a harness instead of a plain
  // agent, plus the harness's own approval gate. Same AG-UI client.
  "aws-strands-harness": async () => ({
    ...mapAgents(
      (path) =>
        new AWSStrandsAgent({
          url: `${envVars.awsStrandsHarnessUrl}/${path}/`,
        }),
      {
        agentic_chat: "agentic-chat",
        // The adapter puts the client's context into the prompt, so the
        // plain chat agent serves the generative UI demos.
        generative_ui_markdown: "agentic-chat",
        generative_ui_tool: "agentic-chat",
        backend_tool_rendering: "backend-tool-rendering",
        agentic_generative_ui: "agentic-generative-ui",
        shared_state: "shared-state",
        human_in_the_loop: "human-in-the-loop",
        interrupt: "interrupt",
        tool_approval: "tool-approval",
        predictive_state_updates: "predictive-state-updates",
        tool_based_generative_ui: "tool-based-generative-ui",
      },
    ),
  }),

  "aws-strands-typescript": async () => {
    // TS example server mounts every endpoint on hyphenated paths (matching the
    // Python reference server) so the same curl payloads drive both adapters.
    // v1_agentic_chat reuses the agentic-chat endpoint — the dojo page renders
    // the same agent via the v1 CopilotChat UI instead of the v2 shell.
    const agents = {
      ...mapAgents(
        (path) =>
          new AWSStrandsAgent({
            url: `${envVars.awsStrandsTypescriptUrl}/${path}/`,
          }),
        {
          agentic_chat: "agentic-chat",
          // The adapter puts the client's context into the prompt, so the
          // plain chat agent serves the generative UI demos.
          generative_ui_markdown: "agentic-chat",
          generative_ui_tool: "agentic-chat",
          agentic_chat_reasoning: "agentic-chat-reasoning",
          agentic_chat_citations: "agentic-chat-citations",
          agentic_chat_multimodal: "agentic-chat-multimodal",
          v1_agentic_chat: "agentic-chat",
          backend_tool_rendering: "backend-tool-rendering",
          agentic_generative_ui: "agentic-generative-ui",
          shared_state: "shared-state",
          predictive_state_updates: "predictive-state-updates",
          tool_based_generative_ui: "tool-based-generative-ui",
          interrupt: "interrupt",
          multi_agent: "multi-agent",
          // A2UI dynamic/recovery are auto-injected per-agent below;
          // fixed_schema wires its own backend tools (no injection).
          a2ui_dynamic_schema: "a2ui-dynamic-schema",
          a2ui_fixed_schema: "a2ui-fixed-schema",
          // Advanced reuses the dynamic-schema backend; the demo is frontend-only.
          a2ui_advanced: "a2ui-dynamic-schema",
          a2ui_recovery: "a2ui-recovery",
        },
      ),
      human_in_the_loop: new AWSStrandsAgent({
        url: `${envVars.awsStrandsTypescriptUrl}/human-in-the-loop`,
        debug: true,
      }),
    };
    for (const id of STRANDS_A2UI_INJECT_AGENTS) {
      (agents as Record<string, AbstractAgent>)[id]?.use(
        new A2UIMiddleware(DOJO_A2UI_MIDDLEWARE_CONFIG),
      );
    }
    return agents;
  },

  ag2: async () =>
    // The trailing slash is the mounted demo's own URL; without it the server
    // answers with a redirect, which the client does not follow.
    mapAgents((path) => new Ag2Agent({ url: `${envVars.ag2Url}/${path}/` }), {
      agentic_chat: "agentic_chat",
      // The adapter puts the client's context into the prompt, so the
      // plain chat agent serves the generative UI demos.
      generative_ui_markdown: "agentic_chat",
      generative_ui_tool: "agentic_chat",
      agentic_chat_multimodal: "agentic_chat_multimodal",
      backend_tool_rendering: "backend_tool_rendering",
      human_in_the_loop: "human_in_the_loop",
      agentic_generative_ui: "agentic_generative_ui",
      shared_state: "shared_state",
      tool_based_generative_ui: "tool_based_generative_ui",
    }),

  "openai-agents-python": async () =>
    mapAgents(
      (path) =>
        new HttpAgent({ url: `${envVars.openaiAgentsPythonUrl}/${path}/` }),
      {
        ag_ui_docs_copilot: "ag_ui_docs_copilot",
        agentic_chat: "agentic_chat",
        backend_tool_rendering: "backend_tool_rendering",
        human_in_the_loop: "human_in_the_loop",
        human_in_the_loop_approval: "human_in_the_loop_approval",
        tool_based_generative_ui: "tool_based_generative_ui",
        subagents: "subagents",
        custom_lifecycle_events: "custom_lifecycle_events",
        dynamic_system_prompt: "dynamic_system_prompt",
      },
    ),

  "copilot-sdk-python": async () =>
    mapAgents(
      (path) => new HttpAgent({ url: `${envVars.copilotSdkPythonUrl}/${path}` }),
      {
        agentic_chat: "agentic_chat",
        agentic_chat_reasoning: "agentic_chat_reasoning",
        agentic_chat_multimodal: "agentic_chat_multimodal",
        backend_tool_rendering: "backend_tool_rendering",
        human_in_the_loop: "human_in_the_loop",
        tool_based_generative_ui: "tool_based_generative_ui",
        shared_state: "shared_state",
        agentic_generative_ui: "agentic_generative_ui",
        predictive_state_updates: "predictive_state_updates",
        interrupt: "interrupt",
        deepagents_subagents: "deepagents_subagents",
        subgraphs: "subgraphs",
      },
    ),

  "copilot-sdk-typescript": async () =>
    mapAgents(
      (path) => new HttpAgent({ url: `${envVars.copilotSdkTypescriptUrl}/${path}` }),
      {
        agentic_chat: "agentic_chat",
        agentic_chat_reasoning: "agentic_chat_reasoning",
        agentic_chat_multimodal: "agentic_chat_multimodal",
        backend_tool_rendering: "backend_tool_rendering",
        human_in_the_loop: "human_in_the_loop",
        tool_based_generative_ui: "tool_based_generative_ui",
        shared_state: "shared_state",
        agentic_generative_ui: "agentic_generative_ui",
        predictive_state_updates: "predictive_state_updates",
        interrupt: "interrupt",
        deepagents_subagents: "deepagents_subagents",
        subgraphs: "subgraphs",
      },
    ),

  "claude-agent-sdk-python": async () =>
    mapAgents(
      (path) =>
        new HttpAgent({ url: `${envVars.claudeAgentSdkPythonUrl}/${path}` }),
      {
        agentic_chat: "agentic_chat",
        backend_tool_rendering: "backend_tool_rendering",
        shared_state: "shared_state",
        human_in_the_loop: "human_in_the_loop",
        tool_based_generative_ui: "tool_based_generative_ui",
        // The SDK adapter puts the client's context entries in the system
        // prompt, so the plain chat agent serves the generative UI demos.
        generative_ui_markdown: "agentic_chat",
        generative_ui_tool: "agentic_chat",
      },
    ),

  "claude-agent-sdk-typescript": async () =>
    mapAgents(
      (path) =>
        new HttpAgent({
          url: `${envVars.claudeAgentSdkTypescriptUrl}/${path}`,
        }),
      {
        agentic_chat: "agentic_chat",
        backend_tool_rendering: "backend_tool_rendering",
        shared_state: "shared_state",
        human_in_the_loop: "human_in_the_loop",
        tool_based_generative_ui: "tool_based_generative_ui",
        // The SDK adapter puts the client's context entries in the system
        // prompt, so the plain chat agent serves the generative UI demos.
        generative_ui_markdown: "agentic_chat",
        generative_ui_tool: "agentic_chat",
      },
    ),

  "claude-managed-agents-dotnet": async () =>
    mapAgents(
      (path) =>
        new HttpAgent({
          url: `${envVars.claudeManagedAgentsDotnetUrl}/${path}`,
        }),
      {
        agentic_chat: "agentic_chat",
        backend_tool_rendering: "backend_tool_rendering",
        human_in_the_loop: "human_in_the_loop",
        tool_based_generative_ui: "tool_based_generative_ui",
      },
    ),

  "claude-managed-agents-python": async () =>
    mapAgents(
      (path) =>
        new HttpAgent({
          url: `${envVars.claudeManagedAgentsPythonUrl}/${path}`,
        }),
      {
        agentic_chat: "agentic_chat",
        backend_tool_rendering: "backend_tool_rendering",
        human_in_the_loop: "human_in_the_loop",
        tool_based_generative_ui: "tool_based_generative_ui",
      },
    ),

  "claude-managed-agents-typescript": async () =>
    mapAgents(
      (path) =>
        new HttpAgent({
          url: `${envVars.claudeManagedAgentsTypescriptUrl}/${path}`,
        }),
      {
        agentic_chat: "agentic_chat",
        backend_tool_rendering: "backend_tool_rendering",
        human_in_the_loop: "human_in_the_loop",
        tool_based_generative_ui: "tool_based_generative_ui",
      },
    ),

  langroid: async () =>
    mapAgents(
      (path) =>
        new LangroidHttpAgent({ url: `${envVars.langroidUrl}/${path}/` }),
      {
        agentic_chat: "agentic_chat",
        backend_tool_rendering: "backend_tool_rendering",
        agentic_generative_ui: "agentic_generative_ui",
        shared_state: "shared_state",
      },
    ),

  // A Worker running on workerd (`wrangler dev` locally): one Agents SDK agent
  // (Durable Object) per demo, each thread its own instance. A plain HttpAgent
  // posts every thread to /agents/<demo>; the Worker routes it to
  // /agents/<demo>/<threadId>.
  "cloudflare-agents": async () =>
    mapAgents(
      (path) =>
        new HttpAgent({ url: `${envVars.cloudflareAgentsUrl}/agents/${path}` }),
      {
        agentic_chat: "agentic-chat",
        agentic_chat_multimodal: "agentic-chat-multimodal",
        agentic_chat_reasoning: "agentic-chat-reasoning",
        agentic_generative_ui: "agentic-generative-ui",
        backend_tool_rendering: "backend-tool-rendering",
        human_in_the_loop: "human-in-the-loop",
        human_in_the_loop_approval: "human-in-the-loop-approval",
        predictive_state_updates: "predictive-state-updates",
        shared_state: "shared-state",
        tool_based_generative_ui: "tool-based-generative-ui",
        // The chat agent puts the client's context into its instructions, so
        // it serves the generative UI demos too.
        generative_ui_markdown: "agentic-chat",
        generative_ui_tool: "agentic-chat",
      },
    ),

  pi: async () => ({
    agentic_chat: new HttpAgent({ url: `${envVars.piUrl}/agentic_chat` }),
  }),

  watsonx: async () => {
    const agent = new WatsonxAgent({
      region: envVars.watsonxRegion,
      instanceId: envVars.watsonxInstanceId,
      agentId: envVars.watsonxAgentId,
      apiKey: envVars.watsonxApiKey || undefined,
      // Keyless e2e runs point the agent at aimock with a placeholder token
      // (see scripts/run-dojo-everything.js); unset, the real IBM Cloud
      // endpoint derived from region and instance is used.
      bearerToken: envVars.watsonxBearerToken || undefined,
      baseUrl: envVars.watsonxBaseUrl || undefined,
    });
    return {
      agentic_chat: agent,
    };
  },

  // Omnara runs the agents; each demo is an inline definition on a cheap
  // model with no machines, so a project and an org API key are all it needs.
  omnara: async () => {
    const agent = (instruction: string, backendTools: BackendTool[] = []) =>
      new OmnaraAgent({
        apiKey: envVars.omnaraApiKey,
        orgId: envVars.omnaraOrgId,
        projectId: envVars.omnaraProjectId,
        definition: {
          source: {
            version: "v1",
            instruction,
            model: {
              provider_config: envVars.omnaraModelProvider,
              name: envVars.omnaraModel,
            },
          },
        },
        user: "anonymous",
        backendTools,
      });
    const chat =
      "You are a helpful assistant. Keep replies concise. When the user asks to change the background, call change_background.";
    const getWeather: BackendTool = {
      name: "get_weather",
      description: "Get the current weather for a location.",
      parameters: {
        type: "object",
        properties: { location: { type: "string", description: "City name" } },
        required: ["location"],
      },
      handler: (input) => {
        // Made-up weather, different each call.
        const random = (low: number, high: number) =>
          low + Math.floor(Math.random() * (high - low + 1));
        const conditions = ["sunny", "cloudy", "rainy", "clear", "snowy"];
        const temperature = random(5, 30);
        return {
          city: (input as { location?: string }).location ?? "somewhere",
          temperature,
          conditions: conditions[random(0, conditions.length - 1)],
          humidity: random(30, 80),
          wind_speed: random(5, 20),
          feels_like: temperature + random(-3, 2),
        };
      },
    };
    return {
      agentic_chat: agent(chat),
      agentic_chat_multimodal: agent(
        `${chat} Describe attached images and documents when asked.`,
      ),
      backend_tool_rendering: agent(
        "You are a helpful assistant. When the user asks about the weather, call get_weather and then summarize the result in a sentence. Temperatures are in Celsius and wind speed is in mph.",
        [getWeather],
      ),
      human_in_the_loop: agent(
        'You are a task planning assistant. For every request, immediately call generate_task_steps with about 10 steps, or the number the user asks for, each with a brief imperative `description` and `status` "enabled". The page shows the steps and lets the user confirm or reject them; the tool result is their decision. Then reply with one short sentence and nothing else, never a list of steps: if `accepted` is true, confirm that you will go ahead with the chosen steps; if it is false, ask what they would like changed.',
      ),
      tool_based_generative_ui: agent(
        "You are a haiku assistant. When asked, call generate_haiku with the haiku's lines in Japanese and English. The page shows the haiku, so never repeat it as text; keep any other text to one short sentence.",
      ),
    };
  },
} satisfies AgentsMap;
