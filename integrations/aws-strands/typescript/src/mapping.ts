/**
 * Sandbox-safe mapping entry point for `@ag-ui/aws-strands`.
 *
 * Import from `@ag-ui/aws-strands/mapping` inside environments that cannot load
 * Node.js built-ins or perform I/O — such as Temporal's deterministic workflow
 * bundler (`@temporalio/strands-agents`), Cloudflare Workers, or browser
 * runtimes.
 *
 * Every export reachable from this subpath is pure JavaScript with:
 * - Zero Node.js built-in imports (`node:*`, `crypto`, `http`, `dns`,
 *   `async_hooks`, etc.) — neither static nor dynamic.
 * - Zero runtime `@strands-agents/sdk` imports (type-only compatibility).
 * - Zero network, filesystem, or environment I/O.
 */

export {
  StrandsEventMapper,
  mapStrandsStream,
  buildSnapshotMessages,
  buildStateSnapshotPayload,
  isPlainStateObject,
  buildRunStartedEvent,
  buildRunErrorEvent,
  buildRunUsageField,
  buildAgentStoppedEvent,
  formatStepName,
  unwrapStrandsEvent,
  getStrandsEventKind,
  isAssembledContentBlock,
  sanitizeRawEvent,
  collapseEventToChunk,
  collapseToChunkEvents,
  extractToolResultData,
  serializeToolResultData,
  drainPendingToolCalls,
  strandsInterruptToAgui,
  isToolApprovalInterrupt,
  FrontendToolIdentityError,
  ABNORMAL_STOP_REASONS,
  RAW_SKIPPED_EVENT_KINDS,
  RAW_STRIPPED_EVENT_KEYS,
  TOOL_APPROVAL_NAME_PREFIX,
  INTERRUPT_CANCELLED,
} from "./event-mapping";

export type {
  StrandsEventMapperOptions,
  MappingToolBehavior,
  StrandsMapperFinishOptions,
  StrandsMapperErrorOptions,
  BuildSnapshotMessagesOptions,
  StrandsInterruptLike,
  StrandsAgentResultLike,
} from "./event-mapping";

export {
  flattenContentToText,
  coerceText,
  buildToolResultContent,
  encodeBase64,
  A2UI_STREAM_KEY,
  isProxyTool,
} from "./pure-utils";

export {
  CITATIONS_METADATA_KEY,
  CitationAccumulator,
  citationMetadata,
  copyCitationMetadata,
  discardOrphanCitations,
  jsonRoundTrip,
} from "./citations";
export type { AguiCitation, AguiCitationLocation } from "./citations";

export {
  tokenUsageFromStrandsUsage,
  strandsModelIdentity,
} from "./token-usage";
export type { StrandsModelIdentity } from "./token-usage";

export {
  buildContextExtras,
  predictStateMappingToPayload,
  normalizePredictState,
} from "./config";
export type { PredictStateMapping, ToolCallContextExtras } from "./config";

export type { Logger } from "./logger";
export type { SeenToolCall } from "./types";
