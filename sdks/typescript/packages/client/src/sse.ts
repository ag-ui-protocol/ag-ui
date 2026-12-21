/**
 * SSE-only entry for `@ag-ui/client/sse`.
 *
 * Same public surface as `@ag-ui/client` except:
 * - `HttpAgent` defaults to `sseStreamParser` (no protobuf auto-detect)
 * - `parseProtoStream` / `transformHttpEventStream` are not exported, so this
 *   module graph never imports `@ag-ui/proto` or `@ag-ui/encoder`
 */
export * from "./apply";
export * from "./verify";
export { parseSSEStream } from "./transform/sse";
export { sseStreamParser } from "./transform/sse-http";
export type { HttpStreamParser } from "./transform/http-stream";
export * from "./run";
export * from "./legacy";
export { AbstractAgent } from "./agent/agent";
export type { RunAgentResult } from "./agent/agent";
export { HttpAgent } from "./agent/http-agent";
export type {
  AgentConfig,
  HttpAgentConfig,
  HttpAgentFetchFn,
  RunAgentParameters,
  AgentDebugConfig,
  ResolvedAgentDebugConfig,
} from "./agent/types";
export { resolveAgentDebugConfig } from "./agent/types";
export type {
  AgentSubscriber,
  AgentStateMutation,
  AgentSubscriberParams,
} from "./agent/subscriber";
export { DebugLogger, createDebugLogger, resolveDebugLogger } from "./debug-logger";
export type { DebugLoggerInput } from "./debug-logger";
export * from "./utils";
export * from "./compact";
export * from "@ag-ui/core";
export * from "./chunks";
export * from "./middleware";
export * from "./interrupts";

export { Middleware, FilterToolCallsMiddleware } from "./middleware";
export type { MiddlewareFunction } from "./middleware";
export * from "./enforce";
export * from "./activity-history";
