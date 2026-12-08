import type { Tool } from "@ag-ui/core";
import type { BytePlusManagedAgentConfig, SessionRecord } from "./types";
import { AdapterError, json } from "./validation";

export const READ_STATE_TOOL = "ag_ui_read_state";
export const WRITE_STATE_TOOL = "ag_ui_commit_state";

export function nativeTools(config: BytePlusManagedAgentConfig, frontend: Tool[]): Record<string, unknown>[] | undefined {
  const definitions = [
    ...(config.backendTools ?? []).map((tool) => ({
      name: tool.name, description: tool.description, input_schema: tool.parameters, type: "custom",
    })),
    ...frontend.map((tool) => ({
      name: tool.name, description: tool.description, input_schema: tool.parameters, type: "custom",
    })),
    ...(config.sharedState ? [
      {
        name: READ_STATE_TOOL, type: "custom", description: "Read the current authoritative application state.",
        input_schema: { type: "object", properties: {}, additionalProperties: false },
      },
      {
        name: WRITE_STATE_TOOL, type: "custom",
        description: "Commit the complete application state. Pass the revision returned by ag_ui_read_state. Never infer state from sandbox files.",
        input_schema: {
          type: "object", properties: { state: {}, revision: { type: "integer", minimum: 0 } },
          required: ["state", "revision"], additionalProperties: false,
        },
      },
    ] : []),
  ];
  if (definitions.length > 8) throw new AdapterError("CUSTOM_TOOL_LIMIT");
  const names = new Set<string>();
  for (const tool of definitions) {
    if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(tool.name) || names.has(tool.name)) {
      throw new AdapterError("INVALID_OR_DUPLICATE_TOOL_NAME");
    }
    if (typeof tool.description !== "string" || !tool.description.trim() || tool.description.length > 10_000) {
      throw new AdapterError("INVALID_TOOL_DESCRIPTION");
    }
    names.add(tool.name);
    json(tool.input_schema);
  }
  if (!definitions.length && config.nativeTools === undefined) return undefined;
  if (definitions.length && config.nativeTools === undefined) {
    throw new AdapterError("NATIVE_TOOL_POLICY_REQUIRED");
  }
  return [...(config.nativeTools ?? []), ...definitions];
}

export function stateResult(config: BytePlusManagedAgentConfig, record: SessionRecord, name: string, input: unknown) {
  if (!config.sharedState) throw new AdapterError("SHARED_STATE_DISABLED");
  if (name === READ_STATE_TOOL) return { state: record.state, revision: record.revision };
  const value = json(input);
  if (value === null || typeof value !== "object" || Array.isArray(value) ||
      value.revision !== record.revision || !("state" in value)) {
    throw new AdapterError("STATE_REVISION_CONFLICT");
  }
  record.state = json(config.sharedState.validate(value.state));
  record.revision += 1;
  return { state: record.state, revision: record.revision };
}
