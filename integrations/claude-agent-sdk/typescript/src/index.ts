/**
 * AG-UI integration for Anthropic Claude Agent SDK.
 *
 * The adapter manages the SDK query lifecycle internally — just call
 * `adapter.run(input)` and subscribe to the resulting AG-UI events.
 *
 * @example
 * ```typescript
 * import { ClaudeAgentAdapter } from "@ag-ui/claude-agent-sdk";
 *
 * const adapter = new ClaudeAgentAdapter({ model: "claude-haiku-4-5" });
 * const events$ = adapter.run(input);
 * ```
 */

export { ClaudeAgentAdapter } from "./adapter";
export type { ClaudeAgentAdapterConfig, ProcessedEvent } from "./types";
export {
  ALLOWED_FORWARDED_PROPS,
  HOST_METADATA_FORWARDED_PROP_PREFIX,
  STATE_MANAGEMENT_TOOL_NAME,
  AG_UI_MCP_SERVER_NAME,
} from "./config";
export { extractToolNames } from "./utils";
export {
  HEARTBEAT_EVENT_NAME,
  HEARTBEAT_ENV_VAR,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  MIN_HEARTBEAT_INTERVAL_MS,
  MAX_HEARTBEAT_INTERVAL_MS,
} from "./heartbeat";

export { ABANDONED_CHILD_TOOL_RESULT } from "./recovery";
export type {
  SessionBinding,
  SessionBindingStore,
  SessionRecoveryConfig,
} from "./recovery";

export type { NativeChildRecoveryConfig } from "./native-recovery";
export type { NativeCall, NativeResult } from "./native-history";
