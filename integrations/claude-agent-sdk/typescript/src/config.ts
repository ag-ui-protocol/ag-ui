/**
 * Configuration constants for Claude Agent SDK adapter.
 *
 * Defines whitelists, defaults, and configuration options.
 */

/**
 * Whitelist of forwardedProps keys that can be applied as per-run option overrides.
 * These are runtime execution controls, not agent identity/security settings.
 *
 * Uses camelCase to match the TS Claude Agent SDK Options type.
 */
export const ALLOWED_FORWARDED_PROPS = new Set<string>([
  // Session control
  "resume", // Session ID to resume
  "forkSession", // Fork vs continue session
  "resumeSessionAt", // Time travel to specific message

  // Model control
  "model", // Per-run model override
  "fallbackModel", // Fallback if primary fails
  "temperature", // Sampling temperature
  "maxTokens", // Response length limit
  "maxThinkingTokens", // Reasoning depth limit
  "maxTurns", // Conversation turn limit
  "maxBudgetUsd", // Cost limit per run

  // Output control
  "outputFormat", // Structured output schema
  "includePartialMessages", // Streaming granularity

  // Optional features
  "enableFileCheckpointing", // File change tracking
  "strictMcpConfig", // MCP validation strictness
  "betas", // Beta feature flags
]);

/**
 * forwardedProps keys with this prefix are host metadata (OpenBot sends
 * openbotRun, openbotBotId, openbotThreadId, ... on every run). They are never
 * applied to Claude options and are dropped without a warning.
 */
export const HOST_METADATA_FORWARDED_PROP_PREFIX = "openbot";

/** The largest `queryTimeoutMs`: the largest delay `setTimeout` honours. */
const MAX_QUERY_TIMEOUT_MS = 2_147_483_647;

/**
 * Validate `queryTimeoutMs`: `undefined`, `null` or `0` mean no timeout;
 * anything else must be a finite number of ms from 0 to 2147483647 (a larger
 * delay would make `setTimeout` fire after 1 ms). Throws on a bad value.
 */
export function validateQueryTimeoutMs(ms: unknown): void {
  if (ms === undefined || ms === null) return;
  if (
    typeof ms !== "number" ||
    !Number.isFinite(ms) ||
    ms < 0 ||
    ms > MAX_QUERY_TIMEOUT_MS
  )
    throw new Error(
      `queryTimeoutMs must be undefined, null, 0 (no timeout) or a number of milliseconds up to ${MAX_QUERY_TIMEOUT_MS}; got ${String(ms)}`,
    );
}

/** Special tool name for state management */
export const STATE_MANAGEMENT_TOOL_NAME = "ag_ui_update_state";

/** Full prefixed name as it appears from Claude SDK */
export const STATE_MANAGEMENT_TOOL_FULL_NAME = "mcp__ag_ui__ag_ui_update_state";

/** MCP server name for dynamic AG-UI tools */
export const AG_UI_MCP_SERVER_NAME = "ag_ui";
