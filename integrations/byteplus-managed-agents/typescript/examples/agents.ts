import { z } from "zod";
import {
  BytePlusManagedAgent,
  type BackendTool,
  type BytePlusManagedAgentConfig,
  type Json,
} from "../src";

export const FEATURES = [
  "agentic_chat",
  "tool_based_generative_ui",
  "backend_tool_rendering",
  "human_in_the_loop",
  "shared_state",
] as const;
export type Feature = (typeof FEATURES)[number];

export const FRONTEND_TOOLS: Record<Feature, readonly string[]> = {
  agentic_chat: ["change_background"],
  tool_based_generative_ui: ["generate_haiku"],
  backend_tool_rendering: [],
  human_in_the_loop: [],
  shared_state: [],
};

// Explicit disabling is required: an absent/empty native toolset can inherit tools.
export const DISABLED_NATIVE_TOOLS = [
  {
    type: "agent_toolset_20260916",
    default_config: {
      enabled: false,
      permission_policy: { type: "always_ask" },
    },
  },
];
export const APPROVAL_NATIVE_TOOLS = [
  {
    ...DISABLED_NATIVE_TOOLS[0],
    configs: [
      {
        name: "bash",
        enabled: true,
        permission_policy: { type: "always_ask" },
      },
    ],
  },
];

const locationSchema = z
  .object({ location: z.string().trim().min(1).max(128) })
  .strict();
export const getWeather: BackendTool = {
  name: "get_weather",
  description:
    "Return deterministic example weather, not a live weather forecast.",
  parameters: {
    type: "object",
    properties: { location: { type: "string", minLength: 1, maxLength: 128 } },
    required: ["location"],
    additionalProperties: false,
  },
  validate: (value) => locationSchema.parse(value),
  idempotent: true,
  execute: async (value, { signal }) => {
    signal.throwIfAborted();
    const { location } = locationSchema.parse(value);
    return {
      location,
      temperature: 21,
      conditions: "sunny",
      humidity: 48,
      windSpeed: 12,
    };
  },
};

const boundedText = z.string().max(2048);
const recipeSchema = z
  .object({
    recipe: z
      .object({
        title: boundedText,
        skill_level: z.enum(["Beginner", "Intermediate", "Advanced"]),
        cooking_time: z.enum([
          "5 min",
          "15 min",
          "30 min",
          "45 min",
          "60+ min",
        ]),
        special_preferences: z.array(boundedText).max(16),
        ingredients: z
          .array(
            z
              .object({
                icon: z.string().max(32),
                name: boundedText,
                amount: boundedText,
              })
              .strict(),
          )
          .max(64),
        instructions: z.array(boundedText).max(64),
      })
      .strict(),
  })
  .strict();

export function validateRecipe(value: unknown): Json {
  if (Buffer.byteLength(JSON.stringify(value) ?? "") > 64 * 1024)
    throw new Error("Recipe exceeds example state limit");
  return recipeSchema.parse(value);
}

export const INITIAL_RECIPE: Json = {
  recipe: {
    title: "Make Your Recipe",
    skill_level: "Intermediate",
    cooking_time: "45 min",
    special_preferences: [],
    ingredients: [],
    instructions: [],
  },
};

export type ExampleConfig = Omit<
  BytePlusManagedAgentConfig,
  "principalScope" | "backendTools" | "nativeTools" | "sharedState"
> & {
  enableSharedState?: boolean;
};

/** The supplied plan's server boundary: principal comes only from authentication. */
export function createExampleAgent(
  config: ExampleConfig,
  feature: Feature,
  principalScope: string,
): BytePlusManagedAgent {
  if (feature === "shared_state" && !config.enableSharedState)
    throw new Error("Shared state is disabled");
  const { enableSharedState: _enabled, ...adapterConfig } = config;
  return new BytePlusManagedAgent({
    ...adapterConfig,
    principalScope,
    // Distinct stores per feature are supplied by the server because the current
    // adapter binding key contains agent ID, principal and thread, not feature.
    nativeTools:
      feature === "human_in_the_loop"
        ? APPROVAL_NATIVE_TOOLS
        : DISABLED_NATIVE_TOOLS,
    backendTools:
      feature === "backend_tool_rendering" ? [getWeather] : undefined,
    sharedState:
      feature === "shared_state" ? { validate: validateRecipe, initial: INITIAL_RECIPE } : undefined,
    discloseReasoning: false,
  });
}
