/**
 * Pure, sandbox-safe Strands <-> AG-UI event, message, and snapshot mapping.
 *
 * This module contains zero Node.js built-in imports, zero runtime
 * `@strands-agents/sdk` imports, and performs no I/O. It powers both the
 * standalone `@ag-ui/aws-strands/mapping` subpath (for deterministic Temporal
 * workflows and other V8 sandboxes) and the full `StrandsAgent` adapter.
 */

import {
  EventType,
  PROTOCOL_VERSION,
  aggregateTokenUsage,
  type AssistantMessage as AguiAssistantMessage,
  type BaseEvent,
  type Interrupt as AguiInterrupt,
  type Message as AguiMessage,
  type TokenUsage,
  type ToolCall as AguiToolCall,
  type ToolMessage as AguiToolMessage,
  type UserMessage as AguiUserMessage,
} from "@ag-ui/core";

import {
  CitationAccumulator,
  citationMetadata,
  copyCitationMetadata,
  discardOrphanCitations,
  jsonRoundTrip,
} from "./citations";
import {
  normalizePredictState,
  predictStateMappingToPayload,
  type PredictStateMapping,
} from "./config";
import { SILENT_LOGGER, type Logger } from "./logger";
import {
  A2UI_STREAM_KEY,
  coerceText,
  encodeBase64,
  isProxyTool,
} from "./pure-utils";
import {
  strandsModelIdentity,
  tokenUsageFromStrandsUsage,
  type StrandsModelIdentity,
} from "./token-usage";
import type { SeenToolCall } from "./types";

const LOG_PREFIX = "[@ag-ui/aws-strands]";

/**
 * Abnormal terminal stop reasons, keyed by what the SDK reports and valued with
 * the provider spelling the Python adapter puts on the wire.
 *
 * A `Map` and not an object literal, because the key arrives from the provider
 * and an inherited prototype property must never match.
 */
export const ABNORMAL_STOP_REASONS: ReadonlyMap<string, string> = new Map<
  string,
  string
>([
  ["maxTokens", "max_tokens"],
  ["max_tokens", "max_tokens"],
  ["guardrailIntervened", "guardrail_intervened"],
  ["guardrail_intervened", "guardrail_intervened"],
  ["contentFiltered", "content_filtered"],
  ["content_filtered", "content_filtered"],
]);

/**
 * Strands event kinds intentionally suppressed from the terminal RAW fallback:
 *
 * 1. Lifecycle / plumbing brackets that carry no model output.
 * 2. Payloads already represented by mapped AG-UI events.
 *
 * Deliberately NOT skipped: `modelMetadataEvent` (usage & latency metrics) and
 * `modelRedactionEvent` (guardrail redaction notices).
 */
export const RAW_SKIPPED_EVENT_KINDS: ReadonlySet<string> = new Set<string>([
  // 1. Lifecycle / plumbing brackets.
  "initializedEvent",
  "beforeInvocationEvent",
  "afterInvocationEvent",
  "beforeModelCallEvent",
  "afterModelCallEvent",
  "beforeToolsEvent",
  "afterToolsEvent",
  "beforeToolCallEvent",
  "modelMessageStartEvent",
  "modelMessageStopEvent",
  // 2. Payloads already represented by a mapped AG-UI event.
  "agentResultEvent",
  "modelMessageEvent",
  "toolResultEvent",
  "messageAddedEvent",
]);

/**
 * Context keys Strands attaches to events that must never reach a client on a
 * RAW payload (`agent`, `invocationState`, `requestState`).
 */
export const RAW_STRIPPED_EVENT_KEYS: ReadonlySet<string> = new Set<string>([
  "agent",
  "invocationState",
  "requestState",
]);

/**
 * Reserved prefix for Strands interrupts raised by tool-call approval hooks.
 *
 * Any interrupt whose `name` begins with this prefix is mapped as a structured
 * `tool_call` approval interrupt; all other interrupts remain generic.
 */
export const TOOL_APPROVAL_NAME_PREFIX = "ag_ui:tool_call:";

/**
 * The shape a paused `context.interrupt()` is answered with when the client
 * cancels (`ResumeEntry.status === "cancelled"`) rather than resolving, so a
 * generic tool can treat the pause as a denial.
 */
export const INTERRUPT_CANCELLED = Object.freeze({ cancelled: true } as const);

/** Structural subset of a Strands `Interrupt` needed for AG-UI mapping. */
export interface StrandsInterruptLike {
  id: string;
  name?: string;
  reason?: unknown;
}

/** Structural subset of a Strands `AgentResult` needed for terminal mapping. */
export interface StrandsAgentResultLike {
  stopReason?: string;
  interrupts?: readonly StrandsInterruptLike[];
}

/** A frontend call cannot be correlated through Strands' native ID. */
export class FrontendToolIdentityError extends Error {
  constructor(message: string) {
    super(message);
    // Without this, name-based inspection reports the base "Error".
    this.name = "FrontendToolIdentityError";
  }
}

/** @internal */
export function _missingFrontendToolIdentityError(
  toolName: string,
): FrontendToolIdentityError {
  return new FrontendToolIdentityError(
    `Frontend tool '${toolName}' requires a non-empty, unique native ` +
      "toolUseId from Strands. Upgrade the Strands model provider or use " +
      "one that supplies stable tool-use IDs.",
  );
}

/** @internal */
export function _duplicateFrontendToolIdentityError(
  nativeToolUseId: string,
): FrontendToolIdentityError {
  return new FrontendToolIdentityError(
    "Frontend tools require a non-empty, unique native toolUseId for each " +
      `call, but Strands reused '${nativeToolUseId}'. Upgrade the Strands ` +
      "model provider or avoid parallel frontend calls with that provider.",
  );
}

/** @internal */
export function _reusedFrontendToolIdentityError(
  nativeToolUseId: string,
): FrontendToolIdentityError {
  return new FrontendToolIdentityError(
    "Frontend tools require a transcript-unique native toolUseId, but " +
      `Strands reused '${nativeToolUseId}' from prior thread history. ` +
      "Upgrade the Strands model provider or use one that supplies stable " +
      "tool-use IDs.",
  );
}

/**
 * `Error.name` when the thrown value carries a string one, else `undefined`.
 *
 * @internal
 */
export function _errorName(e: unknown): string | undefined {
  try {
    const name = (e as { name?: unknown } | null | undefined)?.name;
    return typeof name === "string" ? name : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Extract a human-readable message from an unknown error.
 *
 * @internal
 */
export function _errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * `_errorMessage` that cannot itself throw.
 *
 * @internal
 */
export function _safeErrorMessage(e: unknown): string {
  try {
    return _errorMessage(e);
  } catch {
    return _errorName(e) ?? "Unknown error";
  }
}

/**
 * A failure this adapter reports but did not cause (for example an integrator's
 * unserializable tool result or an error escaping the underlying stream).
 *
 * @internal
 */
export class _ForeignFault extends Error {
  constructor(cause: unknown, prefix?: string) {
    const text = _safeErrorMessage(cause);
    super(prefix ? `${prefix}: ${text}` : text);
    this.name = "ForeignFault";
    this.cause = cause;
  }
}

/**
 * Classify a terminal error into its AG-UI `RUN_ERROR.code`.
 *
 * @internal
 */
export function _terminalErrorCode(e: unknown): string {
  if (e instanceof FrontendToolIdentityError) {
    return "FRONTEND_TOOL_IDENTITY_ERROR";
  }
  return e instanceof TypeError || e instanceof ReferenceError
    ? "ADAPTER_BUG"
    : "STRANDS_ERROR";
}

/**
 * The `stepName` for a multi-agent node's `STEP_STARTED` / `STEP_FINISHED` pair.
 *
 * Both events must spell it identically so frontends can pair them.
 */
export function formatStepName(ev: {
  nodeId?: string;
  nodeType?: string;
}): string {
  return `${ev.nodeType ?? "agent"}:${ev.nodeId ?? "unknown"}`;
}

/** Build the `AgentStopped` custom hint event for an abnormal stop reason. */
export function buildAgentStoppedEvent(stopReason: string): BaseEvent {
  return {
    type: EventType.CUSTOM,
    name: "AgentStopped",
    value: { stop_reason: stopReason },
  } as BaseEvent;
}

/** Build a `RUN_STARTED` event carrying the current AG-UI protocol version. */
export function buildRunStartedEvent(input: {
  threadId: string;
  runId: string;
}): BaseEvent {
  return {
    type: EventType.RUN_STARTED,
    threadId: input.threadId,
    runId: input.runId,
    protocolVersion: PROTOCOL_VERSION,
  };
}

/**
 * Aggregate per-call token usage entries into the terminal event `usage` field,
 * or an empty object when nothing was measured.
 */
export function buildRunUsageField(entries: readonly TokenUsage[]): {
  usage?: TokenUsage[];
} {
  const aggregated = aggregateTokenUsage([...entries]);
  return aggregated.length > 0 ? { usage: aggregated } : {};
}

/** Build a `RUN_ERROR` event, optionally carrying accumulated token usage. */
export function buildRunErrorEvent(
  message: string,
  code: string,
  usage: readonly TokenUsage[] = [],
): BaseEvent {
  return {
    type: EventType.RUN_ERROR,
    message,
    code,
    ...buildRunUsageField(usage),
  };
}

/**
 * Reduce a Strands event to a JSON-safe RAW payload, or `undefined` to drop it.
 *
 * Strips internal context keys (`agent`, `invocationState`, `requestState`) and
 * round-trips through JSON so live references can never reach a client.
 */
export function sanitizeRawEvent(event: unknown): unknown | undefined {
  if (!event || typeof event !== "object") return undefined;

  const payload: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(event as Record<string, unknown>)) {
    if (RAW_STRIPPED_EVENT_KEYS.has(key)) continue;
    payload[key] = value;
  }
  if (Object.keys(payload).length === 0) return undefined;

  try {
    const serialized = JSON.stringify(payload);
    if (serialized === undefined) return undefined;
    const decoded = JSON.parse(serialized) as Record<string, unknown>;
    // A nested `toJSON()` could reintroduce a stripped key; strip once more on
    // the decoded, plain-data copy.
    for (const key of RAW_STRIPPED_EVENT_KEYS) delete decoded[key];
    return decoded;
  } catch {
    return undefined;
  }
}

/** Read the string `.type` discriminator off a Strands event object. */
export function getStrandsEventKind(event: unknown): string | undefined {
  if (event && typeof event === "object" && "type" in event) {
    const t = (event as { type?: unknown }).type;
    return typeof t === "string" ? t : undefined;
  }
  return undefined;
}

/**
 * True if `event` is a `ContentBlockEvent` — an assembled content block whose
 * deltas have already streamed.
 *
 * Must be evaluated before {@link unwrapStrandsEvent}, which discards the wrapper.
 */
export function isAssembledContentBlock(event: unknown): boolean {
  return getStrandsEventKind(event) === "contentBlockEvent";
}

/**
 * Unwrap wrapper hook events the Strands v1 SDK uses to decorate raw model,
 * content-block, and tool-stream events:
 * - `modelStreamUpdateEvent` -> `.event`
 * - `toolStreamUpdateEvent` -> `.event`
 * - `contentBlockEvent` -> `.contentBlock`
 *
 * Anything else passes through unchanged.
 */
export function unwrapStrandsEvent(event: unknown): unknown {
  if (!event || typeof event !== "object") return event;
  const kind = (event as { type?: unknown }).type;
  if (kind === "modelStreamUpdateEvent" && "event" in event) {
    return (event as { event: unknown }).event;
  }
  if (kind === "toolStreamUpdateEvent" && "event" in event) {
    return (event as { event: unknown }).event;
  }
  if (kind === "contentBlockEvent" && "contentBlock" in event) {
    return (event as { contentBlock: unknown }).contentBlock;
  }
  return event;
}

/**
 * Collapse a single explicit `*_START` / `*_CONTENT` / `*_END` event into its
 * self-expanding chunk equivalent, or `undefined` when the event is dropped.
 *
 * Trailing metadata on `TEXT_MESSAGE_END` (such as citations arriving after the
 * final text delta) is preserved as a metadata-only `TEXT_MESSAGE_CHUNK`.
 */
export function collapseEventToChunk(event: BaseEvent): BaseEvent | undefined {
  switch (event.type) {
    case EventType.TEXT_MESSAGE_START: {
      const e = event as { messageId?: string; role?: string };
      return {
        type: EventType.TEXT_MESSAGE_CHUNK,
        messageId: e.messageId,
        role: e.role,
        ...(event.metadata !== undefined && { metadata: event.metadata }),
      } as BaseEvent;
    }
    case EventType.TEXT_MESSAGE_CONTENT: {
      const e = event as { messageId?: string; delta?: string };
      return {
        type: EventType.TEXT_MESSAGE_CHUNK,
        messageId: e.messageId,
        delta: e.delta,
        ...(event.metadata !== undefined && { metadata: event.metadata }),
      } as BaseEvent;
    }
    case EventType.TEXT_MESSAGE_END: {
      const e = event as { messageId?: string };
      if (event.metadata !== undefined && e.messageId !== undefined) {
        return {
          type: EventType.TEXT_MESSAGE_CHUNK,
          messageId: e.messageId,
          metadata: event.metadata,
        } as BaseEvent;
      }
      return undefined;
    }
    case EventType.TOOL_CALL_START: {
      const e = event as {
        toolCallId?: string;
        toolCallName?: string;
        parentMessageId?: string;
      };
      return {
        type: EventType.TOOL_CALL_CHUNK,
        toolCallId: e.toolCallId,
        toolCallName: e.toolCallName,
        parentMessageId: e.parentMessageId,
      } as BaseEvent;
    }
    case EventType.TOOL_CALL_ARGS: {
      const e = event as { toolCallId?: string; delta?: string };
      return {
        type: EventType.TOOL_CALL_CHUNK,
        toolCallId: e.toolCallId,
        delta: e.delta,
      } as BaseEvent;
    }
    case EventType.TOOL_CALL_END:
      return undefined;
    case EventType.REASONING_MESSAGE_START: {
      const e = event as { messageId?: string };
      return {
        type: EventType.REASONING_MESSAGE_CHUNK,
        messageId: e.messageId,
      } as BaseEvent;
    }
    case EventType.REASONING_MESSAGE_CONTENT: {
      const e = event as { messageId?: string; delta?: string };
      return {
        type: EventType.REASONING_MESSAGE_CHUNK,
        messageId: e.messageId,
        delta: e.delta,
      } as BaseEvent;
    }
    case EventType.REASONING_MESSAGE_END:
      return undefined;
    default:
      return event;
  }
}

/**
 * Transform an async stream of AG-UI events, collapsing START/CONTENT/END
 * triples into self-expanding chunk equivalents.
 */
export async function* collapseToChunkEvents(
  source: AsyncIterable<BaseEvent>,
): AsyncGenerator<BaseEvent, void, void> {
  for await (const event of source) {
    const collapsed = collapseEventToChunk(event);
    if (collapsed !== undefined) yield collapsed;
  }
}

/** Whether a client-supplied `state` is a keyed object rather than a scalar or array. */
export function isPlainStateObject(
  state: unknown,
): state is Record<string, unknown> {
  return state !== null && typeof state === "object" && !Array.isArray(state);
}

/**
 * Build the initial `STATE_SNAPSHOT` payload from `RunAgentInput.state`, or
 * `undefined` when `state` is not a keyed object.
 *
 * Strips the `messages` key because frontends manage conversation messages
 * separately via `MESSAGES_SNAPSHOT`.
 */
export function buildStateSnapshotPayload(
  state: unknown,
): Record<string, unknown> | undefined {
  if (!isPlainStateObject(state)) return undefined;
  const snapshot: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(state)) {
    if (k !== "messages") snapshot[k] = v;
  }
  return snapshot;
}

/** Options for {@link buildSnapshotMessages}. */
export interface BuildSnapshotMessagesOptions {
  /**
   * Factory for missing message or tool-call IDs.
   *
   * When omitted on the sandbox-safe mapping entry, missing IDs are assigned
   * deterministically (`msg-1`, `msg-2`, ...) without colliding with existing
   * IDs in the input list.
   */
  generateId?: () => string;
}

function carriedMetadata(msg: unknown): Record<string, unknown> | undefined {
  const metadata = (msg as { metadata?: unknown } | null)?.metadata;
  if (typeof metadata !== "object" || metadata === null) return undefined;
  if (Array.isArray(metadata)) return undefined;
  return jsonRoundTrip(metadata as Record<string, unknown>);
}

function createDeterministicIdFactory(
  prefix: string,
  sources: {
    messages?: readonly AguiMessage[];
    priorToolCallIds?: Iterable<string>;
    pendingToolResultIds?: Iterable<string>;
  } = {},
): () => string {
  const used = new Set<string>();
  for (const msg of sources.messages ?? []) {
    const id = (msg as { id?: unknown } | null)?.id;
    if (typeof id === "string" && id.length > 0) used.add(id);
    const toolCalls = (msg as { toolCalls?: Array<{ id?: unknown }> } | null)
      ?.toolCalls;
    if (Array.isArray(toolCalls)) {
      for (const tc of toolCalls) {
        if (typeof tc?.id === "string" && tc.id.length > 0) used.add(tc.id);
      }
    }
  }
  for (const id of sources.priorToolCallIds ?? []) {
    if (typeof id === "string" && id.length > 0) used.add(id);
  }
  for (const id of sources.pendingToolResultIds ?? []) {
    if (typeof id === "string" && id.length > 0) used.add(id);
  }
  let seq = 0;
  return () => {
    let candidate: string;
    do {
      candidate = `${prefix}-${++seq}`;
    } while (used.has(candidate));
    used.add(candidate);
    return candidate;
  };
}

/**
 * Convert `RunAgentInput.messages` to normalized AG-UI message objects for
 * `MESSAGES_SNAPSHOT`.
 *
 * Retains `user`, `assistant`, and `tool` messages, carries JSON-safe message
 * `metadata`, preserves `error` and `encryptedValue` on tool messages, and
 * fills missing IDs via `options.generateId` (or a deterministic per-call
 * generator when omitted).
 */
export function buildSnapshotMessages(
  inputMessages: AguiMessage[],
  options?: BuildSnapshotMessagesOptions,
): AguiMessage[] {
  const nextId =
    options?.generateId ??
    createDeterministicIdFactory("msg", { messages: inputMessages });
  const coerceId = (value: unknown): string =>
    typeof value === "string" && value.length > 0 ? value : nextId();

  const out: AguiMessage[] = [];
  for (const msg of inputMessages ?? []) {
    const role = msg.role;
    if (role !== "user" && role !== "assistant" && role !== "tool") continue;
    const msgId = coerceId((msg as { id?: string }).id);
    if (role === "user") {
      const user: AguiUserMessage = {
        id: msgId,
        role: "user",
        content: Array.isArray(msg.content)
          ? msg.content
          : coerceText(msg.content),
      };
      const userMetadata = carriedMetadata(msg);
      if (userMetadata) user.metadata = userMetadata;
      out.push(user);
    } else if (role === "assistant") {
      const rawToolCalls = (msg as { toolCalls?: AguiToolCall[] }).toolCalls;
      let toolCalls: AguiToolCall[] | undefined;
      if (rawToolCalls && rawToolCalls.length > 0) {
        toolCalls = rawToolCalls.map((tc) => {
          const fn = tc.function as
            | { name?: string; arguments?: string }
            | undefined;
          return {
            id: coerceId(tc.id),
            type: "function" as const,
            function: {
              name: fn?.name ?? "unknown",
              arguments: fn?.arguments ?? "{}",
            },
          };
        });
      }
      const assistant: AguiAssistantMessage = {
        id: msgId,
        role: "assistant",
        content: coerceText(msg.content),
      };
      if (toolCalls) assistant.toolCalls = toolCalls;
      const assistantMetadata = carriedMetadata(msg);
      if (assistantMetadata) assistant.metadata = assistantMetadata;
      out.push(assistant);
    } else {
      const toolCallId = (msg as { toolCallId?: string }).toolCallId ?? "";
      const { error, encryptedValue } = msg as {
        error?: string;
        encryptedValue?: string;
      };
      const tool = {
        id: msgId,
        role: "tool",
        content: coerceText(msg.content),
        toolCallId,
      } as AguiToolMessage;
      if (error !== undefined) tool.error = error;
      if (encryptedValue !== undefined) tool.encryptedValue = encryptedValue;
      const toolMetadata = carriedMetadata(msg);
      if (toolMetadata) tool.metadata = toolMetadata;
      out.push(tool);
    }
  }
  return out;
}

/**
 * Structural check for a Strands `TextBlock` (either a live SDK class instance
 * with `type: "textBlock"` or its JSON-serialized `{ text: string }` form).
 */
function isTextBlockLike(cb: unknown): cb is { text: string } {
  if (!cb || typeof cb !== "object") return false;
  const candidate = cb as { type?: unknown; text?: unknown; json?: unknown };
  if (typeof candidate.text !== "string") return false;
  if (candidate.type === "textBlock") return true;
  return candidate.type === undefined && candidate.json === undefined;
}

/**
 * Extract structured result data from a Strands `ToolResultBlock.content` array
 * without requiring runtime `@strands-agents/sdk` class checks.
 *
 * Accepts both live SDK `TextBlock`/`JsonBlock`/media block instances and their
 * JSON-serialized plain-object forms.
 */
export function extractToolResultData(
  contentBlocks: unknown,
  options?: { toolName?: string; logger?: Logger },
): unknown {
  const log = options?.logger ?? SILENT_LOGGER;
  const toolName = options?.toolName ?? "unknown";
  let resultData: unknown = null;
  const fallbackResultData: unknown[] = [];
  let matchedTextResult = false;

  if (Array.isArray(contentBlocks)) {
    for (const cb of contentBlocks) {
      if (isTextBlockLike(cb)) {
        matchedTextResult = true;
        try {
          resultData = JSON.parse(cb.text);
        } catch {
          try {
            resultData = JSON.parse(cb.text.replace(/'/g, '"'));
          } catch (e) {
            log.warn(
              `${LOG_PREFIX} tool result JSON parse failed for ${toolName}; using raw text`,
              e,
            );
            resultData = cb.text;
          }
        }
        break;
      }

      const maybeJson = (cb as { json?: unknown } | null)?.json;
      if (maybeJson !== undefined) {
        fallbackResultData.push(maybeJson);
        continue;
      }

      const serializableBlock = cb as { toJSON?: () => unknown } | null;
      fallbackResultData.push(
        typeof serializableBlock?.toJSON === "function"
          ? serializableBlock.toJSON()
          : cb,
      );
    }
  }

  if (!matchedTextResult && fallbackResultData.length > 0) {
    resultData =
      fallbackResultData.length === 1
        ? fallbackResultData[0]
        : fallbackResultData;
  }

  return resultData;
}

/**
 * Serialize extracted tool result data for AG-UI's `TOOL_CALL_RESULT.content`
 * string field.
 *
 * Nullish values serialize to `""`. Unserializable values (e.g. `BigInt` or
 * cyclic structures) raise `_ForeignFault` so callers do not misclassify them
 * as adapter bugs.
 */
export function serializeToolResultData(resultData: unknown): string {
  if (resultData == null) return "";
  try {
    const serialized = JSON.stringify(resultData);
    if (typeof serialized !== "string") {
      throw new TypeError("Tool result serialized to undefined");
    }
    return serialized;
  } catch (e) {
    throw new _ForeignFault(e, "Tool result is not JSON serializable");
  }
}

/** @internal */
export function _trackedByNativeId(
  seen: Map<string, SeenToolCall>,
  strandsToolId: string,
): SeenToolCall | undefined {
  for (const data of seen.values()) {
    if (data.strandsToolId === strandsToolId) return data;
  }
  return undefined;
}

/** @internal */
export interface ResolveToolUseIdArgs {
  seen: Map<string, SeenToolCall>;
  toolName: string;
  nativeToolUseId: string | undefined;
  fallbackToolUseId: string;
  isFrontendTool: boolean;
  priorToolCallIds: ReadonlySet<string>;
  onNewFrontendCall: (toolUseId: string) => void;
  isAssembledRedelivery?: boolean;
  generateId: () => string;
}

/**
 * Resolve the AG-UI-side tool call ID from an incoming Strands tool use.
 *
 * @internal
 */
export function _resolveToolUseId(args: ResolveToolUseIdArgs): string {
  const {
    seen,
    toolName,
    nativeToolUseId,
    fallbackToolUseId,
    isFrontendTool,
    priorToolCallIds,
    onNewFrontendCall,
    isAssembledRedelivery = false,
    generateId,
  } = args;
  const strandsToolId = nativeToolUseId ?? fallbackToolUseId;

  let existingEntry: string | undefined;
  let endedFrontendEntry = false;
  for (const [tid, data] of seen) {
    if (data.strandsToolId !== strandsToolId) continue;
    if (isFrontendTool && data.endEmitted && !isAssembledRedelivery) {
      endedFrontendEntry = true;
      break;
    }
    existingEntry = tid;
    break;
  }

  if (isFrontendTool) {
    if (typeof nativeToolUseId !== "string" || !nativeToolUseId.trim()) {
      throw _missingFrontendToolIdentityError(toolName);
    }
    if (endedFrontendEntry) {
      throw _duplicateFrontendToolIdentityError(nativeToolUseId);
    }
    if (existingEntry === undefined && priorToolCallIds.has(nativeToolUseId)) {
      throw _reusedFrontendToolIdentityError(nativeToolUseId);
    }
  }

  if (existingEntry !== undefined) return existingEntry;
  if (isFrontendTool) {
    onNewFrontendCall(nativeToolUseId!);
    return nativeToolUseId!;
  }
  return strandsToolId || generateId();
}

/**
 * Emit a `TOOL_CALL_END` for every tracked tool call that started but never
 * ended. Idempotent via `entry.endEmitted`.
 */
export function* drainPendingToolCalls(
  seen: Map<string, SeenToolCall>,
): Generator<BaseEvent> {
  for (const [toolCallId, entry] of seen) {
    if (entry.startEmitted && !entry.endEmitted) {
      entry.endEmitted = true;
      yield { type: EventType.TOOL_CALL_END, toolCallId } as BaseEvent;
    }
  }
}

/**
 * The response schema advertised for a tool-approval interrupt.
 *
 * @internal
 */
export function toolApprovalResponseSchema(): Record<string, unknown> {
  return {
    type: "object",
    properties: { approved: { type: "boolean" } },
    required: ["approved"],
  };
}

/**
 * True when a native Strands interrupt came from a tool-approval hook
 * (`name` starts with {@link TOOL_APPROVAL_NAME_PREFIX}).
 */
export function isToolApprovalInterrupt(interrupt: unknown): boolean {
  const name = (interrupt as { name?: unknown } | null)?.name;
  return typeof name === "string" && name.startsWith(TOOL_APPROVAL_NAME_PREFIX);
}

/**
 * Return `value` as a plain object, or an empty object.
 *
 * @internal
 */
export function plainObject(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function cloneDetached<T>(value: T): T {
  if (typeof structuredClone === "function") {
    return structuredClone(value);
  }
  const copied = jsonRoundTrip(value);
  if (copied === undefined) {
    throw new TypeError("value is not JSON-serializable");
  }
  return copied;
}

/**
 * A detached copy of any JSON-shaped value, at every depth.
 *
 * @internal
 */
export function detachedValue(value: unknown, log?: Logger): unknown {
  try {
    return cloneDetached(value);
  } catch (e) {
    try {
      log?.warn(
        `${LOG_PREFIX} could not detach an interrupt reason for publication; it is shared with the live checkpoint: ${_errorMessage(e)}`,
      );
    } catch {
      // A throwing logger must not turn a raised interrupt into a run error.
    }
    return value;
  }
}

/**
 * A detached copy of JSON-shaped object data, at every depth.
 *
 * @internal
 */
export function detachedCopy(
  value: Record<string, unknown>,
  log?: Logger,
): Record<string, unknown> {
  try {
    return cloneDetached(value);
  } catch (e) {
    try {
      log?.warn(
        `${LOG_PREFIX} could not fully detach a tool input for publication; its nested values are shared with the live checkpoint: ${_errorMessage(e)}`,
      );
    } catch {
      // A throwing logger must not turn a raised interrupt into a run error.
    }
    return { ...value };
  }
}

/**
 * Extract the tool identity fields from a tool-approval interrupt's reason.
 *
 * @internal
 */
export function approvalReasonFields(
  reasonRaw: unknown,
  log?: Logger,
): {
  toolName: string;
  toolInput: Record<string, unknown>;
} {
  const reason = plainObject(reasonRaw);
  const name = reason.tool_name;
  return {
    toolName: typeof name === "string" && name ? name : "unknown",
    toolInput: detachedCopy(plainObject(reason.tool_input), log),
  };
}

/**
 * Convert a Strands `Interrupt` into an AG-UI `Interrupt`.
 *
 * Interrupts whose `name` carries {@link TOOL_APPROVAL_NAME_PREFIX} are mapped
 * to structured `tool_call` approval interrupts; all other interrupts preserve
 * their native `name` and `reason` payload.
 */
export function strandsInterruptToAgui(
  interrupt: StrandsInterruptLike,
  log?: Logger,
): AguiInterrupt {
  const reasonRaw = interrupt.reason;
  if (!isToolApprovalInterrupt(interrupt)) {
    const out: AguiInterrupt = {
      id: interrupt.id,
      reason: interrupt.name ?? "interrupt",
    };
    if (reasonRaw !== undefined && reasonRaw !== null) {
      out.metadata = { reason: reasonRaw };
    }
    return out;
  }

  const { toolName, toolInput } = approvalReasonFields(reasonRaw, log);
  const out: AguiInterrupt = {
    id: interrupt.id,
    reason: "tool_call",
    message: `Approve call to ${toolName}?`,
    responseSchema: toolApprovalResponseSchema(),
    metadata: {
      tool_name: toolName,
      tool_input: toolInput,
      strandsName: interrupt.name,
    },
  };
  const toolUseId = plainObject(reasonRaw).tool_use_id;
  if (typeof toolUseId === "string" && toolUseId) out.toolCallId = toolUseId;

  const carriedNothing =
    toolName === "unknown" &&
    Object.keys(toolInput).length === 0 &&
    out.toolCallId === undefined;
  if (reasonRaw !== undefined && reasonRaw !== null && carriedNothing) {
    (out.metadata as Record<string, unknown>).reason = detachedValue(
      reasonRaw,
      log,
    );
  }
  return out;
}

/** Pure, synchronous subset of `ToolBehavior` honored by {@link StrandsEventMapper}. */
export interface MappingToolBehavior {
  /** Suppress `MESSAGES_SNAPSHOT` after this tool's `TOOL_CALL_END` / `TOOL_CALL_RESULT`. */
  skipMessagesSnapshot?: boolean;
  /** `PredictStateMapping` (single or iterable) emitted before `TOOL_CALL_START`. */
  predictState?: PredictStateMapping | Iterable<PredictStateMapping>;
}

/** Options for {@link StrandsEventMapper} and {@link mapStrandsStream}. */
export interface StrandsEventMapperOptions {
  /** AG-UI thread identifier for `RUN_STARTED` and `RUN_FINISHED`. */
  threadId: string;
  /** AG-UI run identifier for `RUN_STARTED` and `RUN_FINISHED`. */
  runId: string;
  /** Existing AG-UI messages used to seed `MESSAGES_SNAPSHOT`. */
  messages?: AguiMessage[];
  /** Initial AG-UI state object. Plain objects are emitted on `start()` (without `messages`). */
  state?: unknown;
  /**
   * Emit `MESSAGES_SNAPSHOT` at lifecycle boundaries (initial seed, after
   * `TOOL_CALL_END`, after `TOOL_CALL_RESULT`, after terminal `TEXT_MESSAGE_END`).
   * Default: `true`.
   */
  emitMessagesSnapshot?: boolean;
  /**
   * Collapse explicit `*_START` / `*_CONTENT` / `*_END` triples into
   * self-expanding `*_CHUNK` events. Default: `false`.
   */
  emitChunkEvents?: boolean;
  /**
   * Emit a final `STATE_SNAPSHOT` inside `finish()` before `RUN_FINISHED`.
   * Default: `true`.
   */
  emitFinalStateSnapshot?: boolean;
  /**
   * Names of client-executed (frontend) tools. Enables strict frontend tool
   * identity validation matching `StrandsAgent`.
   */
  frontendToolNames?: Iterable<string>;
  /** Native tool call IDs already present in prior thread history. */
  priorToolCallIds?: Iterable<string>;
  /**
   * Tool call IDs whose results already arrived on a continuation request;
   * duplicate `TOOL_CALL_*` wire events for these IDs are suppressed.
   */
  pendingToolResultIds?: Iterable<string>;
  /** Per-tool pure mapping overrides (`skipMessagesSnapshot`, `predictState`). */
  toolBehaviors?: Record<string, MappingToolBehavior>;
  /** Explicit provider/model identity stamped onto extracted `TokenUsage` entries. */
  modelIdentity?: StrandsModelIdentity;
  /**
   * ID factory for generated message IDs, reasoning message IDs, and fallback
   * backend tool call IDs.
   *
   * Defaults to a deterministic per-run sequential generator
   * (`${runId || "strands"}-1`, `${runId || "strands"}-2`, ...) so deterministic
   * workflow replays produce identical IDs with zero Node built-ins. Pass
   * `uuid4` from `@temporalio/workflow` (or `crypto.randomUUID` outside a
   * sandbox) if you prefer UUIDs.
   */
  generateId?: () => string;
  /** Optional injectable logger (defaults to a silent no-op logger). */
  logger?: Logger;
  /** Optional callback invoked once whenever a new frontend tool call ID is admitted. */
  onNewFrontendCall?: (toolUseId: string) => void;
}

/** Options for {@link StrandsEventMapper.finish}. */
export interface StrandsMapperFinishOptions {
  /** Terminal Strands `AgentResult` (such as the return value of `Agent.stream()`). */
  result?: StrandsAgentResultLike;
  /** Explicit Strands interrupts to publish on an interrupt-variant `RUN_FINISHED`. */
  interrupts?: readonly StrandsInterruptLike[];
  /** Override whether a final `STATE_SNAPSHOT` is emitted before `RUN_FINISHED`. */
  emitFinalStateSnapshot?: boolean;
  /** Override the state object carried on the final `STATE_SNAPSHOT`. */
  state?: Record<string, unknown>;
}

/** Options for {@link StrandsEventMapper.error}. */
export interface StrandsMapperErrorOptions {
  /** Override `RUN_ERROR.code`. Defaults to classifying `err`. */
  code?: string;
  /** Override `RUN_ERROR.message`. */
  message?: string;
  /** Close any open reasoning, text message, and tool calls before `RUN_ERROR`. Default: `true`. */
  closeOpenStreams?: boolean;
}

function encodeRedactedContent(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (value instanceof Uint8Array) return encodeBase64(value);
  if (ArrayBuffer.isView(value)) {
    return encodeBase64(
      new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
    );
  }
  if (value instanceof ArrayBuffer) {
    return encodeBase64(new Uint8Array(value));
  }
  return undefined;
}

interface ActiveToolUseState {
  name: string;
  nativeToolUseId: string | undefined;
  toolUseId: string;
  inputChunks: string[];
}

/**
 * Pure, synchronous, sandbox-safe stateful mapper from Strands `Agent.stream()`
 * (and multi-agent `Graph` / `Swarm`) events to AG-UI `BaseEvent` objects.
 *
 * Designed for environments that cannot import Node built-ins or perform I/O
 * (such as Temporal's deterministic workflow sandbox), as well as custom hosts
 * that drive `Agent.stream()` directly and publish AG-UI events over their own
 * transport.
 */
export class StrandsEventMapper {
  private readonly _threadId: string;
  private readonly _runId: string;
  private readonly _initialState: unknown;
  private readonly _emitMessagesSnapshot: boolean;
  private readonly _emitChunkEvents: boolean;
  private readonly _emitFinalStateSnapshot: boolean;
  private readonly _frontendToolNames: ReadonlySet<string>;
  private readonly _priorToolCallIds: ReadonlySet<string>;
  private readonly _pendingToolResultIds: ReadonlySet<string>;
  private readonly _toolBehaviors: Record<string, MappingToolBehavior>;
  private readonly _explicitModelIdentity: StrandsModelIdentity;
  private _resolvedModelIdentity: StrandsModelIdentity;
  private readonly _nodeIdentities = new Map<string, StrandsModelIdentity>();
  private readonly _generateId: () => string;
  private readonly _log: Logger;
  private readonly _onNewFrontendCall: (toolUseId: string) => void;

  private readonly _snapshotMessages: AguiMessage[];
  private _currentState: Record<string, unknown>;
  private readonly _citations: CitationAccumulator;
  private readonly _toolCallsSeen = new Map<string, SeenToolCall>();
  private readonly _runUsage: TokenUsage[] = [];

  private _started = false;
  private _messageId: string;
  private _messageStarted = false;
  private _accumulatedText = "";
  private _reasoningStarted = false;
  private _reasoningMessageId: string | undefined;
  private _currentToolUse: ActiveToolUseState | null = null;
  private _lastAgentResult: StrandsAgentResultLike | undefined;

  constructor(options: StrandsEventMapperOptions) {
    this._threadId = options.threadId;
    this._runId = options.runId;
    this._initialState = options.state;
    this._emitMessagesSnapshot = options.emitMessagesSnapshot !== false;
    this._emitChunkEvents = options.emitChunkEvents === true;
    this._emitFinalStateSnapshot = options.emitFinalStateSnapshot !== false;
    this._frontendToolNames = new Set(options.frontendToolNames ?? []);
    this._priorToolCallIds = new Set(options.priorToolCallIds ?? []);
    this._pendingToolResultIds = new Set(options.pendingToolResultIds ?? []);
    this._toolBehaviors = options.toolBehaviors ?? {};
    this._explicitModelIdentity = { ...(options.modelIdentity ?? {}) };
    this._resolvedModelIdentity = { ...this._explicitModelIdentity };
    this._log = options.logger ?? SILENT_LOGGER;
    this._onNewFrontendCall = options.onNewFrontendCall ?? (() => {});

    this._generateId =
      options.generateId ??
      createDeterministicIdFactory(options.runId || "strands", {
        messages: options.messages,
        priorToolCallIds: this._priorToolCallIds,
        pendingToolResultIds: this._pendingToolResultIds,
      });

    this._snapshotMessages = this._emitMessagesSnapshot
      ? buildSnapshotMessages(options.messages ?? [], {
          generateId: this._generateId,
        })
      : [];
    this._currentState = isPlainStateObject(options.state)
      ? { ...options.state }
      : {};
    this._citations = new CitationAccumulator(this._log);
    this._messageId = this._generateId();
  }

  /** Per-model-call token usage entries collected so far. */
  get usage(): readonly TokenUsage[] {
    return this._runUsage;
  }

  /** Aggregated token usage ready for a terminal AG-UI event. */
  get aggregatedUsage(): TokenUsage[] {
    return aggregateTokenUsage(this._runUsage);
  }

  /** Shallow copy of the running snapshot message list. */
  get snapshotMessages(): AguiMessage[] {
    return this._snapshotMessages.slice();
  }

  /** Shallow copy of the tracked state object. */
  get state(): Record<string, unknown> {
    return { ...this._currentState };
  }

  /** Whether an assistant text message is currently open on the wire. */
  get hasOpenTextMessage(): boolean {
    return this._messageStarted;
  }

  /** Whether a reasoning message is currently open on the wire. */
  get hasOpenReasoning(): boolean {
    return this._reasoningStarted;
  }

  /**
   * Emit the opening lifecycle events for a run: `RUN_STARTED`, optional
   * initial `STATE_SNAPSHOT`, and optional initial `MESSAGES_SNAPSHOT`.
   *
   * Idempotent: calling `start()` more than once returns `[]`.
   */
  start(): BaseEvent[] {
    if (this._started) return [];
    this._started = true;
    const out: BaseEvent[] = [
      buildRunStartedEvent({ threadId: this._threadId, runId: this._runId }),
    ];

    const initialSnapshot = buildStateSnapshotPayload(this._initialState);
    if (initialSnapshot !== undefined) {
      out.push({
        type: EventType.STATE_SNAPSHOT,
        snapshot: initialSnapshot,
      } as BaseEvent);
    }

    if (this._emitMessagesSnapshot && this._snapshotMessages.length > 0) {
      out.push({
        type: EventType.MESSAGES_SNAPSHOT,
        messages: this._snapshotMessages.slice(),
      } as BaseEvent);
    }

    return this._finalize(out);
  }

  /**
   * Map a single raw Strands stream event (from `Agent.stream()` or a
   * multi-agent orchestrator's `.stream()`) to zero or more AG-UI events.
   */
  mapEvent(rawEvent: unknown): BaseEvent[] {
    const out: BaseEvent[] = [];
    const isAssembledBlock = isAssembledContentBlock(rawEvent);
    const event = unwrapStrandsEvent(rawEvent);
    const kind = getStrandsEventKind(event);

    // Capture model identity opportunistically when caller did not specify one.
    if (kind === "beforeModelCallEvent") {
      this._captureModelIdentity((event as { model?: unknown }).model);
      return [];
    }

    // --- Delta events (text, citations, reasoning, tool-use input) ---
    if (kind === "modelContentBlockDeltaEvent") {
      const delta = (
        event as {
          delta?:
            | { type: "textDelta"; text?: string }
            | {
                type: "reasoningContentDelta";
                text?: string;
                redactedContent?: unknown;
              }
            | { type: "toolUseInputDelta"; input?: string }
            | { type?: string };
        }
      ).delta;

      if (delta?.type === "textDelta" && "text" in delta && delta.text) {
        this._emitTextDelta(delta.text, out);
        return this._finalize(out);
      }

      if (this._citations.add(delta)) {
        return [];
      }

      if (delta?.type === "reasoningContentDelta") {
        this._emitReasoningDelta(
          delta as { text?: string; redactedContent?: unknown },
          out,
        );
        return this._finalize(out);
      }

      if (
        delta?.type === "toolUseInputDelta" &&
        this._currentToolUse &&
        "input" in delta &&
        typeof delta.input === "string"
      ) {
        this._handleToolUseInputDelta(delta.input, out);
        return this._finalize(out);
      }

      if (
        delta?.type === "textDelta" ||
        delta?.type === "reasoningContentDelta" ||
        delta?.type === "toolUseInputDelta"
      ) {
        return [];
      }
    }

    // Reasoning signature (verification token) — not exposed to UI.
    if (kind === "reasoningSignatureEvent") {
      return [];
    }

    // Content block start — records active tool metadata for delta correlation.
    if (kind === "modelContentBlockStartEvent") {
      const startWrap = event as {
        start?: { type?: string; name?: string; toolUseId?: string };
      };
      const s = startWrap.start;
      if (s?.type === "toolUseStart" && s.name) {
        this._currentToolUse = {
          name: s.name,
          nativeToolUseId: s.toolUseId,
          toolUseId: s.toolUseId ?? this._generateId(),
          inputChunks: [],
        };
      }
      return [];
    }

    // Content block stop — closes reasoning and completes any active tool input.
    if (kind === "modelContentBlockStopEvent") {
      this._closeReasoning(out);
      if (this._currentToolUse) {
        this._finishCurrentToolUse(out);
      }
      return this._finalize(out);
    }

    // Assembled ToolUseBlock (post-stream re-delivery or non-streaming provider).
    if (kind === "toolUseBlock") {
      this._handleToolUseBlock(
        event as { name: string; toolUseId: string; input: unknown },
        out,
      );
      return this._finalize(out);
    }

    // Backend tool result.
    if (kind === "afterToolCallEvent") {
      this._handleAfterToolCall(
        event as {
          toolUse?: { toolUseId?: string; name?: string };
          tool?: unknown;
          result?: { content?: unknown };
        },
        out,
      );
      return this._finalize(out);
    }

    // Mid-execution tool stream updates (state snapshots & A2UI render stream).
    if (kind === "toolStreamEvent") {
      this._handleToolStreamEvent(event as { data?: unknown }, out);
      return this._finalize(out);
    }

    // Multi-agent orchestrator events.
    if (kind === "beforeNodeCallEvent") {
      const ev = event as { nodeId?: string; nodeType?: string };
      out.push({
        type: EventType.STEP_STARTED,
        stepName: formatStepName(ev),
      } as BaseEvent);
      return this._finalize(out);
    }
    if (kind === "afterNodeCallEvent") {
      const ev = event as { nodeId?: string; nodeType?: string };
      this._closeOpenTextMessage(out, true);
      this._closeReasoning(out);
      out.push({
        type: EventType.STEP_FINISHED,
        stepName: formatStepName(ev),
      } as BaseEvent);
      return this._finalize(out);
    }
    if (kind === "multiAgentHandoffEvent") {
      const ev = event as {
        source?: string;
        targets?: string[];
        message?: string;
      };
      out.push({
        type: EventType.CUSTOM,
        name: "MultiAgentHandoff",
        value: {
          from_nodes: ev.source ? [ev.source] : [],
          to_nodes: ev.targets ?? [],
          message: ev.message,
        },
      } as BaseEvent);
      return this._finalize(out);
    }
    if (kind === "nodeStreamUpdateEvent") {
      this._handleNodeStreamUpdate(
        event as {
          nodeId?: string;
          inner?: { source?: string; event?: unknown };
        },
        out,
      );
      return this._finalize(out);
    }

    // Per-call token usage — recorded AND forwarded as RAW below so latency
    // metrics and provider metadata are preserved.
    if (kind === "modelMetadataEvent") {
      const entry = tokenUsageFromStrandsUsage(
        (event as { usage?: unknown }).usage,
        this._resolvedModelIdentity,
      );
      if (entry) this._runUsage.push(entry);
    }

    // Terminal AgentResult — emit abnormal stop hint and retain for finish().
    if (kind === "agentResultEvent") {
      const result = (event as { result?: StrandsAgentResultLike }).result;
      if (result) this._lastAgentResult = result;
      const stopReason = result?.stopReason;
      const hint =
        typeof stopReason === "string"
          ? ABNORMAL_STOP_REASONS.get(stopReason)
          : undefined;
      if (hint) {
        this._log.warn(
          `${LOG_PREFIX} agent_result: threadId=${this._threadId}, ` +
            `stopReason=${String(stopReason)} (abnormal stop)`,
        );
        out.push(buildAgentStoppedEvent(hint));
      }
      return this._finalize(out);
    }

    // Terminal RAW fallback for unmapped events.
    if (kind && RAW_SKIPPED_EVENT_KINDS.has(kind)) {
      return this._finalize(out);
    }
    if (isAssembledBlock) {
      return this._finalize(out);
    }
    const rawPayload = sanitizeRawEvent(event);
    if (rawPayload === undefined) {
      this._log.warn(
        `${LOG_PREFIX} Dropping unserializable Strands event from RAW ` +
          `forwarding (threadId=${this._threadId}, kind=${kind ?? "unknown"})`,
      );
      return this._finalize(out);
    }
    out.push({
      type: EventType.RAW,
      event: rawPayload,
      source: "strands",
    } as unknown as BaseEvent);
    return this._finalize(out);
  }

  /**
   * Close any currently open reasoning block, assistant text message (including
   * citations and snapshot), and in-flight tool calls without emitting terminal
   * `STATE_SNAPSHOT` or `RUN_FINISHED` events.
   *
   * Useful when a host manages `RUN_STARTED` / `RUN_FINISHED` itself and only
   * delegates stream-body translation to this mapper.
   */
  flush(): BaseEvent[] {
    const out: BaseEvent[] = [];
    this._closeReasoning(out);
    this._closeOpenTextMessage(out, false);
    for (const ev of drainPendingToolCalls(this._toolCallsSeen)) {
      out.push(ev);
    }
    return this._finalize(out);
  }

  /**
   * Close open streams, emit the optional final `STATE_SNAPSHOT`, and emit
   * `RUN_FINISHED` (either `success` or `interrupt` outcome) with aggregated
   * token usage.
   */
  finish(options?: StrandsMapperFinishOptions): BaseEvent[] {
    const out: BaseEvent[] = [];
    this._closeReasoning(out);
    this._closeOpenTextMessage(out, false);
    for (const ev of drainPendingToolCalls(this._toolCallsSeen)) {
      out.push(ev);
    }

    const emitState =
      options?.emitFinalStateSnapshot ?? this._emitFinalStateSnapshot;
    if (emitState) {
      out.push({
        type: EventType.STATE_SNAPSHOT,
        snapshot: options?.state ?? { ...this._currentState },
      } as BaseEvent);
    }

    const effectiveResult = options?.result ?? this._lastAgentResult;
    const rawInterrupts =
      options?.interrupts ??
      (effectiveResult?.stopReason === "interrupt"
        ? (effectiveResult.interrupts ?? [])
        : []);

    if (rawInterrupts.length > 0) {
      const aguiInterrupts = rawInterrupts.map((raised) =>
        strandsInterruptToAgui(raised, this._log),
      );
      out.push({
        type: EventType.RUN_FINISHED,
        threadId: this._threadId,
        runId: this._runId,
        outcome: {
          type: "interrupt",
          interrupts: aguiInterrupts,
        },
        ...buildRunUsageField(this._runUsage),
      } as BaseEvent);
    } else {
      out.push({
        type: EventType.RUN_FINISHED,
        threadId: this._threadId,
        runId: this._runId,
        outcome: { type: "success" },
        ...buildRunUsageField(this._runUsage),
      } as BaseEvent);
    }

    return this._finalize(out);
  }

  /**
   * Close open streams (unless `closeOpenStreams: false`) and emit a terminal
   * `RUN_ERROR` event carrying any token usage already accumulated.
   */
  error(err: unknown, options?: StrandsMapperErrorOptions): BaseEvent[] {
    const out: BaseEvent[] = [];
    if (options?.closeOpenStreams !== false) {
      this._closeReasoning(out);
      this._closeOpenTextMessage(out, false);
      for (const ev of drainPendingToolCalls(this._toolCallsSeen)) {
        out.push(ev);
      }
    }

    const code = options?.code ?? _terminalErrorCode(err);
    const message = options?.message ?? _safeErrorMessage(err);
    out.push(buildRunErrorEvent(message, code, this._runUsage));
    return this._finalize(out);
  }

  private _finalize(events: BaseEvent[]): BaseEvent[] {
    if (!this._emitChunkEvents) return events;
    const collapsed: BaseEvent[] = [];
    for (const ev of events) {
      const mapped = collapseEventToChunk(ev);
      if (mapped !== undefined) collapsed.push(mapped);
    }
    return collapsed;
  }

  private _captureModelIdentity(model: unknown): void {
    if (
      this._explicitModelIdentity.provider !== undefined &&
      this._explicitModelIdentity.model !== undefined
    ) {
      return;
    }
    const inferred = strandsModelIdentity(model);
    if (
      this._explicitModelIdentity.provider === undefined &&
      inferred.provider !== undefined
    ) {
      this._resolvedModelIdentity.provider = inferred.provider;
    }
    if (
      this._explicitModelIdentity.model === undefined &&
      inferred.model !== undefined
    ) {
      this._resolvedModelIdentity.model = inferred.model;
    }
  }

  private _emitTextDelta(text: string, out: BaseEvent[]): void {
    if (!this._messageStarted) {
      out.push({
        type: EventType.TEXT_MESSAGE_START,
        messageId: this._messageId,
        role: "assistant",
      } as BaseEvent);
      this._messageStarted = true;
    }
    this._accumulatedText += text;
    this._citations.advance(text);
    out.push({
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: this._messageId,
      delta: text,
      ...citationMetadata(this._citations.pending()),
    } as BaseEvent);
  }

  private _emitReasoningDelta(
    delta: { text?: string; redactedContent?: unknown },
    out: BaseEvent[],
  ): void {
    if (delta.text) {
      this._ensureReasoningStarted(out);
      out.push({
        type: EventType.REASONING_MESSAGE_CONTENT,
        messageId: this._reasoningMessageId!,
        delta: delta.text,
      } as BaseEvent);
    } else if (delta.redactedContent !== undefined) {
      const encoded = encodeRedactedContent(delta.redactedContent);
      if (encoded !== undefined) {
        this._ensureReasoningStarted(out);
        out.push({
          type: EventType.REASONING_ENCRYPTED_VALUE,
          subtype: "message",
          entityId: this._reasoningMessageId!,
          encryptedValue: encoded,
        } as BaseEvent);
      }
    }
  }

  private _ensureReasoningStarted(out: BaseEvent[]): void {
    if (this._reasoningStarted) return;
    this._reasoningMessageId = this._generateId();
    out.push({
      type: EventType.REASONING_START,
      messageId: this._reasoningMessageId,
    } as BaseEvent);
    out.push({
      type: EventType.REASONING_MESSAGE_START,
      messageId: this._reasoningMessageId,
      role: "reasoning",
    } as BaseEvent);
    this._reasoningStarted = true;
  }

  private _closeReasoning(out: BaseEvent[]): void {
    if (!this._reasoningStarted) return;
    out.push({
      type: EventType.REASONING_MESSAGE_END,
      messageId: this._reasoningMessageId!,
    } as BaseEvent);
    out.push({
      type: EventType.REASONING_END,
      messageId: this._reasoningMessageId!,
    } as BaseEvent);
    this._reasoningStarted = false;
    this._reasoningMessageId = undefined;
  }

  private _closeOpenTextMessage(out: BaseEvent[], rotateId: boolean): void {
    if (!this._messageStarted) {
      discardOrphanCitations(
        this._citations,
        `threadId=${this._threadId}`,
        this._log,
      );
      return;
    }
    const closingCitations = this._citations.take();
    out.push({
      type: EventType.TEXT_MESSAGE_END,
      messageId: this._messageId,
      ...citationMetadata(closingCitations),
    } as BaseEvent);
    if (this._emitMessagesSnapshot && this._accumulatedText) {
      this._snapshotMessages.push({
        id: this._messageId,
        role: "assistant",
        content: this._accumulatedText,
        ...citationMetadata(copyCitationMetadata(closingCitations, this._log)),
      } as AguiAssistantMessage);
      this._accumulatedText = "";
      out.push({
        type: EventType.MESSAGES_SNAPSHOT,
        messages: this._snapshotMessages.slice(),
      } as BaseEvent);
    }
    this._messageStarted = false;
    if (rotateId) {
      this._messageId = this._generateId();
    }
  }

  private _emitPredictState(
    behavior: MappingToolBehavior | undefined,
    out: BaseEvent[],
  ): void {
    if (!behavior) return;
    const predict = normalizePredictState(behavior.predictState).map(
      predictStateMappingToPayload,
    );
    if (predict.length > 0) {
      out.push({
        type: EventType.CUSTOM,
        name: "PredictState",
        value: predict,
      } as BaseEvent);
    }
  }

  private _appendToolCallSnapshot(
    toolUseId: string,
    toolName: string,
    argsStr: string,
    behavior: MappingToolBehavior | undefined,
    out: BaseEvent[],
  ): void {
    if (!this._emitMessagesSnapshot || behavior?.skipMessagesSnapshot) return;
    this._snapshotMessages.push({
      id: this._messageId,
      role: "assistant",
      content: "",
      toolCalls: [
        {
          id: toolUseId,
          type: "function",
          function: {
            name: toolName || "unknown",
            arguments: argsStr || "{}",
          },
        },
      ],
    } as AguiAssistantMessage);
    out.push({
      type: EventType.MESSAGES_SNAPSHOT,
      messages: this._snapshotMessages.slice(),
    } as BaseEvent);
    this._messageId = this._generateId();
  }

  private _handleToolUseInputDelta(chunk: string, out: BaseEvent[]): void {
    const active = this._currentToolUse!;
    active.inputChunks.push(chunk);
    const {
      name: toolName,
      nativeToolUseId,
      toolUseId: strandsToolId,
    } = active;
    const isFrontendTool = this._frontendToolNames.has(toolName);
    const toolUseId = _resolveToolUseId({
      seen: this._toolCallsSeen,
      toolName,
      nativeToolUseId,
      fallbackToolUseId: strandsToolId,
      isFrontendTool,
      priorToolCallIds: this._priorToolCallIds,
      onNewFrontendCall: this._onNewFrontendCall,
      generateId: this._generateId,
    });

    let entry = this._toolCallsSeen.get(toolUseId);
    if (!entry) {
      const isPendingNow = this._pendingToolResultIds.has(toolUseId);
      const behaviorNow = this._toolBehaviors[toolName];
      const useStreaming = !isPendingNow;
      entry = {
        name: toolName,
        args: "",
        input: {},
        raw: "",
        emitted: false,
        startEmitted: false,
        endEmitted: false,
        lastEmittedRawLen: 0,
        isPending: isPendingNow,
        isFrontend: isFrontendTool,
        useStreaming,
        strandsToolId,
      };
      this._toolCallsSeen.set(toolUseId, entry);

      if (useStreaming) {
        this._closeOpenTextMessage(out, true);
        this._emitPredictState(behaviorNow, out);
        out.push({
          type: EventType.TOOL_CALL_START,
          toolCallId: toolUseId,
          toolCallName: toolName,
          parentMessageId: this._messageId,
        } as BaseEvent);
        entry.startEmitted = true;
      }
    }

    const rawStr = active.inputChunks.join("");
    entry.raw = rawStr;
    try {
      entry.input = JSON.parse(rawStr);
    } catch {
      entry.input = rawStr;
    }
    entry.args =
      typeof entry.input === "string"
        ? entry.input
        : JSON.stringify(entry.input);

    if (entry.startEmitted && entry.useStreaming) {
      const lastLen = entry.lastEmittedRawLen ?? 0;
      if (rawStr.length > lastLen) {
        out.push({
          type: EventType.TOOL_CALL_ARGS,
          toolCallId: toolUseId,
          delta: rawStr.slice(lastLen),
        } as BaseEvent);
        entry.lastEmittedRawLen = rawStr.length;
      }
    }
  }

  private _finishCurrentToolUse(out: BaseEvent[]): void {
    const {
      name: toolName,
      nativeToolUseId,
      toolUseId: strandsToolId,
      inputChunks,
    } = this._currentToolUse!;
    this._currentToolUse = null;

    const rawInput = inputChunks.join("");
    let parsedInput: unknown = {};
    if (rawInput) {
      try {
        parsedInput = JSON.parse(rawInput);
      } catch (e) {
        this._log.warn(
          `${LOG_PREFIX} tool args JSON parse failed for ${toolName}; using raw string`,
          e,
        );
        parsedInput = rawInput;
      }
    }

    const isFrontendTool = this._frontendToolNames.has(toolName);
    const toolUseId = _resolveToolUseId({
      seen: this._toolCallsSeen,
      toolName,
      nativeToolUseId,
      fallbackToolUseId: strandsToolId,
      isFrontendTool,
      priorToolCallIds: this._priorToolCallIds,
      onNewFrontendCall: this._onNewFrontendCall,
      generateId: this._generateId,
    });
    const argsStr =
      typeof parsedInput === "string"
        ? parsedInput
        : JSON.stringify(parsedInput);

    if (!this._toolCallsSeen.has(toolUseId)) {
      this._toolCallsSeen.set(toolUseId, {
        name: toolName,
        args: argsStr,
        input: parsedInput,
        emitted: false,
        strandsToolId,
        raw: rawInput,
      });
    } else {
      const existing = this._toolCallsSeen.get(toolUseId)!;
      existing.args = argsStr;
      existing.input = parsedInput;
      existing.raw = rawInput;
    }

    const entry = this._toolCallsSeen.get(toolUseId)!;
    const behavior = this._toolBehaviors[toolName];

    if (entry.startEmitted && entry.useStreaming) {
      const lastLen = entry.lastEmittedRawLen ?? 0;
      if (rawInput.length > lastLen) {
        out.push({
          type: EventType.TOOL_CALL_ARGS,
          toolCallId: toolUseId,
          delta: rawInput.slice(lastLen),
        } as BaseEvent);
        entry.lastEmittedRawLen = rawInput.length;
      }
      out.push({
        type: EventType.TOOL_CALL_END,
        toolCallId: toolUseId,
      } as BaseEvent);
      entry.endEmitted = true;
      entry.emitted = true;
      this._appendToolCallSnapshot(toolUseId, toolName, argsStr, behavior, out);
    } else {
      this._emitToolCallBurst(toolUseId, out);
    }
  }

  private _handleToolUseBlock(
    block: { name: string; toolUseId: string; input: unknown },
    out: BaseEvent[],
  ): void {
    const isFrontendTool = this._frontendToolNames.has(block.name);
    const tracked = _trackedByNativeId(this._toolCallsSeen, block.toolUseId);
    const isAssembledRedelivery =
      tracked !== undefined && tracked.assembledSeen !== true;
    const toolUseId = _resolveToolUseId({
      seen: this._toolCallsSeen,
      toolName: block.name,
      nativeToolUseId: block.toolUseId,
      fallbackToolUseId: block.toolUseId,
      isFrontendTool,
      priorToolCallIds: this._priorToolCallIds,
      onNewFrontendCall: this._onNewFrontendCall,
      isAssembledRedelivery,
      generateId: this._generateId,
    });
    const argsStr =
      typeof block.input === "string"
        ? block.input
        : JSON.stringify(block.input);

    if (!this._toolCallsSeen.has(toolUseId)) {
      this._toolCallsSeen.set(toolUseId, {
        name: block.name,
        args: argsStr,
        input: block.input,
        emitted: false,
        strandsToolId: block.toolUseId,
      });
    } else {
      const existing = this._toolCallsSeen.get(toolUseId)!;
      if (isAssembledRedelivery || !existing.endEmitted) {
        existing.args = argsStr;
        existing.input = block.input;
      }
    }
    this._toolCallsSeen.get(toolUseId)!.assembledSeen = true;
    this._emitToolCallBurst(toolUseId, out);
  }

  private _emitToolCallBurst(toolUseId: string, out: BaseEvent[]): void {
    const entry = this._toolCallsSeen.get(toolUseId);
    if (!entry || entry.emitted) return;
    entry.emitted = true;
    if (this._pendingToolResultIds.has(toolUseId)) return;

    const toolName = entry.name;
    const argsStr = entry.args;
    const behavior = this._toolBehaviors[toolName];

    this._emitPredictState(behavior, out);
    this._closeOpenTextMessage(out, true);

    out.push({
      type: EventType.TOOL_CALL_START,
      toolCallId: toolUseId,
      toolCallName: toolName,
      parentMessageId: this._messageId,
    } as BaseEvent);
    entry.startEmitted = true;

    out.push({
      type: EventType.TOOL_CALL_ARGS,
      toolCallId: toolUseId,
      delta: argsStr,
    } as BaseEvent);

    out.push({
      type: EventType.TOOL_CALL_END,
      toolCallId: toolUseId,
    } as BaseEvent);
    entry.endEmitted = true;

    this._appendToolCallSnapshot(toolUseId, toolName, argsStr, behavior, out);
  }

  private _handleAfterToolCall(
    hookEvent: {
      toolUse?: { toolUseId?: string; name?: string };
      tool?: unknown;
      result?: { content?: unknown };
    },
    out: BaseEvent[],
  ): void {
    if (isProxyTool(hookEvent.tool)) return;
    const resultToolId = hookEvent.toolUse?.toolUseId;
    if (!resultToolId) return;
    const toolName = hookEvent.toolUse?.name ?? "";

    const resultData = extractToolResultData(hookEvent.result?.content, {
      toolName,
      logger: this._log,
    });
    const behavior = this._toolBehaviors[toolName];
    const toolResultMessageId = this._generateId();
    const toolResultContent = serializeToolResultData(resultData);

    out.push({
      type: EventType.TOOL_CALL_RESULT,
      toolCallId: resultToolId,
      messageId: toolResultMessageId,
      content: toolResultContent,
    } as BaseEvent);

    if (this._emitMessagesSnapshot && !behavior?.skipMessagesSnapshot) {
      this._snapshotMessages.push({
        id: toolResultMessageId,
        role: "tool",
        content: toolResultContent,
        toolCallId: resultToolId,
      } as AguiToolMessage);
      out.push({
        type: EventType.MESSAGES_SNAPSHOT,
        messages: this._snapshotMessages.slice(),
      } as BaseEvent);
    }
  }

  private _handleToolStreamEvent(
    stream: { data?: unknown },
    out: BaseEvent[],
  ): void {
    const data = stream.data;
    if (data && typeof data === "object" && "state" in data) {
      const nextState = (data as { state: unknown }).state;
      if (isPlainStateObject(nextState)) {
        this._currentState = { ...nextState };
      }
      out.push({
        type: EventType.STATE_SNAPSHOT,
        snapshot: nextState as Record<string, unknown>,
      } as BaseEvent);
    } else if (data && typeof data === "object" && A2UI_STREAM_KEY in data) {
      const a2ui = (
        data as {
          [A2UI_STREAM_KEY]: {
            kind: "start" | "args" | "end";
            toolCallId: string;
            toolCallName?: string;
            delta?: string;
          };
        }
      )[A2UI_STREAM_KEY];
      if (a2ui.kind === "start") {
        out.push({
          type: EventType.TOOL_CALL_START,
          toolCallId: a2ui.toolCallId,
          toolCallName: a2ui.toolCallName ?? "render_a2ui",
        } as BaseEvent);
      } else if (a2ui.kind === "args" && a2ui.delta) {
        out.push({
          type: EventType.TOOL_CALL_ARGS,
          toolCallId: a2ui.toolCallId,
          delta: a2ui.delta,
        } as BaseEvent);
      } else if (a2ui.kind === "end") {
        out.push({
          type: EventType.TOOL_CALL_END,
          toolCallId: a2ui.toolCallId,
        } as BaseEvent);
      }
    }
  }

  private _handleNodeStreamUpdate(
    ev: {
      nodeId?: string;
      inner?: { source?: string; event?: unknown };
    },
    out: BaseEvent[],
  ): void {
    const inner = ev.inner?.event
      ? unwrapStrandsEvent(ev.inner.event)
      : undefined;
    const innerKind = getStrandsEventKind(inner);

    if (innerKind === "agentResultEvent") {
      const stopReason = (inner as { result?: { stopReason?: unknown } }).result
        ?.stopReason;
      const hint =
        typeof stopReason === "string"
          ? ABNORMAL_STOP_REASONS.get(stopReason)
          : undefined;
      if (hint) {
        this._log.warn(
          `${LOG_PREFIX} node agent_result: threadId=${this._threadId}, ` +
            `nodeId=${ev.nodeId ?? "unknown"}, stopReason=${String(stopReason)} (abnormal stop)`,
        );
        out.push(buildAgentStoppedEvent(hint));
      }
      return;
    }

    if (innerKind === "beforeModelCallEvent") {
      this._nodeIdentities.set(
        ev.nodeId ?? "",
        strandsModelIdentity((inner as { model?: unknown }).model),
      );
      return;
    }

    if (innerKind === "modelMetadataEvent") {
      const entry = tokenUsageFromStrandsUsage(
        (inner as { usage?: unknown }).usage,
        this._nodeIdentities.get(ev.nodeId ?? "") ??
          this._resolvedModelIdentity,
      );
      if (entry) this._runUsage.push(entry);
      return;
    }

    if (innerKind === "modelContentBlockDeltaEvent") {
      const delta = (
        inner as {
          delta?: {
            type?: string;
            text?: string;
            redactedContent?: unknown;
          };
        }
      ).delta;
      if (delta?.type === "textDelta" && delta.text) {
        this._emitTextDelta(delta.text, out);
      } else if (this._citations.add(delta)) {
        // Held until this node's assistant message publishes it.
      } else if (delta?.type === "reasoningContentDelta") {
        this._emitReasoningDelta(delta, out);
      }
    }
  }
}

/**
 * Translate a Strands `Agent.stream()` (or multi-agent orchestrator) async
 * iterable into a complete AG-UI `BaseEvent` async generator.
 *
 * Drives the iterator manually so the generator's return value (Strands'
 * terminal `AgentResult`, including any raised `interrupts`) is forwarded to
 * {@link StrandsEventMapper.finish}.
 */
export async function* mapStrandsStream(
  stream: AsyncIterable<unknown>,
  options: StrandsEventMapperOptions,
): AsyncGenerator<BaseEvent, void, void> {
  const mapper = new StrandsEventMapper(options);
  for (const ev of mapper.start()) yield ev;

  let finalResult: StrandsAgentResultLike | undefined;
  let sourceDone = false;
  try {
    let iterator: AsyncIterator<unknown> | undefined;
    try {
      try {
        iterator = stream[Symbol.asyncIterator]();
      } catch (err) {
        // Acquisition failures come from the upstream iterable rather than the adapter.
        throw new _ForeignFault(err);
      }
      while (true) {
        let next: IteratorResult<unknown, unknown>;
        try {
          next = await iterator.next();
        } catch (err) {
          // Errors thrown by the underlying Strands stream are foreign faults
          // rather than adapter bugs.
          throw new _ForeignFault(err);
        }
        if (next.done) {
          sourceDone = true;
          if (next.value && typeof next.value === "object") {
            finalResult = next.value as StrandsAgentResultLike;
          }
          break;
        }
        for (const ev of mapper.mapEvent(next.value)) {
          yield ev;
        }
      }
    } finally {
      if (!sourceDone && iterator != null) {
        try {
          const returnFn = iterator.return;
          if (typeof returnFn === "function") {
            await returnFn.call(iterator);
          }
        } catch {
          // Closing an interrupted or errored upstream iterator can throw;
          // never replace the original mapping error or early consumer exit.
        }
      }
    }
  } catch (err) {
    for (const ev of mapper.error(err)) yield ev;
    return;
  }

  for (const ev of mapper.finish({ result: finalResult })) {
    yield ev;
  }
}
