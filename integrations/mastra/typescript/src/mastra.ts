import type {
  ActivityDeltaEvent,
  ActivitySnapshotEvent,
  AgentCapabilities,
  AgentConfig,
  BaseEvent,
  Interrupt,
  Message,
  ReasoningEncryptedValueEvent,
  ReasoningStartEvent,
  ReasoningMessageStartEvent,
  ReasoningMessageContentEvent,
  ReasoningMessageEndEvent,
  ReasoningEndEvent,
  RunAgentInput,
  RunErrorEvent,
  RunFinishedEvent,
  RunFinishedOutcome,
  RunStartedEvent,
  StateDeltaEvent,
  StateSnapshotEvent,
  SubagentStartedEvent,
  TextMessageChunkEvent,
  ToolCallArgsEvent,
  ToolCallEndEvent,
  ToolCallResultEvent,
  ToolCallStartEvent,
} from "@ag-ui/client";
import { AbstractAgent, EventType, PROTOCOL_VERSION } from "@ag-ui/client";
import {
  TokenUsage,
  aggregateTokenUsage,
  tokenUsageFromAiSdkUsage,
} from "@ag-ui/core";
import type { Agent as LocalMastraAgent } from "@mastra/core/agent";
import {
  MASTRA_RESOURCE_ID_KEY,
  MASTRA_THREAD_ID_KEY,
  RequestContext,
} from "@mastra/core/request-context";
import { randomUUID } from "@ag-ui/client";
import jsonpatch from "fast-json-patch";
// Vendored synchronous copy of @ai-sdk/ui-utils' parsePartialJson, as Mastra did in
// https://github.com/mastra-ai/mastra/pull/27297. Fixes
// https://github.com/ag-ui-protocol/ag-ui/issues/3096 and
// https://github.com/ag-ui-protocol/ag-ui/issues/2874.
import { parsePartialJson } from "./utils/ai-sdk-v4";
import { Observable, type Subscriber } from "rxjs";
import type { MastraClient } from "@mastra/client-js";
import {
  convertAGUIMessagesToMastra,
  GetLocalAgentsOptions,
  getLocalAgents,
  getRemoteAgents,
  GetRemoteAgentsOptions,
  GetLocalAgentOptions,
  getLocalAgent,
  GetNetworkOptions,
  getNetwork,
} from "./utils";
import { planA2UIInjection, type A2UIInjectConfig } from "./a2ui-tool";
import {
  type ReasoningArtifact,
  canOwnReasoning,
  encodeReasoningArtifact,
  isEmptyReasoningArtifact,
  mergeReasoningArtifact,
  readReasoningArtifact,
  readReasoningSpanId,
} from "./encrypted-reasoning";
import {
  readModelOutput,
  toolErrorMessage,
  toolResultContent,
} from "./tool-results";
import {
  type DelegatedUsage,
  type DelegationScope,
  type EventSink,
  type LaneProcessor,
  type MastraSubagentToolResults,
  type MastraSubagentVisibility,
  type SubagentDirectory,
  type SubagentLane,
  type SubagentRunEnding,
  SubagentTracker,
  delegatedUsage,
  isDelegationTool,
  loadSubagentDirectory,
  modelIdentityOf,
  subagentAt,
  withoutSubagentMessages,
} from "./subagents";

export type {
  MastraSubagentToolResults,
  MastraSubagentVisibility,
} from "./subagents";
import {
  bridgeRunGuidanceContext,
  createMastraRunGuidanceProcessor,
  isMastraRunGuidanceProcessor,
  isMastraRunGuidanceEntry,
  mastraConfiguredInputProcessors,
  mastraRunGuidanceCapabilitiesPath,
  mastraRunGuidanceDeclaration,
  readsMastraRunGuidanceDeclaration,
  supportsMastraRunGuidance,
  type MastraRunGuidanceOptions,
} from "./run-guidance";
import { version as ADAPTER_VERSION } from "../package.json";

const { compare } = jsonpatch;

// Without the optional @mastra/client-js peer, MastraClient is unresolved and acts as `any`,
// so `agent` would accept anything: fall back to local agents. Not `0 extends 1 & T`:
// it misses unresolved imports (covered by __tests__/packed-peer-types.test.ts).
type RemoteMastraAgent = unknown extends MastraClient
  ? never
  : ReturnType<MastraClient["getAgent"]>;

/**
 * AG-UI `activityType` used for Mastra Background Tasks. Background work
 * (a tool with `background: { enabled: true }`) runs out-of-band while the
 * agent conversation continues; the bridge surfaces its lifecycle as AG-UI
 * ACTIVITY_SNAPSHOT / ACTIVITY_DELTA events so the UI can render it distinctly
 * from normal streamed responses. Renderers register against this string via
 * CopilotKit's `renderActivityMessages` prop.
 *
 * The activity `content` shape (one activity per Mastra task; `messageId` is
 * the Mastra `taskId`):
 *
 *   {
 *     taskId: string;        // Mastra background task id (== activity messageId)
 *     toolName: string;      // the backgrounded tool
 *     toolCallId: string;    // originating tool call
 *     status: "started" | "running" | "suspended" | "resumed"
 *           | "completed" | "failed" | "cancelled";
 *     args?: Record<string, unknown>;  // tool args, once running
 *     outputs: unknown[];    // streamed tool-output chunks, appended in order
 *     elapsedMs?: number;    // wall-clock since dispatch, ticked by progress
 *     result?: unknown;      // final result on completion
 *     error?: string;        // message on failure
 *     suspendPayload?: unknown; // data passed to suspend(), when suspended
 *     startedAt?: string;    // ISO timestamp
 *     completedAt?: string;  // ISO timestamp
 *   }
 *
 * This shape is a sensible default proposed by the AG-UI bridge; it is intended
 * to be co-designed with Mastra (see OSS-93) and may evolve.
 */
export const MASTRA_BACKGROUND_TASK_ACTIVITY_TYPE = "mastra-background-task";

/**
 * Tool name(s) Mastra uses for the built-in working-memory update tool. When an
 * agent has working memory enabled, Mastra injects this tool; the model calls
 * it mid-run with the new working-memory content. The bridge maps those calls
 * to AG-UI STATE_DELTA (see createChunkProcessor). Mastra registers it under
 * the key `updateWorkingMemory` (the name that appears on the stream chunk;
 * `UPDATE_WORKING_MEMORY_TOOL_NAME` in @mastra/core) with tool id
 * `update-working-memory` — match both so the mapping is robust to either.
 */
const WORKING_MEMORY_TOOL_NAMES = new Set([
  "updateWorkingMemory",
  "update-working-memory",
]);

// Chunk types the chunk processor handles without emitting anything.
const SILENT_CHUNK_TYPES = new Set([
  "text-start",
  "text-end",
  "tool-output",
  "tool-call-resumed",
  "abort",
]);

// Observational Memory chunk types surfaced as activity (see handleOmChunk);
// every other data-om-* chunk is swallowed.
const SURFACED_OM_CHUNK_TYPES = new Set([
  "data-om-observation-start",
  "data-om-buffering-start",
  "data-om-observation-end",
  "data-om-buffering-end",
  "data-om-observation-failed",
  "data-om-buffering-failed",
  "data-om-activation",
]);

// Chunk types that can carry the turn's native message id.
const MESSAGE_ID_CHUNK_TYPES = new Set([
  "start",
  "step-start",
  "step-finish",
  "finish",
]);

// Chunk types that end the turn or the stream. Output held for a native id
// that has not arrived by then goes out ahead of them under the run's own id.
const TURN_ENDING_CHUNK_TYPES = new Set([
  "finish",
  "error",
  "tool-call-suspended",
  "tool-call-approval",
]);

// Output chunks held behind a resumed tool call while the stream has not yet
// announced its message id. Mastra announces it at the end of the first step,
// so this only fills when that step streams a long answer first. Past it the
// held output goes out under the run's own id, so a stream that never
// announces one neither grows memory without bound nor holds output back
// for the rest of the turn.
const MAX_DEFERRED_CHUNKS = 1000;

/**
 * Deep-merges a working-memory update onto the existing state, mirroring
 * @mastra/core's `deepMergeWorkingMemory` (the semantics schema/json working
 * memory applies to partial updates): nested objects recurse, arrays are
 * replaced wholesale, an explicit `null` deletes the key, scalars overwrite.
 * Replicated here so the bridge can compute the post-update state — and thus an
 * accurate RFC-6902 delta — synchronously, without a mid-stream memory re-read.
 */
function deepMergeWorkingMemory(
  existing: Record<string, any> | undefined,
  update: Record<string, any>,
): Record<string, any> {
  if (
    !update ||
    typeof update !== "object" ||
    Object.keys(update).length === 0
  ) {
    return existing && typeof existing === "object" ? { ...existing } : {};
  }
  if (!existing || typeof existing !== "object") {
    return update;
  }
  const result: Record<string, any> = { ...existing };
  for (const key of Object.keys(update)) {
    const updateValue = update[key];
    const existingValue = result[key];
    if (updateValue === null) {
      delete result[key];
    } else if (Array.isArray(updateValue)) {
      result[key] = updateValue;
    } else if (
      typeof updateValue === "object" &&
      updateValue !== null &&
      typeof existingValue === "object" &&
      existingValue !== null &&
      !Array.isArray(existingValue)
    ) {
      result[key] = deepMergeWorkingMemory(existingValue, updateValue);
    } else {
      result[key] = updateValue;
    }
  }
  return result;
}

/**
 * Parses the `memory` argument of an `updateWorkingMemory` tool call into a
 * plain object suitable for structured state diffing. The arg is a JSON string
 * for schema/json working memory (the state-rendering case). Returns `undefined`
 * for markdown-template working memory (non-JSON string) or any non-object
 * payload — the caller then skips STATE_DELTA and relies on the run-end
 * STATE_SNAPSHOT.
 */
function parseWorkingMemoryUpdate(
  args: Record<string, any> | undefined,
): Record<string, any> | undefined {
  const raw = args?.memory ?? args;
  let value: unknown = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return undefined;
    }
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, any>;
  }
  return undefined;
}

/**
 * Best-effort parse of the PARTIAL, still-streaming raw tool-input text of an
 * `updateWorkingMemory` call — the accumulated `tool-call-delta` fragments, e.g.
 * `{"memory":"{\"recipe\":{\"title\":\"Sp`. Uses `parsePartialJson` (repairs
 * truncated JSON) twice: once for the outer `{ memory }` envelope, then for the
 * inner `memory` payload (a nested JSON string for schema/json working memory).
 * Returns the parseable prefix as an object so the bridge can emit an
 * incremental STATE_DELTA as the model writes the update; `undefined` while the
 * text is not yet a usable object (or is markdown-template working memory).
 */
function parseStreamingWorkingMemoryUpdate(
  argsText: string,
): Record<string, any> | undefined {
  if (!argsText) return undefined;
  const outer = parsePartialJson(argsText);
  const outerVal = outer.value;
  if (!outerVal || typeof outerVal !== "object" || Array.isArray(outerVal)) {
    return undefined;
  }
  const mem = (outerVal as Record<string, any>).memory;
  if (mem == null) return undefined;
  if (typeof mem === "object" && !Array.isArray(mem)) {
    return mem as Record<string, any>;
  }
  if (typeof mem === "string") {
    const inner = parsePartialJson(mem);
    const innerVal = inner.value;
    if (innerVal && typeof innerVal === "object" && !Array.isArray(innerVal)) {
      return innerVal as Record<string, any>;
    }
  }
  return undefined;
}

// Shape of a remote resume response. Newer @mastra/client-js exposes
// `resumeStream` on the remote Agent resource; it returns a Response augmented
// with `processDataStream`, the same callback-based stream the remote
// `.stream()` path consumes. The Agent resource of @mastra/client-js 1.0.0, the
// peer floor, has no `resumeStream`, so it is typed structurally and probed at
// runtime before use.
type RemoteResumeResponse = {
  processDataStream?: (args: {
    onChunk: (chunk: any) => void | Promise<void>;
  }) => Promise<void>;
};

interface RemoteResumableAgent {
  resumeStream(
    resumeData: unknown,
    options: Record<string, unknown>,
  ): Promise<RemoteResumeResponse | null | undefined>;
}

// A tool paused by Mastra's approval gate (`requireApproval` on the tool,
// `requireToolApproval` on the agent) streams `tool-call-approval` rather than
// `tool-call-suspended`, and only Mastra's approve / decline can complete it.
// The Interrupt's `metadata.mastra` carries this `type`; its id carries the
// prefix, since a ResumeEntry round-trips nothing but the id.
const TOOL_APPROVAL_TYPE = "mastra_tool_approval";
const TOOL_APPROVAL_ID_PREFIX = "mastra-approval::";
const REUSED_ID_PREFIX = "mastra-reused::";

/** Reads the `[providerId, publicId]` pairs RunLifecycle.suspend encoded. */
function parseReusedIds(encoded: string): Map<string, string> | undefined {
  try {
    const pairs: unknown = JSON.parse(decodeURIComponent(encoded));
    const valid =
      Array.isArray(pairs) &&
      pairs.every(
        (pair) =>
          Array.isArray(pair) &&
          pair.length === 2 &&
          pair.every((id) => typeof id === "string" && id.length > 0),
      );
    return valid ? new Map(pairs as [string, string][]) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Reads a tool approval answer: `true` or `{ approved: true }` approves,
 * `{ approved: false }` declines. Anything else returns `undefined`, which is
 * not an answer, so the run fails and the approval stays pending.
 */
function parseApprovalAnswer(resume: unknown): boolean | undefined {
  if (resume === true) return true;
  if (resume && typeof resume === "object") {
    const approved = (resume as { approved?: unknown }).approved;
    if (typeof approved === "boolean") return approved;
  }
  return undefined;
}

function describeResumeValue(value: unknown): string {
  if (value === undefined) return "no payload";
  try {
    const json = JSON.stringify(value);
    return json.length > 80 ? `${json.slice(0, 80)}...` : json;
  } catch {
    return typeof value;
  }
}

/**
 * What a run was asked to do about a suspended tool call, decoded from its
 * resume entry. `declined` comes from the entry's status, never from the
 * payload value, so a resolved entry with no payload still resumes an ordinary
 * suspend. An approval also accepts `{ approved: false }` as a decline and
 * rejects any other payload.
 */
interface ResumeDirective {
  /** The AG-UI ids of the run's open calls that differ from Mastra's. */
  publicIds: Map<string, string>;
  interruptId: string;
  toolCallId: string;
  /** The id Mastra keys the suspended snapshot by. */
  snapshotRunId: string;
  /** The single pause of the call; absent from ids of older versions. */
  pauseId?: string;
  approval: boolean;
  declined: boolean;
  resumeData: unknown;
}

/** Whether a run is paused where a directive says, elsewhere, or not at all. */
type PauseState = "pending" | "other" | "none";

/** A resume request the adapter rejects before touching the Mastra snapshot. */
class ResumeRequestError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = "ResumeRequestError";
  }
}

/** The paused call of a run, and the thread and resource the run belongs to. */
interface PausedCall {
  toolCallId: string;
  pauseId?: string;
  threadId: string;
  resourceId: string;
}

/**
 * The paused call per Mastra run id, for local agents that are not registered
 * on a Mastra instance. Mastra keeps their snapshots in a private in-memory
 * store the adapter cannot read, which lives as long as the agent does.
 */
const unregisteredPausedCalls = new WeakMap<object, Map<string, PausedCall>>();

/**
 * The request context key a local run stores its pause id under. Mastra writes
 * the request context into the snapshot, and a run reports at most one pause.
 */
const PAUSE_ID_KEY = "ag-ui:pauseId";
const PAUSE_ID_SUFFIX =
  /^([^]+)::([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;

/** The thread and resource a snapshot names, when they can be read. */
type StoredOwner = { threadId?: string; resourceId?: string } | undefined;

/** Where each type of agent stores a paused run, and the run's owner in it. */
const PAUSED_RUN_SNAPSHOTS: ReadonlyArray<{
  workflowName: string;
  ownerOf: (context: Record<string, any>) => StoredOwner;
}> = [
  {
    workflowName: "agentic-loop",
    ownerOf: (context) =>
      Object.values(context).find(
        (step) =>
          step?.status === "suspended" && step.suspendPayload?.__streamState,
      )?.suspendPayload.__streamState.messageList?.memoryInfo,
  },
  {
    // A durable agent. Its owner is part of the workflow's input.
    workflowName: "durable-agentic-loop",
    ownerOf: (context) => context.input?.messageListState?.memoryInfo,
  },
];

/**
 * The runs being resumed in this process, per Mastra storage. A run maps to
 * null while it is resumed, then for a moment to the pause that was answered,
 * until its next snapshot has landed.
 */
const heldRuns = new WeakMap<object, Map<string, string | null>>();

/** Releases a held run. `answered` when the resumed run reached its end. */
type ReleaseRun = (answered: boolean) => void;

/** Holds a run for one answer; undefined when it is already taken. */
function holdRun(
  store: object,
  runId: string,
  pause: string,
): ReleaseRun | undefined {
  const runs = heldRuns.get(store) ?? new Map<string, string | null>();
  heldRuns.set(store, runs);
  const previous = runs.get(runId);
  if (previous === null || previous === pause) return undefined;
  runs.set(runId, null);
  let released = false;
  return (answered) => {
    if (released) return;
    released = true;
    if (answered) {
      runs.set(runId, pause);
      const timer = setTimeout(() => {
        if (runs.get(runId) === pause) runs.delete(runId);
      }, SNAPSHOT_WAIT_MS);
      (timer as { unref?: () => void }).unref?.();
    } else if (previous === undefined) {
      runs.delete(runId);
    } else {
      runs.set(runId, previous);
    }
  };
}

/** What the adapter uses of Mastra's output to see a resumed run end. */
interface ResumedOutput {
  fullStream: AsyncIterable<unknown>;
  finishReason?: PromiseLike<unknown>;
  /** Internal to Mastra, and missing in older versions. */
  _waitUntilFinished?: () => Promise<void>;
}

/** Settles once a resumed run has ended, also when its client left early. */
async function resumedRunEnd(output: ResumedOutput): Promise<void> {
  try {
    for await (const _ of output.fullStream);
  } catch {
    // Already reported, or stopped on purpose.
  }
  // With `untilIdle` a stop closes `fullStream` while a tool may still run.
  try {
    await (output._waitUntilFinished?.() ?? output.finishReason);
  } catch {
    // The run ended without a finish reason.
  }
}

/** The result of a declined call when Mastra gives no reason, as in Mastra. */
const DEFAULT_DECLINE_MESSAGE = "Tool call was not approved by the user";

/** How long a snapshot may take to land after its stream ended, as in Mastra. */
const SNAPSHOT_WAIT_MS = 2000;
/** The first pause between two looks, and the longest one after backing off. */
const SNAPSHOT_POLL_MS = 25;
const SNAPSHOT_MAX_POLL_MS = 250;

/**
 * The events of one run, as they go out. It records what the run has opened so
 * that an ending can close it first (a RUN_FINISHED with anything still open
 * is rejected by consumers), and which tool calls went unanswered.
 */
class RunLifecycle implements EventSink {
  private readonly openReasoningMessages = new Set<string>();
  private readonly openReasoningSpans = new Set<string>();
  private readonly openToolCalls = new Set<string>();
  /**
   * Every tool call the agent itself started, by id, in the order it started
   * them. A sub-agent's calls (attributed events) are its own: they are
   * answered when its invocation ends and are never pending for the client.
   */
  private readonly startedToolCalls = new Map<string, string>();
  private readonly answeredToolCalls = new Set<string>();
  private readonly publicIds = new Map<string, string>();
  /** Ids the client's history already holds a result for. */
  private readonly reservedIds = new Set<string>();
  /** The message each started call belongs to, as the client sees it. */
  private readonly toolCallParents = new Map<string, string>();
  /** The run's sub-agent invocations (`subagentVisibility: "attributed"`). */
  private subagents?: SubagentTracker;
  /** Whether the run has emitted its RUN_FINISHED or RUN_ERROR. */
  ended = false;
  /**
   * Closes the stream's open reasoning message with its provider artefact,
   * which only the stream callbacks hold (see makeStreamCallbacks).
   */
  private closeReasoning?: () => void;

  constructor(private readonly subscriber: Subscriber<BaseEvent>) {}

  setReasoningCloser(close: () => void): void {
    this.closeReasoning = close;
  }

  attachSubagents(tracker: SubagentTracker | undefined): void {
    this.subagents = tracker;
  }

  /** The message this run put `toolCallId` under, if it started it. */
  parentMessageOf(toolCallId: string): string | undefined {
    return this.toolCallParents.get(this.publicId(toolCallId));
  }

  restoreCalls(publicIds: Map<string, string>): void {
    for (const [providerId, publicId] of publicIds) {
      this.publicIds.set(providerId, publicId);
    }
  }

  reserveAnswered(messages: Message[], pausedToolCallId?: string): void {
    for (const message of messages) {
      if (message.role === "tool") this.reservedIds.add(message.toolCallId);
    }
    // A client may answer the paused call itself before resuming it.
    if (pausedToolCallId) {
      this.reservedIds.delete(this.publicId(pausedToolCallId));
    }
  }

  publicId(providerId: string): string {
    return this.publicIds.get(providerId) ?? providerId;
  }

  private startCall(providerId: string): string {
    const id = this.publicId(providerId);
    if (!this.answeredToolCalls.has(id) && !this.reservedIds.has(id)) return id;
    // Reopening an AG-UI ID would append to the old call, even for a different tool.
    const fresh = randomUUID();
    this.publicIds.set(providerId, fresh);
    return fresh;
  }

  suspend(interrupt: Interrupt): Interrupt {
    if (!interrupt.toolCallId) return interrupt;
    // A buffered call can pause before Mastra emits its start.
    const toolCallId = this.startCall(interrupt.toolCallId);
    // Calls open beside the paused one answer on the resumed run, and only the
    // interrupt id reaches it.
    const open = [...this.publicIds].filter(
      ([, publicId]) => !this.answeredToolCalls.has(publicId),
    );
    if (open.length === 0) return interrupt;
    const encoded = encodeURIComponent(JSON.stringify(open));
    return {
      ...interrupt,
      toolCallId,
      id: `${REUSED_ID_PREFIX}${encoded}::${interrupt.id}`,
    };
  }

  private publicEvent(event: BaseEvent): BaseEvent {
    switch (event.type) {
      case EventType.TOOL_CALL_START:
      case EventType.TOOL_CALL_ARGS:
      case EventType.TOOL_CALL_END:
      case EventType.TOOL_CALL_RESULT: {
        const call = event as
          | ToolCallStartEvent
          | ToolCallArgsEvent
          | ToolCallEndEvent
          | ToolCallResultEvent;
        const toolCallId =
          event.type === EventType.TOOL_CALL_START
            ? this.startCall(call.toolCallId)
            : this.publicId(call.toolCallId);
        return toolCallId === call.toolCallId
          ? event
          : ({ ...call, toolCallId } as BaseEvent);
      }
      case EventType.ACTIVITY_SNAPSHOT: {
        const task = event as ActivitySnapshotEvent;
        if (task.activityType !== MASTRA_BACKGROUND_TASK_ACTIVITY_TYPE)
          return event;
        const id = task.content.toolCallId;
        if (typeof id !== "string") return event;
        const key = task.subagentRunId ? `${task.subagentRunId}/${id}` : id;
        const toolCallId = this.publicIds.get(key);
        if (!toolCallId || this.answeredToolCalls.has(toolCallId)) return event;
        return {
          ...task,
          content: { ...task.content, toolCallId },
        } as ActivitySnapshotEvent;
      }
      case EventType.SUBAGENT_STARTED: {
        const start = event as SubagentStartedEvent;
        return start.parentToolCallId
          ? ({
              ...start,
              parentToolCallId: this.publicId(start.parentToolCallId),
            } as SubagentStartedEvent)
          : event;
      }
      default:
        return event;
    }
  }

  readonly next = (source: BaseEvent): void => {
    const event = this.publicEvent(source);
    switch (event.type) {
      case EventType.REASONING_START:
        this.openReasoningSpans.add((event as ReasoningStartEvent).messageId);
        break;
      case EventType.REASONING_END:
        this.openReasoningSpans.delete((event as ReasoningEndEvent).messageId);
        break;
      case EventType.REASONING_MESSAGE_START:
        this.openReasoningMessages.add(
          (event as ReasoningMessageStartEvent).messageId,
        );
        break;
      case EventType.REASONING_MESSAGE_END:
        this.openReasoningMessages.delete(
          (event as ReasoningMessageEndEvent).messageId,
        );
        break;
      case EventType.TOOL_CALL_START: {
        const { toolCallId, toolCallName, parentMessageId, subagentRunId } =
          event as ToolCallStartEvent;
        this.openToolCalls.add(toolCallId);
        if (parentMessageId !== undefined) {
          this.toolCallParents.set(toolCallId, parentMessageId);
        }
        if (
          subagentRunId === undefined &&
          !this.startedToolCalls.has(toolCallId)
        ) {
          this.startedToolCalls.set(toolCallId, toolCallName);
        }
        break;
      }
      case EventType.TOOL_CALL_END:
        this.openToolCalls.delete((event as ToolCallEndEvent).toolCallId);
        break;
      case EventType.TOOL_CALL_RESULT: {
        this.answeredToolCalls.add((event as ToolCallResultEvent).toolCallId);
        break;
      }
      case EventType.RUN_FINISHED:
      case EventType.RUN_ERROR:
        this.ended = true;
        break;
    }
    this.subscriber.next(event);
  };

  /**
   * Closes every reasoning message, reasoning span and tool call still open.
   * Sub-agent invocations still open go first, deepest first, each closing
   * what it opened and then ending as `ending` says the run ended.
   */
  closeOpen(ending: SubagentRunEnding): void {
    this.subagents?.closeAll(ending);
    // First, so open reasoning keeps its REASONING_ENCRYPTED_VALUE; the loops
    // below then find it closed.
    this.closeReasoning?.();
    for (const messageId of [...this.openReasoningMessages]) {
      this.next({
        type: EventType.REASONING_MESSAGE_END,
        messageId,
      } as ReasoningMessageEndEvent);
    }
    for (const messageId of [...this.openReasoningSpans]) {
      this.next({
        type: EventType.REASONING_END,
        messageId,
      } as ReasoningEndEvent);
    }
    for (const toolCallId of [...this.openToolCalls]) {
      this.next({
        type: EventType.TOOL_CALL_END,
        toolCallId,
      } as ToolCallEndEvent);
    }
  }

  /**
   * Answers every call this run started and left unanswered that is not a
   * frontend tool named in `clientTools`: a server call with no result, a
   * backgrounded one. A consumer derives the pending calls from the stream as
   * every started call with no result, so one left open would be handed to the
   * application to answer. The A2UI render call is already answered when its
   * streamed render ends, so it is never swept here, even when `render_a2ui`
   * is an offered frontend tool.
   */
  answerOwnCalls(clientTools: Set<string>): void {
    for (const [toolCallId, toolName] of this.startedToolCalls) {
      if (this.answeredToolCalls.has(toolCallId)) continue;
      if (clientTools.has(toolName)) continue;
      this.next({
        type: EventType.TOOL_CALL_RESULT,
        toolCallId,
        content: NO_TOOL_RESULT,
        messageId: randomUUID(),
        role: "tool",
      } as ToolCallResultEvent);
    }
  }

  /**
   * Ends the sub-agent invocations still open of a run that is failing, so a
   * client never waits on one after the RUN_ERROR that follows.
   */
  failSubagents(message: string): void {
    this.subagents?.closeAll({ type: "failed", message });
  }

  /** The ids of the calls this run started and did not answer, in order. */
  unansweredCalls(): string[] {
    return [...this.startedToolCalls.keys()].filter(
      (toolCallId) => !this.answeredToolCalls.has(toolCallId),
    );
  }
}

/** What the bridge answers a call of its own with when the run gave it none. */
const NO_TOOL_RESULT = "The tool call ended without a result.";

/**
 * Walks `finish.payload.response.uiMessages` to pull the final assistant text
 * after Mastra's output processors have run.
 *
 * Returns `undefined` when:
 *   - `uiMessages` is absent (older Mastra, or a non-finish chunk),
 *   - no assistant message is present,
 *   - the assistant message contains no text parts (tool-only response),
 * so callers can fall back to the buffered raw text.
 *
 * Accepts both string content and array-of-parts content shapes (Mastra's
 * UIMessage tolerates either depending on how the agent assembled its
 * response).
 */
function extractLastAssistantText(uiMessages: unknown): string | undefined {
  if (!Array.isArray(uiMessages)) return undefined;
  for (let i = uiMessages.length - 1; i >= 0; i--) {
    const message = uiMessages[i];
    if (!message || (message as { role?: string }).role !== "assistant") {
      continue;
    }
    const content = (message as { content?: unknown }).content;
    if (typeof content === "string") {
      return content;
    }
    if (Array.isArray(content)) {
      const parts = content.filter(
        (part: any): part is { type: "text"; text: string } =>
          part?.type === "text" && typeof part.text === "string",
      );
      // No text parts means no processed text was supplied. An explicit empty
      // text part, however, must not restore content the processor removed.
      return parts.length ? parts.map((part) => part.text).join("") : undefined;
    }
    // Some UIMessage shapes expose pre-joined text via a `text` field.
    const text = (message as { text?: unknown }).text;
    if (typeof text === "string") return text;
    return undefined;
  }
  return undefined;
}

/**
 * AG-UI `activityType` used for Mastra Observational Memory (OM). OM is a
 * Mastra memory feature the developer enables on THEIR agent
 * (`new Memory({ options: { observationalMemory: true } })`). When enabled,
 * Mastra runs Observer/Reflector agents out of band that read the conversation,
 * compress it into observations, and activate them into the context window. OM
 * surfaces this background work on the agent's `fullStream` as typed
 * `data-om-*` chunks (see `@mastra/core/channels/om` + the `@mastra/memory` OM
 * processor). The bridge maps the substantive lifecycle of those chunks to
 * AG-UI ACTIVITY_SNAPSHOT / ACTIVITY_DELTA events so the UI can render the
 * "agent is observing / reflecting / compressing memory" activity distinctly
 * from the streamed response. Renderers register against this string via
 * CopilotKit's `renderActivityMessages` prop.
 *
 * Surfacing is OPT-IN per agent (`MastraAgentConfig.observationalMemory`,
 * default OFF) — OM is the developer's own opt-in, so the bridge does not
 * announce it unless asked. With the toggle OFF the `data-om-*` chunks are
 * swallowed silently (they carry no assistant output), so an OM-enabled agent
 * still streams cleanly through the bridge and emits no activity.
 *
 * The activity `content` shape (one activity per OM cycle; `messageId` is the
 * Mastra `cycleId`). In the async path the buffering cycle and its activation
 * share one `cycleId`, so they advance a single activity
 * running -> completed -> activated:
 *
 *   {
 *     cycleId: string;        // Mastra OM cycle id (== activity messageId)
 *     operationType: "observation" | "reflection";
 *     phase: "observation" | "buffering" | "activation";
 *     status: "running" | "completed" | "failed" | "activated";
 *     threadId?: string;
 *     recordId?: string;
 *     observations?: string;  // the observation/reflection summary text
 *     currentTask?: string;       // task the Observer extracted
 *     suggestedResponse?: string; // suggestion the Observer extracted
 *     tokensToObserve?: number;   // observation/buffering: tokens in this batch
 *     tokensObserved?: number;    // observation: tokens observed
 *     bufferedTokens?: number;    // buffering: resulting tokens after compress
 *     observationTokens?: number; // resulting observation tokens
 *     tokensActivated?: number;   // activation: message tokens activated
 *     chunksActivated?: number;   // activation: buffered chunks activated
 *     messagesActivated?: number; // activation: messages observed via activation
 *     generationCount?: number;   // activation: reflection generation count
 *     triggeredBy?: "threshold" | "ttl" | "provider_change";
 *     durationMs?: number;
 *     startedAt?: string;     // ISO timestamp
 *     completedAt?: string;   // ISO timestamp
 *     error?: string;         // message on failure
 *   }
 *
 * This shape is a sensible default proposed by the AG-UI bridge; it mirrors the
 * background-task activity shape and may evolve alongside Mastra's OM data
 * parts (see OSS-92).
 */
export const MASTRA_OBSERVATIONAL_MEMORY_ACTIVITY_TYPE =
  "mastra-observational-memory";

/**
 * Mastra tracing options threaded into the underlying `agent.stream(...)` /
 * `agent.resumeStream(...)` call. Typed structurally (not against
 * `@mastra/core`) so the bridge compiles on any supported core in the peer
 * range — cores predating observability v-next simply ignore an unknown
 * `tracingOptions` key. Mirrors Mastra's `TracingOptions`:
 *   - `traceId`: a caller-chosen trace id to anchor the run under (lets a client
 *     self-assign a trace it already knows, e.g. to attach feedback later).
 *   - `metadata`: arbitrary key/values attached to the run's root trace span.
 */
export interface MastraTracingOptions {
  traceId?: string;
  metadata?: Record<string, unknown>;
}

export interface MastraAgentConfig extends AgentConfig {
  agent: LocalMastraAgent | RemoteMastraAgent;
  resourceId?: string;
  requestContext?: RequestContext;
  /**
   * Run guidance is enabled by default. Pass false to disable the local
   * receiver or remote capability discovery.
   */
  runGuidance?: false | MastraRunGuidanceOptions;
  /**
   * Forward Mastra tracing options into the run's `agent.stream(...)` (and the
   * resume path). Chiefly lets a caller inject a self-chosen `traceId` so the
   * Mastra execution trace is anchored to an id the client already knows,
   * enabling trace-centric feedback/scores (`createFeedback({ traceId })`).
   *
   * NOT per-run: this config (and any `traceId` in it) is stored once on the
   * agent instance and reused verbatim for EVERY run of that instance. So a
   * config-level `tracingOptions.traceId` is applied to every run, not to a
   * single run, meaning a caller who sets a fixed `traceId` here and reuses one
   * `MastraAgent` across many runs collapses all those runs onto a single trace.
   * Callers who want a distinct traceId per run should construct a fresh agent
   * per run (the `registerCopilotKit` / `getLocalAgents` path already does this,
   * since agents are constructed inside the per-request route handler).
   *
   * The OUTBOUND execution traceId surfaced on `RUN_FINISHED.result` IS per-run:
   * when no inbound `traceId` is set, Mastra generates one for that run, which
   * the bridge surfaces back to the client (see {@link makeRunFinishedEvent}).
   * Inert on cores that predate Mastra observability v-next.
   */
  tracingOptions?: MastraTracingOptions;
  /**
   * Opt into Mastra's `untilIdle` run mode (local agents only). When set, the
   * bridge passes `untilIdle` to `agent.stream(...)`, which subscribes to the
   * background-task manager for the run's memory scope and pipes the task
   * lifecycle chunks (`background-task-running` / `-output` / `-completed` /
   * `-failed` / …) into the SAME `fullStream`, re-entering the agentic loop so
   * the model reacts to the result in the same run. Without it, only
   * `background-task-started` reaches the run stream and completion is
   * delivered out of band. Requires a configured storage backend + a memory
   * scope (Mastra falls through to the default stream otherwise). `true` uses
   * Mastra's default idle timeout; pass `{ maxIdleMs }` to override.
   *
   * CAVEAT (verified against @mastra/core 1.47.0): in practice only
   * `background-task-started` + `-running` reach the piped stream;
   * `background-task-completed` does NOT arrive, so the run idles out without a
   * completion and the activity stays "running". Treat this as the forward-
   * looking hook for when Mastra delivers terminal lifecycle on the stream;
   * leave it OFF until then (its only effect today is an idle hold with no
   * completion payload).
   */
  untilIdle?: boolean | { maxIdleMs?: number };
  /**
   * Also open the tool-call family live (TOOL_CALL_START / ARGS / END as the
   * args stream) for SERVER tools, not only for client generative-UI tools.
   *
   * Default **false** — today's behavior. A server tool's call is buffered in
   * `pendingToolCall` and flushed by the NEXT chunk, which for an ordinary
   * sequential tool is its own `tool-result`: the subscriber then receives
   * START / ARGS / END / RESULT in one flush after the tool has already
   * finished, so a long-running server tool paints no "running" step at all.
   * Turn this on when your UI renders tool activity and you want that step to
   * appear while the tool runs.
   *
   * The reason it is opt-in: a live-streamed call cannot be retracted. The
   * buffer is what lets a following `tool-call-suspended` /
   * `background-task-started` suppress the normal tool render, and a call that
   * already emitted TOOL_CALL_START can only be CLOSED (TOOL_CALL_END), not
   * un-emitted. Under this option those two paths therefore close the streamed
   * call instead of suppressing it, and the consumer sees a tool call with no
   * result of its own (the interrupt / activity carries the outcome, and the
   * activity retains the assembled tool arguments; a backgrounded call is
   * answered with a placeholder when the run ends). If your server tools
   * suspend or run as background tasks, leave this off.
   */
  streamServerToolCalls?: boolean;
  /**
   * A2UI auto-injection config (local agents). When the runtime/middleware
   * forwards `injectA2UITool`, the bridge injects a backend-owned `generate_a2ui`
   * tool (recovery + subagent) per run so the developer wires nothing — the
   * easy-devex path. Set `injectA2UITool:false` here to force it off; set
   * `model`/`defaultCatalogId`/`guidelines`/`recovery` to customize. A `model` is
   * required for auto-inject unless one can be inferred from the wrapped agent.
   */
  a2ui?: A2UIInjectConfig;
  /**
   * For REMOTE agents only: the `MastraClient` used to reach the agent. When
   * set, the bridge syncs `input.state` into the remote server's working memory
   * (via `client.updateWorkingMemory`) before streaming, so a client-side edit
   * to shared state reaches a remote agent the same way it does a local one.
   * Set by `getRemoteAgents`; unused for local agents (which sync through their
   * own `Memory` instance).
   */
  remoteClient?: MastraClient;
  /**
   * When the configured agent uses `outputProcessors` that rewrite assistant
   * text (e.g. character-voice transforms, redaction, format normalization),
   * the processor-modified text is available only on the `finish` /
   * `step-finish` chunk's `payload.response.uiMessages` — surfaced upstream in
   * https://github.com/mastra-ai/mastra/pull/11549 to expose processor output
   * through streaming.
   *
   * Set to `true` to buffer intermediate `text-delta` chunks and emit only the
   * processor-modified text extracted from that boundary's `uiMessages`. When a
   * boundary has no usable `uiMessages` (older Mastra, or processors that did
   * not modify text), the buffered raw text is emitted on the terminal `finish`
   * as a fallback so no text is ever dropped.
   *
   * Default: `false` (current behavior — text-delta chunks stream to the client
   * in real time, processor rewrites are not surfaced).
   *
   * Trade-off: enabling this loses real-time text streaming — the final
   * assistant text appears at once after the agent's last step. Required when
   * downstream consumers (e.g. CopilotKit chat UI) must render the
   * post-processor text rather than the raw LLM output.
   *
   * Tracking: https://github.com/ag-ui-protocol/ag-ui/issues/1726
   */
  useProcessedFinalText?: boolean;
  /**
   * Surface Mastra Observational Memory (OM) background work as AG-UI activity
   * events (activityType `mastra-observational-memory`). Default OFF.
   *
   * OM is the developer's own opt-in (enabled on their Mastra `Memory`), so the
   * bridge stays silent about it unless explicitly asked. When `true`, the
   * bridge maps the OM lifecycle chunks Mastra streams on `fullStream`
   * (`data-om-observation-*`, `data-om-buffering-*`, `data-om-activation`) to
   * ACTIVITY_SNAPSHOT / ACTIVITY_DELTA events. When `false`/unset, those chunks
   * are swallowed (no activity emitted) but the stream still flows cleanly.
   *
   * Note: this toggle does NOT enable OM — that is configured on the agent's
   * Memory. It only controls whether the bridge surfaces OM's activity.
   */
  observationalMemory?: boolean;
  /**
   * How a supervisor's delegated sub-agents (Mastra `agents` exposed to the
   * model as `agent-<key>` tools) reach the AG-UI stream.
   *
   * - `"hidden"` (default): today's behavior. The client sees the delegating
   *   tool call and its result; the sub-agent's own stream is dropped.
   * - `"attributed"`: each delegation becomes an AG-UI subagent invocation.
   *   `SUBAGENT_STARTED` (name, `parentToolCallId`, `parentMessageId`, and
   *   `parentSubagentRunId` when nested) precedes everything the sub-agent
   *   streams: its text, reasoning and tool calls (live, with their results),
   *   all tagged with its `subagentRunId`. `SUBAGENT_FINISHED` (or
   *   `SUBAGENT_ERROR`, with a `MASTRA_*` or `CANCELLED` code and never a stack
   *   trace) ends it before the delegating call's own result. Concurrent
   *   delegations stream side by side.
   *
   * `subagentRunId` is the delegating call's id, prefixed by its ancestors'
   * when nested (`D1/d9`), and the sub-agent's message and tool-call ids are
   * namespaced under it (`D1/<id>`). Messages attributed to a sub-agent are
   * never sent back to Mastra on a later turn. A sub-agent's text follows
   * `useProcessedFinalText` like the agent's own.
   *
   * `"attributed"` needs an AG-UI 1.0 client (`@ag-ui/client` >= 1.0,
   * CopilotKit >= 1.76). A sub-agent's `data-*` chunks, workflows used as
   * tools, and `agent.network()` are not attributed. In either visibility the
   * run's token usage includes its sub-agents' model calls.
   */
  subagentVisibility?: MastraSubagentVisibility;
  /**
   * With `subagentVisibility: "attributed"`, what a sub-agent's own tool
   * results carry: `"full"` (default) or `"omit"`, which sends each result
   * empty (a failed call keeps its error) to keep large results, such as rows
   * a sub-agent queried, off the wire. The delegation's own result, which the
   * supervisor's model reads, is never omitted.
   */
  subagentToolResults?: MastraSubagentToolResults;
}

/** What a drained stream reports once consumed, for its RUN_FINISHED. */
interface DrainedRunResult {
  traceId?: string;
  usage?: TokenUsage[];
  /** Mastra's finish reason for the run, when it reported one. */
  finishReason?: string;
}

interface MastraAgentStreamOptions {
  /**
   * Called when Mastra announces the persisted message id for the upcoming
   * step (the `start` / `step-start` chunk's `messageId`). The bridge adopts
   * this id for the assistant message it streams, so the id the client sees
   * equals the id Mastra stores. Without this the bridge would mint its own
   * id, and re-sent history on the next turn would not match storage, causing
   * Mastra to persist the assistant message again (duplicate history).
   */
  onMessageId?: (messageId: string) => void;
  onTextPart?: (text: string) => void;
  /**
   * Raw assistant text arrived but is being held for a later boundary
   * (`useProcessedFinalText`). Segment identity is decided from the state as it
   * is when the text arrives, not as it is when the text is finally released:
   * by then a tool call may have opened a boundary this text belongs before.
   */
  onTextBuffered?: () => void;
  /** `spanId` is the provider's reasoning span id (the chunk payload's `id`). */
  onReasoningStart?: (spanId?: string) => void;
  onReasoningPart?: (text: string, spanId?: string) => void;
  onReasoningEnd?: () => void;
  /** Provider artefacts (signature, redacted data, provider metadata) of the reasoning span `spanId`. */
  onReasoningArtifact?: (artifact: ReasoningArtifact, spanId?: string) => void;
  onFinishMessagePart?: () => void;
  /** Emit TOOL_CALL_START. Fired once per tool call, before any args. */
  onToolCallStart?: (streamPart: {
    toolCallId: string;
    toolName: string;
  }) => void;
  /**
   * Emit a TOOL_CALL_ARGS delta. The bridge streams these incrementally as
   * Mastra emits `tool-call-delta` chunks (raw JSON-text fragments), or emits
   * a single full-args delta for a buffered call (a server tool, or a call
   * that streamed no deltas).
   */
  onToolCallArgs?: (streamPart: {
    toolCallId: string;
    argsTextDelta: string;
  }) => void;
  /** Emit TOOL_CALL_END. Fired once per tool call, after all args. */
  onToolCallEnd?: (streamPart: { toolCallId: string }) => void;
  /**
   * A resumed tool call the client already holds under `parentMessageId`.
   * Nothing is emitted for the call itself; later text on that id is placed
   * after its result, as it is after a streamed call.
   */
  onToolCallInHistory?: (streamPart: {
    toolCallId: string;
    parentMessageId: string;
  }) => void;
  onToolResultPart?: (streamPart: {
    toolCallId: string;
    result: any;
    /** The tool's model output (`toModelOutput`), when Mastra stored one. */
    modelOutput?: unknown;
  }) => void;
  /** Answer a call whose own result will never reach it. */
  onToolCallDetached?: (streamPart: { toolCallId: string }) => void;
  onError: (error: Error) => void;
  /** Mastra reported the run stopped (an `abort` chunk). */
  onAbort?: () => void;
  /**
   * Terminate the drained run with RUN_FINISHED. `readResult` reads the Mastra
   * execution traceId (Mastra observability v-next), token usage and finish
   * reason off the consumed stream, so the bridge can surface them on
   * RUN_FINISHED (see makeRunFinishedEvent). It is read after the run's
   * outcome is settled, so a stop during the read keeps that outcome. traceId
   * is undefined on cores/streams that don't expose one.
   */
  onRunFinished?: (
    readResult?: () => Promise<DrainedRunResult>,
  ) => Promise<void>;
  onToolSuspended: (payload: {
    toolCallId: string;
    toolName: string;
    suspendPayload: any;
    args: Record<string, any>;
    resumeSchema: string;
    // The runId Mastra associated with the suspended run, taken from the
    // suspend chunk. Mastra keys the suspended workflow snapshot by this id —
    // which is NOT necessarily the AG-UI RunAgentInput.runId — so resume must
    // round-trip THIS value back to `resumeStream({ runId })`. Optional so the
    // bridge can fall back to the AG-UI runId when a chunk omits it.
    runId?: string;
    // "approval" for a `tool-call-approval` pause; absent for a plain suspend.
    kind?: "approval";
  }) => void;
  /**
   * Emit an ACTIVITY_SNAPSHOT for a background task (full initial content).
   * Called once per task, when the task starts.
   */
  onActivitySnapshot?: (snapshot: {
    messageId: string;
    activityType: string;
    content: Record<string, any>;
  }) => void;
  /**
   * Emit an ACTIVITY_DELTA for a background task (RFC 6902 JSON patch against
   * the prior snapshot/delta content). Called on each subsequent lifecycle
   * chunk (running, output, progress, completed, failed, cancelled, …).
   */
  onActivityDelta?: (delta: {
    messageId: string;
    activityType: string;
    patch: Array<Record<string, any>>;
  }) => void;
  /**
   * Emit a STATE_SNAPSHOT (full shared state). Emitted once per run as the FIRST
   * working-memory state event, to establish the base the client/runtime patch
   * against — the AG-UI runtime applies STATE_DELTA from an empty document at
   * run start, so a leading snapshot is required or the first delta's paths are
   * unresolvable. Subsequent changes ride STATE_DELTA.
   */
  onStateSnapshot?: (snapshot: Record<string, any>) => void;
  /**
   * Emit a STATE_DELTA (RFC 6902 JSON patch) when the agent updates its working
   * memory mid-run. Emitted for every working-memory change AFTER the initial
   * snapshot, with the patch from the previously-known state to the post-update
   * state, so shared state renders live as it changes (the run-end
   * STATE_SNAPSHOT still follows).
   */
  onStateDelta?: (delta: Array<Record<string, any>>) => void;
  /**
   * The delegations this stream can make, when sub-agents are attributed
   * (see MastraAgentConfig.subagentVisibility). Absent, delegated output is
   * dropped.
   */
  delegations?: DelegationScope;
  /**
   * A delegated sub-agent run's usage, from the `finish` Mastra forwards in
   * the delegating call's output, in either visibility (the run's usage
   * includes its sub-agents'). Called by the run's own stream only.
   */
  onDelegatedUsage?: (usage: DelegatedUsage) => void;
}

export class MastraAgent extends AbstractAgent {
  /**
   * Backend agent id captured from `config.agentId`, read only by remote paths
   * so a runtime-assigned public alias does not change the backend target.
   * Unset (or empty) means remote paths fall back to the public `agentId`.
   */
  private readonly nativeAgentId?: string;
  private readonly runGuidance?: false | MastraRunGuidanceOptions;
  agent: LocalMastraAgent | RemoteMastraAgent;
  resourceId?: string;
  requestContext?: RequestContext;
  untilIdle?: boolean | { maxIdleMs?: number };
  observationalMemory?: boolean;
  tracingOptions?: MastraTracingOptions;
  public headers?: Record<string, string>;
  /** See MastraAgentConfig.streamServerToolCalls. Default false. */
  streamServerToolCalls: boolean;
  /** See MastraAgentConfig.a2ui — A2UI auto-injection config. */
  a2ui?: A2UIInjectConfig;
  /** See MastraAgentConfig.remoteClient. Set for remote agents only. */
  remoteClient?: MastraClient;
  /** See MastraAgentConfig.useProcessedFinalText. Default false. */
  useProcessedFinalText: boolean;
  /** See MastraAgentConfig.subagentVisibility. Default "hidden". */
  subagentVisibility: MastraSubagentVisibility;
  /** See MastraAgentConfig.subagentToolResults. Default "full". */
  subagentToolResults: MastraSubagentToolResults;

  /**
   * Abort controllers for the currently in-flight runs — one per active
   * subscription, so overlapping subscriptions on the same MastraAgent each
   * get their own cancellation channel and none can orphan another's.
   *
   * Each controller is created in {@link run}, forwarded into Mastra as
   * `abortSignal` for LOCAL agents (see {@link streamMastraAgent}), used to
   * short-circuit the chunk-consumption loops for both local and remote, and
   * fired from that subscription's Observable teardown so unsubscribing
   * actually stops generation instead of billing the run to completion.
   * {@link abortRun} fires all of them.
   */
  private readonly abortControllers = new Set<AbortController>();

  /**
   * Suffix appended to a turn's base (Mastra-stored) messageId to key the
   * SEPARATE AG-UI message that carries assistant text streamed AFTER a tool
   * call in the same turn. See {@link continuationMessageId} and the ordering
   * note in {@link makeStreamCallbacks}.
   */
  private static readonly ASSISTANT_TEXT_CONTINUATION_SUFFIX = "-agui-text";

  /**
   * Matches any id produced by {@link continuationMessageId}, capturing the base
   * id it was derived from. Used by `selectNewMessages` to recognise the whole
   * continuation family of a stored turn without knowing how many segments the
   * turn had.
   */
  private static readonly CONTINUATION_ID_PATTERN = new RegExp(
    `^(.+)${MastraAgent.ASSISTANT_TEXT_CONTINUATION_SUFFIX}(?:-\\d+)?$`,
  );

  /**
   * Deterministic id for the `index`-th "trailing text" continuation message
   * split off a turn whose tool call already rendered under `baseId`. A turn can
   * alternate text -> tool -> text more than once, so each contiguous run of
   * text after a tool call gets its own index and therefore its own AG-UI
   * message (reusing one id makes the client append later segments onto the
   * message at its original index — run-on text above the cards it followed).
   *
   * Index 1 is the bare suffix, so single-boundary turns keep the exact id they
   * had before. Deterministic (a pure function of the stored turn id and the
   * segment index) so re-sent history dedups: `selectNewMessages` recognises the
   * whole family from each stored id and filters the continuation messages out,
   * so split text is never re-forwarded (and duplicated) on later turns.
   */
  private static continuationMessageId(baseId: string, index = 1): string {
    const suffix = MastraAgent.ASSISTANT_TEXT_CONTINUATION_SUFFIX;
    return index <= 1 ? `${baseId}${suffix}` : `${baseId}${suffix}-${index}`;
  }

  /**
   * The base id a continuation id was derived from, or null if `id` is not a
   * continuation id at all. Callers must still check the result against the ids
   * Mastra actually stored — the suffix shape alone does not make an id ours.
   */
  private static continuationBaseId(id: string): string | null {
    return MastraAgent.CONTINUATION_ID_PATTERN.exec(id)?.[1] ?? null;
  }

  constructor(private config: MastraAgentConfig) {
    const {
      agent,
      resourceId,
      requestContext,
      runGuidance,
      untilIdle,
      tracingOptions,
      streamServerToolCalls,
      a2ui,
      remoteClient,
      useProcessedFinalText,
      observationalMemory,
      subagentVisibility,
      subagentToolResults,
      ...rest
    } = config;
    super(rest);
    this.subagentVisibility = subagentVisibility ?? "hidden";
    this.subagentToolResults = subagentToolResults ?? "full";
    this.nativeAgentId = config.agentId || undefined;
    this.streamServerToolCalls = streamServerToolCalls ?? false;
    this.agent = agent;
    this.resourceId = resourceId;
    this.requestContext = requestContext ?? new RequestContext();
    this.runGuidance = runGuidance;
    this.untilIdle = untilIdle;
    this.a2ui = a2ui;
    this.remoteClient = remoteClient;
    this.useProcessedFinalText = useProcessedFinalText ?? false;
    this.observationalMemory = observationalMemory;
    this.tracingOptions = tracingOptions;
  }

  public clone(): MastraAgent {
    const cloned = this.constructClone({
      ...this.config,
      agentId: this.nativeAgentId,
    });
    // Constructed with the native id for backend calls; keep the public alias.
    cloned.agentId = this.agentId;
    if (this.headers) {
      cloned.headers = { ...this.headers };
    }
    // A freshly constructed agent has none of the middlewares registered with
    // use(), which super.clone() would have carried. CopilotKit serves every
    // request from a clone, so without this a middleware attached to the
    // registered agent never runs at all.
    cloned.middlewares = [...this.middlewares];
    return cloned;
  }

  /**
   * Override to return a fresh subclass instance with its required arguments
   * and any subclass state that should survive cloning. By default, keep the
   * base agent so existing subclasses need no particular constructor shape.
   * {@link clone} then copies the public alias, headers and middleware list.
   */
  protected constructClone(config: MastraAgentConfig): MastraAgent {
    return new MastraAgent(config);
  }

  private async runGuidanceInputProcessors(
    agent: LocalMastraAgent,
    requestContext: RequestContext,
    inputContext: RunAgentInput["context"],
  ): Promise<
    Awaited<ReturnType<typeof mastraConfiguredInputProcessors>> | undefined
  > {
    if (
      this.runGuidance === false ||
      !inputContext.some(isMastraRunGuidanceEntry) ||
      !supportsMastraRunGuidance(agent)
    )
      return;
    const processors = await mastraConfiguredInputProcessors(
      agent,
      requestContext,
    );
    const trusted = this.runGuidance?.trusted === true;
    return [
      createMastraRunGuidanceProcessor(() => ({
        context: inputContext,
        trusted,
      })),
      ...processors.filter(
        (processor) => !isMastraRunGuidanceProcessor(processor),
      ),
    ];
  }

  run(input: RunAgentInput): Observable<BaseEvent> {
    // Fallback id used only until Mastra announces the persisted message id on
    // the start / step-start chunk (see onMessageId). Adopting Mastra's id
    // keeps the streamed assistant id equal to the stored id so re-sent history
    // dedupes instead of duplicating. Streams that omit the start messageId
    // (it is optional on Mastra's step-start payload) keep using this fallback
    // (and the rotation below).
    let messageId = randomUUID();

    // The tool suspend this run reports (at most one, see onToolSuspended),
    // mapped to an AG-UI Interrupt. The terminating RUN_FINISHED carries it as
    // its interrupt outcome (see makeRunFinishedEvent).
    const pendingInterrupts: Interrupt[] = [];

    return new Observable<BaseEvent>((subscriber) => {
      const inputContext = input.context ?? [];
      const localAgent = this.isLocalMastraAgent(this.agent)
        ? this.agent
        : undefined;
      const usesPackagedGuidance =
        this.runGuidance !== false &&
        localAgent !== undefined &&
        inputContext.some(isMastraRunGuidanceEntry) &&
        supportsMastraRunGuidance(localAgent);
      // A run and its continuation carry their own snapshot. Preserve
      // server-provided context keys in a copy for each subscription.
      const requestContext = new RequestContext(this.requestContext?.entries());
      const aguiContext = {
        context: usesPackagedGuidance
          ? inputContext.filter((entry) => !isMastraRunGuidanceEntry(entry))
          : inputContext,
      };
      if (localAgent) {
        // An installed native processor must not inherit an enclosing native
        // request's authority or snapshot on an in-process bridge run.
        Object.defineProperty(aguiContext, bridgeRunGuidanceContext, {
          value: true,
        });
      }
      requestContext.set("ag-ui", aguiContext);
      const pauseId = localAgent ? randomUUID() : undefined;
      if (pauseId) requestContext.set(PAUSE_ID_KEY, pauseId);
      // Set while this run resumes a paused one.
      let releaseRun: ReleaseRun | undefined;
      let resumedResponse: ResumedOutput | undefined;

      // Cancellation channel for THIS subscription. The teardown below fires it
      // so unsubscribing (or abortRun()) propagates into the Mastra stream.
      const abortController = new AbortController();
      this.abortControllers.add(abortController);

      // Every event goes out through the lifecycle, which tracks what the run
      // has opened so that any ending can close it first.
      const lifecycle = new RunLifecycle(subscriber);

      // The run's sub-agent invocations, when they are attributed. The
      // lifecycle closes them before anything else when the run ends.
      const subagents =
        this.subagentVisibility === "attributed"
          ? new SubagentTracker({
              emit: lifecycle.next,
              // A resumed run continues a call the client already holds.
              parentMessageIdOf: (toolCallId) =>
                lifecycle.parentMessageOf(toolCallId) ??
                (input.messages ?? []).find(
                  (m) =>
                    m.role === "assistant" &&
                    m.toolCalls?.some(
                      (tc) => tc.id === lifecycle.publicId(toolCallId),
                    ),
                )?.id,
              createProcessor: (lane) =>
                this.createLaneProcessor(lane, input.runId),
              toolResults: this.subagentToolResults,
            })
          : undefined;
      lifecycle.attachSubagents(subagents);
      const suspensionOrigin = subagents
        ? (toolCallId: string) => subagents.suspensionOrigin(toolCallId)
        : undefined;

      // The frontend tools this run offered Mastra, which is what a run that
      // stops on one of them names in `pendingToolCallIds`. Starts as the
      // input's tools; a path narrows it once A2UI planning has run.
      let offeredClientTools = new Set(
        (input.tools ?? []).map((tool) => tool.name),
      );
      const setOfferedClientTools = (clientTools: Record<string, unknown>) => {
        offeredClientTools = new Set(Object.keys(clientTools));
      };

      // Set when Mastra itself reports the run stopped (an `abort` chunk).
      let mastraAborted = false;

      // How a run that has drained its stream ends (its own answers, then its
      // RUN_FINISHED), set by finishRun before it awaits anything. A stop that
      // lands after that cannot cancel the run, so the abort listener ends it
      // this way too.
      let endDrainedRun: (() => void) | undefined;
      // How that drained run ends its open sub-agent invocations.
      let drainedEnding: SubagentRunEnding | undefined;
      // Sub-agent runs' usage, reported with the run's own on RUN_FINISHED.
      const delegatedUsages: DelegatedUsage[] = [];

      // A run stopped on purpose (abortRun(), or the remote handle's own
      // signal) closes what it opened and ends with RUN_FINISHED carrying the
      // cancelled outcome. It is settled here rather than by the consumption
      // loops, which only notice the signal when the producer yields again: a
      // gated or already-drained stream never does, which would leave the run
      // open forever.
      //
      // An unsubscribed run is abandoned, not cancelled: its subscriber is
      // already closed when the teardown fires this, so nothing is sent. The
      // same holds after the run has ended normally.
      abortController.signal.addEventListener(
        "abort",
        () => {
          if (subscriber.closed || lifecycle.ended) return;
          lifecycle.closeOpen(drainedEnding ?? { type: "cancelled" });
          if (endDrainedRun) {
            endDrainedRun();
          } else {
            lifecycle.next(
              this.makeRunFinishedEvent(input, pendingInterrupts, {
                cancelled: true,
              }),
            );
          }
          subscriber.complete();
        },
        { once: true },
      );

      lifecycle.next({
        type: EventType.RUN_STARTED,
        threadId: input.threadId,
        runId: input.runId,
        protocolVersion: PROTOCOL_VERSION,
      } as RunStartedEvent);

      // A caller-supplied `ClientOptions.abortSignal` on the remote handle (an
      // outer request disconnect or timeout) has to cancel this run too.
      // Chaining it into the run's controller keeps ONE cancellation channel,
      // so both sources take the identical path: the per-run handle stops the
      // producer and the listener above ends the run as cancelled. The per-run
      // handle swaps in this run's signal, so without the chain the outer one
      // would abort nothing.
      //
      // Chained after RUN_STARTED so an ALREADY-aborted caller signal ends a
      // run that has started.
      //
      // The chain listener is scoped to this run's own signal, so it is removed
      // when the run ends: a long-lived caller signal does not accumulate one
      // listener per run.
      const callerSignal = this.isLocalMastraAgent(this.agent)
        ? undefined
        : (this.agent.options?.abortSignal ??
          this.remoteClient?.options?.abortSignal);
      if (callerSignal?.aborted) {
        abortController.abort();
      } else if (callerSignal) {
        callerSignal.addEventListener("abort", () => abortController.abort(), {
          once: true,
          signal: abortController.signal,
        });
      }

      // The single failure exit for this run: exactly one RUN_ERROR, then the
      // Observable errors with the original error, so the existing failure
      // contract (rejections, onRunFailed, the Error itself) is unchanged.
      // runAgent() subscribers may not see the RUN_ERROR until the client
      // applies queued events before propagating a source error. A cancelled
      // run is settled by the abort listener above instead and reports nothing.
      const failRun = (error: unknown, code?: string) => {
        if (
          lifecycle.ended ||
          subscriber.closed ||
          abortController.signal.aborted
        ) {
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        lifecycle.failSubagents(message);
        lifecycle.next({
          type: EventType.RUN_ERROR,
          message,
          ...(code ? { code } : {}),
        } as RunErrorEvent);
        subscriber.error(error);
      };

      let directive: ResumeDirective | undefined;

      // The single non-failure exit once the run has produced its stream:
      // the stream's traceId, usage and finish reason, a best-effort
      // working-memory snapshot (no-op for remote agents, which have no local
      // memory), then RUN_FINISHED. Shared by the stream, resume and decline
      // paths, so every run ends the same way. The outcome is settled before
      // either read, so a stop during them keeps it.
      const finishRun = async (
        readResult?: () => Promise<DrainedRunResult>,
      ) => {
        // Only a successful run has pending calls, so only there is every
        // unanswered call left to the application, once the bridge has
        // answered its own. A suspended call is answered when it resumes.
        const cancelled = mastraAborted;
        const succeeded = !cancelled && pendingInterrupts.length === 0;
        const [paused] = pendingInterrupts;
        if (localAgent && !localAgent.getMastraInstance?.() && paused) {
          const pausedCalls =
            unregisteredPausedCalls.get(localAgent) ?? new Map();
          pausedCalls.set(paused.metadata?.mastra.runId, {
            toolCallId: paused.toolCallId,
            pauseId,
            ...this.runOwner(input, requestContext),
          });
          unregisteredPausedCalls.set(localAgent, pausedCalls);
        }
        // After the record above, which matches answers by Mastra's own id.
        if (paused) pendingInterrupts[0] = lifecycle.suspend(paused);
        let traceId: string | undefined;
        let usage: TokenUsage[] | undefined;
        let finishReason: string | undefined;
        // Invocations still open end as the run does: one that a suspend left
        // open is suspended, not finished.
        drainedEnding = cancelled
          ? { type: "cancelled" }
          : pendingInterrupts.length > 0
            ? { type: "suspended", interrupts: pendingInterrupts }
            : { type: "finished" };
        endDrainedRun = () => {
          // A run stopped here may still be busy; it is released at its end.
          if (!abortController.signal.aborted) releaseRun?.(true);
          if (succeeded) lifecycle.answerOwnCalls(offeredClientTools);
          lifecycle.next(
            this.makeRunFinishedEvent(input, pendingInterrupts, {
              cancelled,
              traceId,
              usage,
              finishReason,
              pendingToolCallIds: succeeded
                ? lifecycle.unansweredCalls()
                : undefined,
            }),
          );
        };
        if (readResult) {
          ({ traceId, usage, finishReason } = await readResult());
          usage = await this.withDelegatedUsage(
            usage,
            delegatedUsages,
            requestContext,
          );
        }
        if (subscriber.closed || lifecycle.ended) return;
        await this.emitWorkingMemorySnapshot(
          lifecycle,
          input.threadId,
          requestContext,
        );
        if (subscriber.closed || lifecycle.ended) return;
        lifecycle.closeOpen(drainedEnding);
        endDrainedRun();
        subscriber.complete();
      };

      const failNotPending = ({ interruptId }: ResumeDirective) => {
        const error = new ResumeRequestError(
          `Interrupt ${interruptId} is not pending on this thread. Nothing was resumed.`,
          "MASTRA_INTERRUPT_NOT_PENDING",
        );
        failRun(error, error.code);
      };

      const failUnreadPause = (
        { interruptId }: ResumeDirective,
        error: unknown,
      ) => {
        console.error(
          `[MastraAgent] Could not read the paused run for interrupt ${interruptId}:`,
          error,
        );
        failRun(
          new ResumeRequestError(
            "Could not check whether the interrupt is pending. Nothing was resumed.",
          ),
        );
      };

      const run = async () => {
        if (abortController.signal.aborted) return;

        try {
          directive = this.resolveResumeDirective(input);
        } catch (error) {
          failRun(
            error,
            error instanceof ResumeRequestError ? error.code : undefined,
          );
          return;
        }

        if (directive) lifecycle.restoreCalls(directive.publicIds);
        lifecycle.reserveAnswered(input.messages ?? [], directive?.toolCallId);

        // A cancelled entry means the user declined the tool call. Close the
        // run without calling resumeStream. A pending approval is completed by
        // Mastra either way: a decline has to reach declineToolCall, so it
        // takes the resume path below.
        if (directive?.declined && !directive.approval) {
          if (this.isLocalMastraAgent(this.agent)) {
            let state: PauseState;
            try {
              state = await this.readPauseState(
                this.agent,
                directive,
                this.runOwner(input, requestContext),
                abortController.signal,
                SNAPSHOT_WAIT_MS,
              );
            } catch (error) {
              failUnreadPause(directive, error);
              return;
            }
            if (abortController.signal.aborted) return;
            // With nothing paused any more, the call is over either way.
            if (state === "other") {
              failNotPending(directive);
              return;
            }
          }
          await finishRun();
          return;
        }

        // The descriptions SUBAGENT_STARTED carries, read from a local
        // supervisor's own agents (best-effort).
        if (subagents && this.isLocalMastraAgent(this.agent)) {
          subagents.setDirectory(
            await this.readSubagentDirectory(requestContext),
          );
        }

        if (directive) {
          // Checked before any Mastra call so a malformed answer leaves the
          // approval pending in Mastra, still answerable.
          const approved = directive.approval
            ? directive.declined
              ? false
              : parseApprovalAnswer(directive.resumeData)
            : undefined;
          if (directive.approval && approved === undefined) {
            const error = new ResumeRequestError(
              `Invalid tool approval answer for interrupt ${directive.interruptId} (toolCallId ${directive.toolCallId}): received ${describeResumeValue(directive.resumeData)}. ` +
                "Approve with true or { approved: true }; decline with { approved: false } or a cancelled entry. " +
                "The approval is still pending.",
              "MASTRA_INVALID_TOOL_APPROVAL",
            );
            failRun(error, error.code);
            return;
          }

          if (this.isLocalMastraAgent(this.agent)) {
            const agent = this.agent;
            const answered = directive;
            const isPending = async (waitMs: number) =>
              (await this.readPauseState(
                agent,
                answered,
                this.runOwner(input, requestContext),
                abortController.signal,
                waitMs,
              )) === "pending";
            let pending = false;
            try {
              if (await isPending(SNAPSHOT_WAIT_MS)) {
                releaseRun = holdRun(
                  agent.getMastraInstance?.()?.getStorage() ?? agent,
                  directive.snapshotRunId,
                  `${directive.toolCallId}::${directive.pauseId ?? ""}`,
                );
                // Read once more now that the run is held.
                pending = releaseRun !== undefined && (await isPending(0));
              }
            } catch (error) {
              failUnreadPause(directive, error);
              return;
            }
            if (abortController.signal.aborted) return;
            if (!pending) {
              failNotPending(directive);
              return;
            }
          }

          // Resume options are shared verbatim by the local and remote paths.
          // Mastra keys the suspended snapshot by the runId surfaced on the
          // suspend chunk (decoded from the interrupt id), NOT the AG-UI
          // RunAgentInput.runId: passing the latter fails remote resume with
          // "No snapshot found for this workflow run". The remote instance
          // loads that snapshot from configured storage, so `memory` must point
          // at the same thread/resource the suspended run used.
          //
          // The resumed run has to be offered the same tools as the run it
          // continues (#2667): the frontend tools from `RunAgentInput.tools`,
          // and — local only — the auto-injected A2UI toolset. Without them
          // the model sees no frontend tool after the suspended tool returns,
          // so an agent that answers exclusively through frontend tools ends
          // the resumed run with nothing on the wire. Both `clientTools` and
          // `toolsets` are part of the resume option surface: local
          // `Agent.resumeStream` takes `AgentExecutionOptionsBase`, and
          // @mastra/client-js `resumeStream` runs `clientTools` through
          // `processClientTools` like its `stream` does.
          const clientTools = await this.buildClientTools(
            input.tools,
            requestContext,
            abortController.signal,
          );
          const a2uiToolsets = await this.planA2UIToolsets(
            input,
            clientTools,
            requestContext,
          );
          setOfferedClientTools(clientTools);

          const resumeOptions: Record<string, unknown> = {
            toolCallId: directive.toolCallId,
            runId: directive.snapshotRunId,
            memory: {
              thread: input.threadId,
              resource: this.resourceId ?? input.threadId,
            },
            requestContext,
            clientTools,
            ...(a2uiToolsets ? { toolsets: a2uiToolsets } : {}),
          };
          if (this.isLocalMastraAgent(this.agent)) {
            // LOCAL ONLY, mirroring the initial stream path: `untilIdle` pipes
            // the background-task lifecycle into this run's stream, which only
            // the in-process agent can do.
            if (this.untilIdle) {
              resumeOptions.untilIdle = this.untilIdle;
            }
            // LOCAL ONLY (#2288). @mastra/client-js excludes `abortSignal`
            // from its stream params (StreamParamsBase Omits it) and takes the
            // fetch signal from construction-time ClientOptions.abortSignal,
            // so a per-call signal would just be JSON-serialized into the POST
            // body as `{}`. The remote resume below carries this run's signal
            // on a per-run handle instead, see remoteAgentForRun.
            resumeOptions.abortSignal = abortController.signal;
          }
          if (this.tracingOptions) {
            resumeOptions.tracingOptions = this.tracingOptions;
          }
          if (this.headers && Object.keys(this.headers).length > 0) {
            resumeOptions.modelSettings = {
              ...((resumeOptions.modelSettings as
                | Record<string, unknown>
                | undefined) ?? {}),
              headers: this.headers,
            };
          }

          // A resume entry carries no tool name or arguments: the replayed
          // call takes them from Mastra's tool-result chunk.
          const resumeReplayCallId = directive.toolCallId;
          const resumeReplay = {
            toolCallId: resumeReplayCallId,
            historyMessageId: (input.messages ?? []).find(
              (m) =>
                m.role === "assistant" &&
                m.toolCalls?.some(
                  (tc) => tc.id === lifecycle.publicId(resumeReplayCallId),
                ),
            )?.id,
          };

          const callbacks = this.makeStreamCallbacks(
            lifecycle,
            () => messageId,
            (id) => {
              messageId = id;
            },
            input.runId,
            pendingInterrupts,
            input.messages,
            suspensionOrigin,
            pauseId,
          );
          const streamCallbacks: MastraAgentStreamOptions = {
            ...callbacks,
            onAbort: () => {
              mastraAborted = true;
            },
            onError: (error) => {
              failRun(error);
            },
            onDelegatedUsage: (usage) => delegatedUsages.push(usage),
            ...(subagents ? { delegations: subagents.root } : {}),
          };

          try {
            if (this.isLocalMastraAgent(this.agent)) {
              const inputProcessors = await this.runGuidanceInputProcessors(
                this.agent,
                requestContext,
                inputContext,
              );
              if (inputProcessors)
                resumeOptions.inputProcessors = inputProcessors;
              type ApprovalOptions = Parameters<
                LocalMastraAgent["approveToolCall"]
              >[0];
              const response =
                approved === undefined
                  ? await this.agent.resumeStream(
                      directive.resumeData,
                      resumeOptions,
                    )
                  : approved
                    ? await this.agent.approveToolCall(
                        resumeOptions as ApprovalOptions,
                      )
                    : await this.agent.declineToolCall(
                        resumeOptions as ApprovalOptions,
                      );

              // Null/invalid response from resumeStream is an error
              if (
                !response ||
                typeof response !== "object" ||
                !response.fullStream
              ) {
                failRun(
                  new Error(
                    "resumeStream returned no valid response (missing fullStream)",
                  ),
                );
                return;
              }

              resumedResponse = response;
              // Mastra took the answer: the pause it was for is over.
              unregisteredPausedCalls
                .get(this.agent)
                ?.delete(directive.snapshotRunId);
              const outcome = await this.processFullStream(
                response.fullStream,
                streamCallbacks,
                abortController.signal,
                new Set(),
                {},
                resumeReplay,
              );

              // Cancelled resumes are settled by the abort listener in run();
              // errors have already gone out through onError.
              if (outcome === "completed") {
                await finishRun(async () => ({
                  traceId: await this.resolveTraceId(response),
                  usage: await this.resolveUsage(response),
                  finishReason: await this.resolveFinishReason(response),
                }));
              }
            } else {
              // Remote resume round-trips the suspend state + resume command
              // over @mastra/client-js. The remote Agent's resumeStream returns
              // a processDataStream response (callback-based), so we drive it
              // through the same createChunkProcessor used by the remote
              // .stream() path — single source of truth for chunk handling.
              // Per-run handle so this run's signal reaches the fetch.
              const remoteAgent = this.remoteAgentForRun(
                abortController.signal,
              ) as unknown as Partial<RemoteResumableAgent>;
              if (typeof remoteAgent.resumeStream !== "function") {
                failRun(
                  new Error(
                    "Resume from interrupt requires a @mastra/client-js version that supports agent.resumeStream(); please upgrade @mastra/client-js",
                  ),
                );
                return;
              }

              // An approval resumes with `{ approved }`, which is exactly what
              // the server's approveToolCall / declineToolCall do. The
              // client-js approve / decline calls would drop `memory` and
              // `clientTools` from the request, so resumeStream is used.
              const response = await remoteAgent.resumeStream(
                approved === undefined ? directive.resumeData : { approved },
                resumeOptions,
              );

              if (
                !response ||
                typeof response.processDataStream !== "function"
              ) {
                failRun(
                  new Error(
                    "resumeStream returned no valid response (missing processDataStream)",
                  ),
                );
                return;
              }

              let stopped = false;
              const {
                handleChunk,
                flush,
                getUsage,
                getFinishReason,
                releaseDeferredReplay,
              } = this.createChunkProcessor(
                streamCallbacks,
                new Set(),
                {},
                resumeReplay,
              );

              try {
                await response.processDataStream({
                  onChunk: async (chunk: any) => {
                    if (stopped) return;
                    // Cancelled mid-resume: stop consuming (#2288).
                    if (abortController.signal.aborted) {
                      stopped = true;
                      return;
                    }
                    if (handleChunk(chunk)) stopped = true;
                  },
                });
              } catch (error) {
                // A resumed call already streamed, and any output held behind
                // it, must reach the client before the failure.
                if (!abortController.signal.aborted) releaseDeferredReplay();
                throw error;
              }

              if (!stopped) {
                flush();
                await finishRun(async () => ({
                  traceId: await this.resolveTraceId(response),
                  usage: await this.resolveUsage(response, getUsage()),
                  finishReason: await this.resolveFinishReason(
                    response,
                    getFinishReason(),
                  ),
                }));
              }
            }
          } catch (error) {
            // Aborting the fetch rejects here. That is a cancellation, not a
            // failure: the run is settled by the abort listener above.
            if (abortController.signal.aborted) return;
            failRun(error);
          }
          return;
        }

        // Sync AG-UI input state into Mastra's working memory before streaming,
        // so a client-side edit to shared state (e.g. unchecking a dietary
        // preference in the recipe UI, then hitting "Improve") is what the agent
        // reads on the next run. Works for both local and remote agents (see
        // syncInputStateToWorkingMemory).
        try {
          await this.syncInputStateToWorkingMemory(input, requestContext);
        } catch (error) {
          failRun(error);
          return;
        }

        try {
          const streamCallbacks = this.makeStreamCallbacks(
            lifecycle,
            () => messageId,
            (id) => {
              messageId = id;
            },
            input.runId,
            pendingInterrupts,
            [],
            suspensionOrigin,
            pauseId,
          );

          await this.streamMastraAgent(
            input,
            requestContext,
            {
              ...streamCallbacks,
              onAbort: () => {
                mastraAborted = true;
              },
              onError: (error) => {
                failRun(error);
              },
              onRunFinished: finishRun,
              onDelegatedUsage: (usage) => delegatedUsages.push(usage),
              ...(subagents ? { delegations: subagents.root } : {}),
            },
            abortController.signal,
            setOfferedClientTools,
          );
        } catch (error) {
          failRun(error);
        }
      };

      run()
        .catch((error) => failRun(error))
        .finally(async () => {
          if (!releaseRun) return;
          // A run that failed or was stopped can still be busy in a tool:
          // it is held until Mastra's own run has ended.
          if (resumedResponse) await resumedRunEnd(resumedResponse);
          releaseRun(false);
        });

      // Teardown runs on unsubscribe AND on normal completion (RxJS closes the
      // subscription either way), so it is the single place this run's
      // controller is retired. Aborting an already-finished stream is a no-op,
      // so this is safe on the completion path too.
      return () => {
        this.abortControllers.delete(abortController);
        abortController.abort();
      };
    });
  }

  /**
   * What this adapter supports, as an AG-UI capabilities declaration. Only
   * what the bridge actually does is declared; what depends on the configured
   * model or agent (modalities, parallel tool calls, the agent's own tools,
   * whether the model reasons or encrypts its reasoning) is left undeclared.
   */
  async getCapabilities(): Promise<AgentCapabilities> {
    // Shared state is Mastra working memory, so it is declared only for a
    // local agent with memory. The bridge writes input.state to that memory and
    // snapshots it at the end of each run, whatever the memory's own config.
    // STATE_DELTA comes only from the agent's updateWorkingMemory tool, which
    // Mastra offers only when working memory is enabled. A remote agent's
    // memory is on the server and cannot be seen from here.
    let state: AgentCapabilities["state"];
    if (this.isLocalMastraAgent(this.agent)) {
      try {
        const memory = await this.agent.getMemory({
          requestContext: this.requestContext,
        });
        if (memory) {
          state = {
            snapshots: true,
            ...(memory.getMergedThreadConfig().workingMemory?.enabled
              ? { deltas: true }
              : {}),
            persistentState: true,
          };
        }
      } catch (error) {
        // Declaring state a run may not deliver is worse than omitting it, so
        // stay conservative but surface the failure.
        console.warn(
          `[MastraAgent] Failed to read memory for agent ${this.agentId || "(unnamed)"}; declaring no shared state:`,
          error,
        );
        state = undefined;
      }
    }
    // Older supported remote clients can stream interrupts but cannot resume
    // them. Only advertise the full interaction when resume is available.
    const canResume =
      this.isLocalMastraAgent(this.agent) ||
      typeof (this.agent as Partial<RemoteResumableAgent>).resumeStream ===
        "function";
    // Sub-agents are declared only when they are attributed, and only for a
    // local agent: a remote agent's sub-agents cannot be seen from here.
    let multiAgent: AgentCapabilities["multiAgent"];
    if (
      this.subagentVisibility === "attributed" &&
      this.isLocalMastraAgent(this.agent)
    ) {
      const directory = await this.readSubagentDirectory(
        this.requestContext,
        1,
      );
      if (directory.size > 0) {
        multiAgent = {
          supported: true,
          delegation: true,
          subagents: [...directory].map(([name, { description }]) => ({
            name,
            ...(description ? { description } : {}),
          })),
        };
      }
    }
    const custom = await this.runGuidanceCapabilities();
    return {
      identity: {
        type: "mastra",
        ...(this.agentId ? { name: this.agentId } : {}),
        ...(this.description ? { description: this.description } : {}),
        metadata: { adapterVersion: ADAPTER_VERSION },
      },
      tools: { supported: true, clientProvided: true },
      ...(state ? { state } : {}),
      ...(multiAgent ? { multiAgent } : {}),
      ...(custom ? { custom } : {}),
      // Reasoning the model produces is streamed as it arrives.
      reasoning: { streaming: true },
      humanInTheLoop: {
        supported: canResume,
        interrupts: canResume,
        approvals: canResume,
      },
    };
  }

  private async runGuidanceCapabilities(): Promise<
    AgentCapabilities["custom"]
  > {
    if (this.runGuidance === false) return undefined;
    if (this.isLocalMastraAgent(this.agent)) {
      return supportsMastraRunGuidance(this.agent)
        ? mastraRunGuidanceDeclaration()
        : undefined;
    }

    try {
      const { options } = this.agent;
      // Use the handle's own ID, which can differ from the AG-UI public alias.
      // The native declaration does not describe a separately pinned version.
      const { agentId, version } = this.agent as unknown as {
        agentId?: unknown;
        version?: unknown;
      };
      if (!options?.baseUrl || typeof agentId !== "string" || version)
        return undefined;
      const path = mastraRunGuidanceCapabilitiesPath(agentId);
      const endpoint = `${options.baseUrl.replace(/\/$/, "")}${path}`;
      const dial = options.fetch ?? fetch;
      const timeout = AbortSignal.timeout(2_000);
      // Loaded on demand, so apps with only local agents don't need @mastra/client-js.
      const { MastraClient } = await import("@mastra/client-js");
      const client = new MastraClient({
        ...options,
        // Mastra reserves its built-in API prefix, so this is a custom route
        // relative to the same base URL and under the same client's transport.
        apiPrefix: "",
        retries: 0,
        abortSignal: options.abortSignal
          ? AbortSignal.any([options.abortSignal, timeout])
          : timeout,
        fetch: (url, init) => {
          if (String(url) !== endpoint) {
            // Older clients may ignore apiPrefix. Decline without dialing a
            // different route or exposing credentials to a redirect.
            throw new Error(
              "Mastra client cannot request the capability route",
            );
          }
          return dial(url, { ...init, redirect: "error" });
        },
      });
      const declaration = await client.request<unknown>(path, {
        method: "GET",
      });
      if (await readsMastraRunGuidanceDeclaration(declaration)) {
        return mastraRunGuidanceDeclaration();
      }
    } catch {
      // Older servers, malformed declarations and unavailable receivers fall
      // back to normal Mastra adapter behavior.
    }
    return undefined;
  }

  /**
   * A local agent's sub-agents and their descriptions, `maxDepth` levels deep.
   * Best-effort: a failure is logged and yields none, and delegations then
   * stream without descriptions.
   */
  private async readSubagentDirectory(
    requestContext: RequestContext | undefined,
    maxDepth?: number,
  ): Promise<SubagentDirectory> {
    try {
      return await loadSubagentDirectory(this.agent, requestContext, maxDepth);
    } catch (error) {
      console.warn(
        `[MastraAgent] Failed to list the sub-agents of agent ${this.agentId || "(unnamed)"}:`,
        error,
      );
      return new Map();
    }
  }

  /**
   * The processor of one sub-agent invocation: the agent's own chunk mapping,
   * writing to the invocation's lane, which tags and namespaces what it
   * emits. A sub-agent's failure, abort or pause is recorded on the
   * invocation and never ends the run; its working memory is not the run's
   * shared state, so it emits no STATE events.
   */
  private createLaneProcessor(
    lane: SubagentLane,
    runId: string,
  ): LaneProcessor {
    const callbacks = this.makeStreamCallbacks(
      lane.sink,
      () => lane.messageId,
      (id) => {
        lane.messageId = id;
      },
      runId,
      [],
    );
    return this.createChunkProcessor(
      {
        ...callbacks,
        onStateSnapshot: undefined,
        onStateDelta: undefined,
        onToolSuspended: () => lane.markSuspended(),
        onError: (error) => lane.recordError(error.message),
        onAbort: () => lane.markAborted(),
        delegations: lane.scope,
      },
      new Set(),
      {},
      null,
      { warnedChunkTypes: lane.warnedChunkTypes },
    );
  }

  /**
   * Cancels every in-flight run on this agent, stopping generation at the
   * Mastra side. A run still subscribed ends with RUN_FINISHED carrying the
   * cancelled outcome.
   */
  public override abortRun(): void {
    for (const controller of this.abortControllers) {
      controller.abort();
    }
    this.abortControllers.clear();
    super.abortRun();
  }

  isLocalMastraAgent(
    agent: LocalMastraAgent | RemoteMastraAgent,
  ): agent is LocalMastraAgent {
    return "getMemory" in agent;
  }

  /**
   * The remote agent handle to use for a single run.
   *
   * `@mastra/client-js` reads the fetch signal from `this.options.abortSignal`
   * on every request; its stream params Omit `abortSignal`, so a per-call
   * signal is only JSON-serialized into the POST body. The per-run handle is
   * the shared handle with only that signal swapped, so cancelling the run
   * aborts the fetch and stops the server-side run. The client also watches
   * the signal to tear down `processDataStream`.
   *
   * Delegating to the shared handle keeps its agent id, version pin, and route
   * overrides. Nothing is rebuilt from an id, so a handle whose agent differs
   * from the configured `agentId` still reaches the right agent.
   *
   * Returns the shared handle unchanged when there is no signal or the handle
   * has no real `ClientOptions` (a stand-in). Remote cancellation stays local
   * only in that case rather than failing the run.
   *
   * `abortSignal` replaces any `ClientOptions.abortSignal` on the copy, which is
   * safe because `run` chains the handle's own signal into this run's
   * controller, so the outer disconnect or timeout keeps being honoured.
   */
  private remoteAgentForRun(abortSignal?: AbortSignal): RemoteMastraAgent {
    const shared = this.agent as RemoteMastraAgent;
    if (!abortSignal || !shared.options?.baseUrl) return shared;
    return Object.create(shared, {
      options: { value: { ...shared.options, abortSignal } },
    }) as RemoteMastraAgent;
  }

  /**
   * Resolves this run's resume directive from `RunAgentInput.resume`. Mastra
   * fully overrides run(), so the base AbstractAgent handling of
   * `input.resume` is bypassed and it is consumed here.
   *
   * The Mastra snapshot runId (the resumeStream key) is NOT carried by a
   * ResumeEntry, only `interruptId` round-trips. So the emitted Interrupt id
   * encodes it as `${runId}::${toolCallId}` (see suspendToInterrupt) and it is
   * decoded back here.
   */
  private resolveResumeDirective(
    input: RunAgentInput,
  ): ResumeDirective | undefined {
    const entries = Array.isArray(input.resume) ? input.resume : [];
    if (entries.length === 0) return undefined;

    // One resumeStream call serves one interrupt. Resuming one sibling while
    // dropping the rest would half-advance the suspended snapshot, so reject
    // up front and leave it intact for a retry.
    if (entries.length > 1) {
      const ids = entries.map((entry) => entry?.interruptId).join(", ");
      throw new ResumeRequestError(
        `Mastra can resume one interrupt per run; received ${entries.length} resume entries: ${ids}. None were applied.`,
        "MASTRA_MULTIPLE_RESUME_ENTRIES",
      );
    }
    const [entry] = entries;
    if (
      typeof entry?.interruptId !== "string" ||
      entry.interruptId.length === 0 ||
      (entry.status !== "resolved" && entry.status !== "cancelled")
    ) {
      throw new ResumeRequestError(
        "Invalid resume entry: expected a non-empty interruptId and a status of resolved or cancelled",
      );
    }
    // ResumeEntry only returns the interrupt ID. Keep the original Mastra key intact.
    let key = entry.interruptId;
    let publicIds = new Map<string, string>();
    if (key.startsWith(REUSED_ID_PREFIX)) {
      const end = key.indexOf("::", REUSED_ID_PREFIX.length);
      const reused =
        end < 0
          ? undefined
          : parseReusedIds(key.slice(REUSED_ID_PREFIX.length, end));
      if (!reused) {
        throw new ResumeRequestError(
          `Invalid resume entry: interrupt ${entry.interruptId} has unreadable tool call ids`,
        );
      }
      publicIds = reused;
      key = key.slice(end + 2);
    }
    const approval = key.startsWith(TOOL_APPROVAL_ID_PREFIX);
    const encodedId = approval
      ? key.slice(TOOL_APPROVAL_ID_PREFIX.length)
      : key;
    const sep = encodedId.indexOf("::");
    const callId = sep >= 0 ? encodedId.slice(sep + 2) : encodedId;
    const [, toolCallId = callId, pauseId] =
      (this.isLocalMastraAgent(this.agent) && PAUSE_ID_SUFFIX.exec(callId)) ||
      [];
    if (toolCallId.length === 0) {
      throw new ResumeRequestError(
        `Invalid resume entry: interrupt ${entry.interruptId} names no tool call`,
      );
    }
    return {
      interruptId: entry.interruptId,
      publicIds,
      toolCallId,
      snapshotRunId: sep > 0 ? encodedId.slice(0, sep) : input.runId,
      pauseId,
      approval,
      declined: entry.status === "cancelled",
      resumeData: entry.payload,
    };
  }

  /** The thread and resource Mastra stores for this run's snapshot. */
  private runOwner(
    input: RunAgentInput,
    requestContext: RequestContext,
  ): Omit<PausedCall, "toolCallId"> {
    // Mastra lets server-set request context override the memory option.
    const threadId = requestContext.get(MASTRA_THREAD_ID_KEY);
    const resourceId = requestContext.get(MASTRA_RESOURCE_ID_KEY);
    return {
      threadId:
        typeof threadId === "string" && threadId ? threadId : input.threadId,
      resourceId:
        typeof resourceId === "string" && resourceId
          ? resourceId
          : (this.resourceId ?? input.threadId),
    };
  }

  /** Compares where `owner`'s run is paused with the pause a directive names. */
  private async readPauseState(
    agent: LocalMastraAgent,
    directive: ResumeDirective,
    owner: Omit<PausedCall, "toolCallId">,
    signal: AbortSignal,
    waitMs: number,
  ): Promise<PauseState> {
    const { snapshotRunId: runId, toolCallId, pauseId } = directive;
    const isOwner = (stored: StoredOwner) =>
      stored?.threadId === owner.threadId &&
      stored.resourceId === owner.resourceId;

    const mastra = agent.getMastraInstance?.();
    if (!mastra) {
      const paused = unregisteredPausedCalls.get(agent)?.get(runId);
      if (!paused) return "none";
      return paused.toolCallId === toolCallId &&
        paused.pauseId === pauseId &&
        isOwner(paused)
        ? "pending"
        : "other";
    }

    const workflows = await mastra.getStorage()?.getStore("workflows");
    if (!workflows) return "none";
    // Mastra may write the snapshot shortly after the paused stream ended.
    const deadline = Date.now() + waitMs;
    while (!signal.aborted) {
      let state: PauseState = "none";
      for (const { workflowName, ownerOf } of PAUSED_RUN_SNAPSHOTS) {
        const snapshot = await workflows.loadWorkflowSnapshot({
          workflowName,
          runId,
        });
        if (snapshot?.status !== "suspended") continue;
        state = "other";
        if (
          snapshot.requestContext?.[PAUSE_ID_KEY] === pauseId &&
          Object.hasOwn(snapshot.resumeLabels ?? {}, toolCallId)
        ) {
          return isOwner(ownerOf(snapshot.context ?? {})) ? "pending" : "other";
        }
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return state;
      // Look often at first, then back off. The last look is at the deadline.
      const elapsed = Math.max(0, waitMs - remaining);
      const delay = Math.min(
        remaining,
        SNAPSHOT_POLL_MS + elapsed,
        SNAPSHOT_MAX_POLL_MS,
      );
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
    return "none";
  }

  /**
   * Maps a Mastra tool suspend to an AG-UI {@link Interrupt}.
   *
   * `id` is the suspended tool call id — the correlation key resume sends back
   * (alongside `runId`) via `resumeStream`. `responseSchema` is the parsed
   * `resumeSchema` (Mastra hands it over as a JSON string). Everything the
   * resume round-trip needs that has no first-class Interrupt field
   * (`toolName`, `suspendPayload`, `args`, the snapshot-keying `runId`) is
   * preserved under `metadata.mastra`, the Mastra-specific payload renderers
   * read. A pause inside a delegated sub-agent is attributed to the
   * invocation it came from (`subagentRunId`), when sub-agents are attributed.
   */
  private suspendToInterrupt(
    payload: {
      toolCallId: string;
      toolName: string;
      suspendPayload: any;
      args: Record<string, any>;
      resumeSchema: string;
      runId?: string;
      kind?: "approval";
      subagentRunId?: string;
    },
    runId: string,
    pauseId?: string,
  ): Interrupt {
    const attribution = payload.subagentRunId
      ? { subagentRunId: payload.subagentRunId }
      : {};
    let responseSchema: Record<string, any> | undefined;
    const rawSchema = payload.resumeSchema as unknown;
    if (typeof rawSchema === "string" && rawSchema.trim().length > 0) {
      try {
        const parsed = JSON.parse(rawSchema);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          responseSchema = parsed;
        }
      } catch {
        // resumeSchema is not valid JSON — omit responseSchema; the raw value
        // is still carried in metadata.mastra below.
      }
    } else if (
      rawSchema &&
      typeof rawSchema === "object" &&
      !Array.isArray(rawSchema)
    ) {
      responseSchema = rawSchema as Record<string, any>;
    }

    // Encode the snapshot runId into the interrupt id as `${runId}::${toolCallId}`.
    // A client only round-trips `interruptId` in its ResumeEntry, not metadata,
    // so the id is the one channel that can carry the runId resume needs (see
    // resolveResumeDirective). `toolCallId` stays its own field for renderers.
    // A local run adds its pause id, as one call can pause more than once.
    const snapshotRunId = payload.runId ?? runId;
    const pauseSuffix = pauseId ? `::${pauseId}` : "";
    if (payload.kind === "approval") {
      return {
        id: `${TOOL_APPROVAL_ID_PREFIX}${snapshotRunId}::${payload.toolCallId}${pauseSuffix}`,
        reason: "mastra:tool_approval",
        toolCallId: payload.toolCallId,
        ...attribution,
        ...(responseSchema ? { responseSchema } : {}),
        metadata: {
          mastra: {
            type: TOOL_APPROVAL_TYPE,
            toolName: payload.toolName,
            args: payload.args,
            resumeSchema: payload.resumeSchema,
            runId: snapshotRunId,
          },
        },
      };
    }
    return {
      id: `${snapshotRunId}::${payload.toolCallId}${pauseSuffix}`,
      reason: "mastra:tool_suspend",
      ...(typeof payload.suspendPayload?.message === "string"
        ? { message: payload.suspendPayload.message }
        : {}),
      toolCallId: payload.toolCallId,
      ...attribution,
      ...(responseSchema ? { responseSchema } : {}),
      metadata: {
        mastra: {
          type: "mastra_suspend",
          toolName: payload.toolName,
          suspendPayload: payload.suspendPayload,
          args: payload.args,
          resumeSchema: payload.resumeSchema,
          // The id Mastra keys the suspended snapshot by (see onToolSuspended).
          runId: snapshotRunId,
        },
      },
    };
  }

  /**
   * Builds the terminating RUN_FINISHED for a run, with the outcome that says
   * how it ended:
   *   - cancelled, when the run was stopped on purpose (abortRun(), the remote
   *     handle's signal, or Mastra's own `abort`). It carries no result and no
   *     interrupts;
   *   - interrupt, when the run suspended at least one tool;
   *   - success naming `pendingToolCallIds`, when it stopped on frontend tool
   *     calls it left unanswered;
   *   - absent (success) otherwise.
   *
   * When the run exposed a Mastra execution traceId (Mastra observability
   * v-next), it is surfaced on `RUN_FINISHED.result` as `{ traceId }` so the
   * client/runtime can correlate the produced assistant message with its trace
   * (e.g. to anchor trace-centric feedback/scores). `result` is left unset
   * otherwise, preserving the prior event shape.
   *
   * When Mastra reported why the run ended (its finish reason: `stop`,
   * `length`, `tool-calls`, ...), it is surfaced unchanged on
   * `RUN_FINISHED.metadata.mastra.finishReason`, so a client can tell a turn
   * cut off by the step limit or the length limit from a finished answer. It
   * rides in metadata, under the `mastra` key interrupts already use, because
   * AG-UI's `outcome` names only success, interrupt and cancelled, and
   * `result` is the run's return value. Like the traceId, it is left off a
   * cancelled run.
   */
  private makeRunFinishedEvent(
    input: Pick<RunAgentInput, "threadId" | "runId">,
    interrupts: Interrupt[],
    ending: {
      cancelled?: boolean;
      traceId?: string;
      usage?: TokenUsage[];
      finishReason?: string;
      pendingToolCallIds?: string[];
    } = {},
  ): RunFinishedEvent {
    const { cancelled, traceId, usage, finishReason, pendingToolCallIds } =
      ending;
    const outcome: RunFinishedOutcome | undefined = cancelled
      ? { type: "cancelled" }
      : interrupts.length > 0
        ? { type: "interrupt", interrupts }
        : pendingToolCallIds && pendingToolCallIds.length > 0
          ? { type: "success", pendingToolCallIds }
          : undefined;
    return {
      type: EventType.RUN_FINISHED,
      threadId: input.threadId,
      runId: input.runId,
      ...(traceId && !cancelled ? { result: { traceId } } : {}),
      ...(outcome ? { outcome } : {}),
      ...(usage && usage.length > 0 ? { usage } : {}),
      ...(finishReason && !cancelled
        ? { metadata: { mastra: { finishReason } } }
        : {}),
    } as RunFinishedEvent;
  }

  /**
   * Resolve provider-reported token usage from a Mastra/AI-SDK stream result.
   * AI-SDK v5 exposes a `usage` promise ({ inputTokens, outputTokens, ... });
   * we map it into a single per-run TokenUsage entry, labelling provider/model
   * from the local agent's model when discoverable. Best-effort: any failure
   * (no usage, remote agent, rejected promise) yields an empty array so the run
   * still finishes without usage.
   */
  private async resolveUsage(
    response: any,
    streamedUsage?: unknown,
  ): Promise<TokenUsage[]> {
    try {
      const raw = streamedUsage ?? (await response?.usage);
      const identity = this.getModelIdentity();
      const entry = tokenUsageFromAiSdkUsage(raw, identity);
      return entry ? [entry] : [];
    } catch {
      return [];
    }
  }

  /**
   * Resolve Mastra's finish reason for the run. A local stream result exposes
   * it as a `finishReason` promise; a remote stream reports it on the terminal
   * `finish` chunk (`streamedReason`). Best-effort, like usage: anything
   * missing, rejected or not a non-empty string yields undefined, and the run
   * still finishes without one.
   */
  private async resolveFinishReason(
    response: any,
    streamedReason?: unknown,
  ): Promise<string | undefined> {
    try {
      const reason = streamedReason ?? (await response?.finishReason);
      return typeof reason === "string" && reason.length > 0
        ? reason
        : undefined;
    } catch {
      return undefined;
    }
  }

  /** Best-effort provider/model of the configured local agent (undefined for
   * remote agents or when the model doesn't expose these). */
  private getModelIdentity(): { provider?: string; model?: string } {
    const { provider, model } = modelIdentityOf(this.agent);
    return { provider, model };
  }

  /**
   * The run's usage with its sub-agents' added (AG-UI counts a subagent's
   * model calls as the run's), one entry per provider and model. A local
   * agent's sub-agents are labelled with their own models; a remote agent's
   * sub-agents cannot be seen from here and stay unlabelled, as its own usage
   * does.
   */
  private async withDelegatedUsage(
    usage: TokenUsage[] | undefined,
    delegated: readonly DelegatedUsage[],
    requestContext: RequestContext,
  ): Promise<TokenUsage[] | undefined> {
    if (delegated.length === 0) return usage;
    const directory = this.isLocalMastraAgent(this.agent)
      ? await this.readSubagentDirectory(
          requestContext,
          Math.max(...delegated.map(({ path }) => path.length)),
        )
      : new Map();
    const entries = delegated.flatMap(({ path, usage: raw }) => {
      const subagent = subagentAt(directory, path);
      const entry = tokenUsageFromAiSdkUsage(raw, {
        provider: subagent?.provider,
        model: subagent?.model,
      });
      return entry ? [entry] : [];
    });
    if (entries.length === 0) return usage;
    return aggregateTokenUsage([...(usage ?? []), ...entries]);
  }

  /**
   * Fetches working memory from a local agent and emits a STATE_SNAPSHOT event
   * if valid working memory is available.
   *
   * Best-effort: logs a warning and returns gracefully on failure so callers
   * can proceed with RUN_FINISHED even when the snapshot could not be delivered.
   */
  private async emitWorkingMemorySnapshot(
    subscriber: { next: (event: BaseEvent) => void },
    threadId: string,
    requestContext: RequestContext,
  ): Promise<boolean> {
    if (!this.isLocalMastraAgent(this.agent)) return true;
    try {
      const memory = await this.agent.getMemory({
        requestContext,
      });
      if (memory) {
        const workingMemory = await memory.getWorkingMemory({
          resourceId: this.resourceId ?? threadId,
          threadId,
          memoryConfig: {
            workingMemory: {
              enabled: true,
            },
          },
        });

        if (typeof workingMemory === "string") {
          let snapshot: Record<string, any> | null = null;
          try {
            snapshot = JSON.parse(workingMemory);
          } catch {
            // Working memory is not valid JSON (e.g. markdown template)
            // Wrap it so the client still receives the state
            snapshot = { workingMemory };
          }

          // Skip snapshots containing a JSON Schema definition ($schema) —
          // these are Mastra's working-memory templates, not actual state.
          if (snapshot && !("$schema" in snapshot)) {
            subscriber.next({
              type: EventType.STATE_SNAPSHOT,
              snapshot,
            } as StateSnapshotEvent);
          }
        }
      }
      return true;
    } catch (error) {
      console.warn(
        `[MastraAgent] Failed to emit working memory snapshot for thread ${threadId}:`,
        error,
      );
      return false;
    }
  }

  /**
   * Creates the callback set used by processFullStream to emit AG-UI events.
   * messageId is accessed/mutated via getter/setter closures so that when
   * onFinishMessagePart replaces the ID with a new UUID, subsequent callbacks
   * in the same run() invocation see the updated value.
   *
   * `subscriber` is the run's lifecycle, or a sub-agent lane (which tags and
   * namespaces what it receives). `suspensionOrigin` names the sub-agent
   * invocation a paused call comes from, when sub-agents are attributed.
   */
  private makeStreamCallbacks(
    subscriber: EventSink,
    getMessageId: () => string,
    setMessageId: (id: string) => void,
    runId: string,
    pendingInterrupts: Interrupt[],
    historyMessages: Message[] = [],
    suspensionOrigin?: (toolCallId: string) => string | undefined,
    pauseId?: string,
  ): Omit<MastraAgentStreamOptions, "onError" | "onRunFinished" | "onAbort"> {
    let reasoningMessageId: string | null = null;
    let isReasoning = false;
    // The provider span id of the open reasoning message, and whether visible
    // text has streamed into it.
    let reasoningSpanId: string | undefined;
    let reasoningHasText = false;
    // Provider artefacts of the open reasoning message, sent as
    // REASONING_ENCRYPTED_VALUE when it closes. An artefact arriving after the
    // message closed amends the closed message its span id names, else the
    // last visible one of the same step; the event replaces the stored value
    // wholesale, so the merged whole is sent again.
    let reasoningArtifact: ReasoningArtifact = {};
    type ClosedReasoning = { messageId: string; artifact: ReasoningArtifact };
    const closedReasoningBySpan = new Map<string, ClosedReasoning>();
    let lastReasoning: ClosedReasoning | null = null;
    const emitReasoningArtifact = (
      entityId: string,
      artifact: ReasoningArtifact,
    ) => {
      subscriber.next({
        type: EventType.REASONING_ENCRYPTED_VALUE,
        subtype: "message",
        entityId,
        encryptedValue: encodeReasoningArtifact(artifact),
      } as ReasoningEncryptedValueEvent);
    };

    // --- Assistant message-ordering fix (backend tool -> trailing text) ------
    // Mastra assigns ONE messageId to an entire assistant turn and re-announces
    // it on each step-start, so a backend tool call and the model's final
    // narration text (streamed in a later step) both land under it. Under a
    // single AG-UI messageId CopilotKit draws a message's text BEFORE its tool
    // calls, so the narration renders ABOVE the tool card (and, for A2UI, above
    // the generated surface) even though it streamed LAST. To restore
    // card -> result -> text order, any assistant text that would stream under a
    // messageId that already carries a tool call is split into a SEPARATE
    // continuation message, keyed by a deterministic id derived from that id
    // (so re-sent history still dedups; see selectNewMessages).
    //
    // Keying off the native base id (rather than a per-turn flag)
    // keeps the split correct whether Mastra re-announces the same id across the
    // step boundary (the real bug: text collapses onto the tool id) or omits
    // the id and relies on messageId rotation (each step already gets a fresh
    // id, so nothing collides and no split happens).
    // Per base id: how many tool->text boundaries have opened on it so far. 0
    // means no tool call has rendered under this id yet, so text keeps the base
    // id. Each further boundary bumps the index, giving that run of text its own
    // continuation message (#2380) — a turn can alternate more than once.
    const continuationIndexByBaseId = new Map<string, number>();
    // Per base id: the highest continuation index already in history. A resumed
    // turn's first boundary starts past it so its text never appends onto a
    // continuation message an earlier run emitted.
    const historyContinuationIndex = new Map<string, number>();
    for (const { id } of historyMessages) {
      const base = MastraAgent.continuationBaseId(id);
      if (!base) continue;
      const suffix = id.slice(
        base.length + MastraAgent.ASSISTANT_TEXT_CONTINUATION_SUFFIX.length,
      );
      const index = suffix ? Number(suffix.slice(1)) : 1;
      historyContinuationIndex.set(
        base,
        Math.max(historyContinuationIndex.get(base) ?? 0, index),
      );
    }
    // Base ids with text received since their last tool call, including text
    // buffered for processing that has not yet been emitted.
    // Back-to-back tool calls (parallel calls) must not burn a segment index.
    const textSinceLastToolCall = new Set<string>();
    // The id the currently buffered segment was assigned when its first raw
    // delta arrived, held until that text is released. Only used under
    // `useProcessedFinalText`; undefined means nothing is being held.
    let bufferedSegmentMessageId: string | undefined;
    // Ownership follows logical text order, even when its content is withheld
    // for output processing. Never use a previous native message's segment.
    let lastTextSegment: { baseId: string; segmentId: string } | undefined;

    // The id a segment starting now would carry.
    const segmentMessageIdFor = (currentId: string) => {
      const segmentIndex = continuationIndexByBaseId.get(currentId) ?? 0;
      return segmentIndex === 0
        ? currentId
        : MastraAgent.continuationMessageId(currentId, segmentIndex);
    };

    // Open a text-continuation boundary on the native base id;
    // trailing text on the same id is then split to a continuation message
    // (see onTextPart). Only advance past the first boundary once text has
    // arrived in the current segment, so consecutive tool calls
    // share one boundary instead of skipping segment ids.
    const openToolCallBoundary = (baseId: string) => {
      const openBoundaries = continuationIndexByBaseId.get(baseId);
      if (openBoundaries === undefined) {
        continuationIndexByBaseId.set(
          baseId,
          (historyContinuationIndex.get(baseId) ?? 0) + 1,
        );
      } else if (textSinceLastToolCall.has(baseId)) {
        continuationIndexByBaseId.set(baseId, openBoundaries + 1);
      }
      textSinceLastToolCall.delete(baseId);
    };

    const closeReasoning = () => {
      if (isReasoning && reasoningMessageId) {
        subscriber.next({
          type: EventType.REASONING_MESSAGE_END,
          messageId: reasoningMessageId,
        } as ReasoningMessageEndEvent);
        if (!isEmptyReasoningArtifact(reasoningArtifact)) {
          emitReasoningArtifact(reasoningMessageId, reasoningArtifact);
        }
        subscriber.next({
          type: EventType.REASONING_END,
          messageId: reasoningMessageId,
        } as ReasoningEndEvent);
        const closed = {
          messageId: reasoningMessageId,
          artifact: reasoningArtifact,
        };
        if (reasoningSpanId !== undefined) {
          closedReasoningBySpan.set(reasoningSpanId, closed);
        }
        // A redacted block never takes another span's late signature.
        if (reasoningArtifact.redactedData === undefined) {
          lastReasoning = closed;
        }
        reasoningArtifact = {};
        reasoningSpanId = undefined;
        reasoningHasText = false;
        isReasoning = false;
        reasoningMessageId = null;
      }
    };
    // A run that ends with reasoning still open closes it through here too.
    subscriber.setReasoningCloser(closeReasoning);

    const amendClosedReasoning = (
      closed: ClosedReasoning,
      artifact: ReasoningArtifact,
    ) => {
      closed.artifact = mergeReasoningArtifact(closed.artifact, artifact);
      emitReasoningArtifact(closed.messageId, closed.artifact);
    };

    const openReasoning = (spanId?: string) => {
      reasoningSpanId ??= spanId;
      if (!isReasoning) {
        reasoningMessageId = randomUUID();
        isReasoning = true;
        subscriber.next({
          type: EventType.REASONING_START,
          messageId: reasoningMessageId,
        } as ReasoningStartEvent);
        subscriber.next({
          type: EventType.REASONING_MESSAGE_START,
          messageId: reasoningMessageId,
          role: "reasoning",
        } as ReasoningMessageStartEvent);
      }
    };

    return {
      onMessageId: (id) => {
        setMessageId(id);
      },
      onReasoningStart: (spanId) => {
        openReasoning(spanId);
      },
      onReasoningPart: (text, spanId) => {
        openReasoning(spanId);
        if (text) reasoningHasText = true;
        subscriber.next({
          type: EventType.REASONING_MESSAGE_CONTENT,
          messageId: reasoningMessageId!,
          delta: text,
        } as ReasoningMessageContentEvent);
      },
      onReasoningEnd: () => {
        closeReasoning();
      },
      onReasoningArtifact: (artifact, spanId) => {
        if (artifact.redactedData !== undefined) {
          // A redacted block is a reasoning block of its own: it never merges
          // into visible thinking or another redacted block, which would cost
          // one of them its single redacted-data slot.
          if (
            isReasoning &&
            (reasoningHasText || reasoningArtifact.redactedData !== undefined)
          ) {
            closeReasoning();
          }
          openReasoning(spanId);
          reasoningArtifact = mergeReasoningArtifact(
            reasoningArtifact,
            artifact,
          );
          closeReasoning();
          return;
        }
        const named =
          spanId !== undefined && spanId !== reasoningSpanId
            ? closedReasoningBySpan.get(spanId)
            : undefined;
        if (named) {
          amendClosedReasoning(named, artifact);
          return;
        }
        if (isReasoning) {
          reasoningArtifact = mergeReasoningArtifact(
            reasoningArtifact,
            artifact,
          );
          return;
        }
        if (lastReasoning) {
          amendClosedReasoning(lastReasoning, artifact);
          return;
        }
        // Nothing in this step to attach it to: the artefact gets a reasoning
        // message of its own.
        openReasoning(spanId);
        reasoningArtifact = mergeReasoningArtifact(reasoningArtifact, artifact);
      },
      onTextPart: (text) => {
        closeReasoning();
        // If this text would stream under a messageId that already carries a
        // tool call, split it into its own continuation message so it renders
        // BELOW the tool card/result (see the ordering note above). Text under
        // a fresh id (no tool call on it) keeps that id — including text that
        // legitimately precedes a tool call in the same message.
        const currentId = getMessageId();
        // A held segment already chose its id, back when its text arrived.
        const textMessageId =
          bufferedSegmentMessageId ?? segmentMessageIdFor(currentId);
        if (bufferedSegmentMessageId === undefined) {
          lastTextSegment = { baseId: currentId, segmentId: textMessageId };
          textSinceLastToolCall.add(currentId);
        }
        // Buffered text claimed its position on arrival. Releasing it after a
        // tool must not count it again as text following that tool.
        bufferedSegmentMessageId = undefined;
        if (!text) return;
        subscriber.next({
          type: EventType.TEXT_MESSAGE_CHUNK,
          role: "assistant",
          messageId: textMessageId,
          delta: text,
        } as TextMessageChunkEvent);
      },
      onTextBuffered: () => {
        if (bufferedSegmentMessageId !== undefined) return;
        const baseId = getMessageId();
        bufferedSegmentMessageId = segmentMessageIdFor(baseId);
        lastTextSegment = { baseId, segmentId: bufferedSegmentMessageId };
        textSinceLastToolCall.add(baseId);
      },
      onToolCallStart: (streamPart) => {
        closeReasoning();
        const baseId = getMessageId();
        const parentMessageId =
          lastTextSegment?.baseId === baseId
            ? lastTextSegment.segmentId
            : baseId;
        openToolCallBoundary(baseId);
        subscriber.next({
          type: EventType.TOOL_CALL_START,
          parentMessageId,
          toolCallId: streamPart.toolCallId,
          toolCallName: streamPart.toolName,
        } as ToolCallStartEvent);
      },
      onToolCallArgs: (streamPart) => {
        subscriber.next({
          type: EventType.TOOL_CALL_ARGS,
          toolCallId: streamPart.toolCallId,
          delta: streamPart.argsTextDelta,
        } as ToolCallArgsEvent);
      },
      onToolCallEnd: (streamPart) => {
        subscriber.next({
          type: EventType.TOOL_CALL_END,
          toolCallId: streamPart.toolCallId,
        } as ToolCallEndEvent);
      },
      onToolCallInHistory: ({ parentMessageId }) => {
        closeReasoning();
        const baseId =
          MastraAgent.continuationBaseId(parentMessageId) ?? parentMessageId;
        lastTextSegment = { baseId, segmentId: parentMessageId };
        openToolCallBoundary(baseId);
      },
      onToolResultPart: (streamPart) => {
        subscriber.next({
          type: EventType.TOOL_CALL_RESULT,
          toolCallId: streamPart.toolCallId,
          content: toolResultContent(streamPart.result, streamPart.modelOutput),
          messageId: randomUUID(),
          role: "tool",
        } as ToolCallResultEvent);
      },
      onToolCallDetached: ({ toolCallId }) => {
        subscriber.next({
          type: EventType.TOOL_CALL_RESULT,
          toolCallId,
          content: NO_TOOL_RESULT,
          messageId: randomUUID(),
          role: "tool",
        } as ToolCallResultEvent);
      },
      onToolSuspended: (payload) => {
        // A client must answer every reported interrupt, and one resume can
        // continue only one suspended call, so a run reports only its first.
        // Mastra runs suspendable and approval-gated tools one at a time, so
        // a later call has not run yet and pauses again on the resumed run.
        const [reported] = pendingInterrupts;
        if (reported) {
          console.warn(
            `[MastraAgent] Run ${runId} paused tool call ${payload.toolCallId} (${payload.toolName}) after ${reported.toolCallId}. ` +
              "Only one interrupt per run can be resumed, so it is not reported; Mastra pauses it again if the resumed run reaches it.",
          );
          return;
        }
        const subagentRunId = suspensionOrigin?.(payload.toolCallId);
        pendingInterrupts.push(
          this.suspendToInterrupt(
            subagentRunId ? { ...payload, subagentRunId } : payload,
            runId,
            pauseId,
          ),
        );
      },
      onFinishMessagePart: () => {
        closeReasoning();
        // A later step's artefact never amends this step's reasoning.
        closedReasoningBySpan.clear();
        lastReasoning = null;
        setMessageId(randomUUID());
      },
      onActivitySnapshot: ({ messageId, activityType, content }) => {
        subscriber.next({
          type: EventType.ACTIVITY_SNAPSHOT,
          messageId,
          activityType,
          content,
        } as ActivitySnapshotEvent);
      },
      onActivityDelta: ({ messageId, activityType, patch }) => {
        subscriber.next({
          type: EventType.ACTIVITY_DELTA,
          messageId,
          activityType,
          patch,
        } as ActivityDeltaEvent);
      },
      onStateSnapshot: (snapshot) => {
        subscriber.next({
          type: EventType.STATE_SNAPSHOT,
          snapshot,
        } as StateSnapshotEvent);
      },
      onStateDelta: (delta) => {
        subscriber.next({
          type: EventType.STATE_DELTA,
          delta,
        } as StateDeltaEvent);
      },
    };
  }

  /**
   * Creates a stateful chunk processor that maps Mastra stream chunks to
   * AG-UI events via callbacks.
   *
   * Tool-call args are streamed incrementally: Mastra emits
   * `tool-call-input-streaming-start` → one or more `tool-call-delta` (each a
   * raw JSON-text fragment) → `tool-call-input-streaming-end` → a final
   * `tool-call` (with the assembled args) as the model produces the call.
   * When those delta chunks are present we emit TOOL_CALL_START on the start
   * chunk, a TOOL_CALL_ARGS per delta, and TOOL_CALL_END on the end chunk —
   * so the client renders args as they arrive. The trailing `tool-call` for an
   * already-streamed id is a no-op (args were already emitted).
   *
   * Buffered path: a server tool's call (and a call that streamed no deltas)
   * is held from its final `tool-call` chunk and emitted as a single START +
   * full-args ARGS + END when it flushes. This buffered path preserves the
   * suspend protocol: if a buffered tool-call is followed by
   * tool-call-suspended for the same call, the TOOL_CALL_* events are
   * suppressed (the tool hasn't executed yet, and CopilotKit expects a
   * TOOL_CALL_RESULT to follow). Suspendable tools are
   * server-side and travel the buffered path; client/generative tools (which
   * never suspend) are the ones whose args stream incrementally.
   *
   * Used by both the local agent path (async iterable) and the remote agent
   * path (processDataStream callback) — single source of truth for chunk
   * handling and buffering logic. With sub-agents attributed, each delegation
   * gets a processor of its own too (`lane`, see createLaneProcessor), which
   * streams every tool call live and surfaces no Observational Memory.
   *
   * @returns An object with these methods:
   *   - `handleChunk`: processes a single chunk; returns `true` if processing should stop (error or malformed chunk).
   *   - `flush`: emits any buffered tool-call and unresolved retry reason (call at end of stream).
   *   - `getUsage`: returns usage reported by the terminal `finish` chunk.
   *   - `getFinishReason`: returns the finish reason reported by the terminal `finish` chunk.
   */
  private createChunkProcessor(
    callbacks: MastraAgentStreamOptions,
    clientToolNames: Set<string> = new Set(),
    initialState: Record<string, any> = {},
    replaySuspendedToolCall?: {
      toolCallId: string;
      // The assistant message in `input.messages` that already holds the call.
      historyMessageId?: string;
    } | null,
    lane?: {
      // Shared by the run's lanes, so a chunk type warns once per run.
      warnedChunkTypes: Set<string>;
    },
  ) {
    // Remote processDataStream responses report token usage on the terminal
    // `finish` chunk rather than on the response object. Keep only that
    // boundary's value: `step-finish` can repeat usage for each model step and
    // would double-count the run if included.
    let usage: unknown;
    // Mastra's finish reason for the run, from the same terminal `finish`
    // chunk (`payload.stepResult.reason`). Remote responses report it only there.
    let finishReason: unknown;

    // Running client-side working-memory state, mapped to AG-UI shared state.
    // Seeded from the run's input.state (the base the client already holds), so
    // the first STATE_DELTA patches from what the UI shows, not from empty.
    // Each `updateWorkingMemory` tool call advances it and emits the patch.
    let workingMemoryState: Record<string, any> =
      initialState && typeof initialState === "object"
        ? { ...initialState }
        : {};
    // Tool call ids for `updateWorkingMemory` calls — used to suppress their
    // normal tool render (the update surfaces as STATE_DELTA, not a tool pill)
    // and to swallow the following `{ success: true }` tool-result.
    const workingMemoryToolCalls = new Set<string>();
    // The in-flight `updateWorkingMemory` call whose args are streaming: we
    // accumulate its raw `tool-call-delta` text and re-parse the growing prefix
    // so shared state renders progressively (field by field) rather than as one
    // blob when the call completes.
    let workingMemoryStream: { toolCallId: string; argsText: string } | null =
      null;

    // Whether we've emitted the leading STATE_SNAPSHOT for this run yet. The
    // AG-UI runtime applies STATE_DELTA against a document that starts EMPTY at
    // run start (it does not seed from input.state), so the first working-memory
    // state event MUST be a full STATE_SNAPSHOT — it establishes the base the
    // runtime and client patch against. Without it the first delta's paths (e.g.
    // `replace /recipe/skill_level`) are unresolvable → the runtime throws
    // OPERATION_PATH_UNRESOLVABLE, the run never finishes, and the Mastra thread
    // lock is never released ("Thread already running" on the next run).
    let stateSnapshotEmitted = false;

    // Advance the tracked shared state to the post-update value. The FIRST
    // change of a run is emitted as a STATE_SNAPSHOT (establishes the base);
    // every change after that as a STATE_DELTA (RFC-6902 patch, no-op if
    // nothing changed). Seeding `workingMemoryState` from input.state means the
    // snapshot preserves fields the streamed prefix hasn't written yet (no
    // transient collapse of the existing recipe). Shared by the streaming and
    // final-chunk paths so both advance the same state.
    const emitWorkingMemoryState = (
      update: Record<string, any> | undefined,
    ) => {
      if (update === undefined) return;
      const next = deepMergeWorkingMemory(workingMemoryState, update);
      if (!stateSnapshotEmitted) {
        stateSnapshotEmitted = true;
        workingMemoryState = next;
        callbacks.onStateSnapshot?.(next);
        return;
      }
      const patch = compare(workingMemoryState, next);
      if (patch.length > 0) {
        workingMemoryState = next;
        callbacks.onStateDelta?.(patch as Array<Record<string, any>>);
      }
    };

    // Whether to surface Observational Memory background work as activity
    // events. OFF by default — see MastraAgentConfig.observationalMemory.
    // A sub-agent's memory work is not the run's.
    const surfaceOM = !lane && !!this.observationalMemory;

    // Only CLIENT (frontend) tools stream their args live — they are the
    // generative-UI tools that benefit from progressive rendering, and they
    // never suspend or background. SERVER tools take the buffered path below so
    // a following `tool-call-suspended` / `background-task-started` can still
    // suppress the normal render (you cannot retract an already-emitted live
    // arg stream). The bridge knows which tools are client tools because they
    // arrive in `RunAgentInput.tools` (→ `clientTools`); server tools live on
    // the Mastra agent and are absent from that set.
    const isClientTool = (toolName?: string) =>
      !!toolName && clientToolNames.has(toolName);

    // Opt-in (MastraAgentConfig.streamServerToolCalls): stream SERVER tools
    // live too, so a long-running one paints a "running" step instead of
    // appearing only once it has finished. The suspend / background arms below
    // close such a call rather than suppressing it — an emitted START cannot be
    // retracted.
    // A sub-agent's calls always stream live: they are what an attributed
    // invocation shows while it runs, and a pause inside it is reported on
    // the delegating call, so they never need suppressing.
    const streamsLive = (toolName?: string) =>
      isClientTool(toolName) ||
      ((this.streamServerToolCalls || !!lane) && !!toolName);

    // Buffered path: a final `tool-call` with no preceding live delta
    // stream is buffered here so a following tool-call-suspended /
    // background-task-started can suppress it (and reuse its args). Tool calls
    // that streamed deltas live are NOT buffered.
    let pendingToolCall: {
      toolCallId: string;
      toolName: string;
      args: any;
    } | null = null;
    // Tool calls for which we have emitted TOOL_CALL_START via the streaming
    // (delta) path, and (separately) for which we have emitted TOOL_CALL_END.
    const streamedStarted = new Set<string>();
    const streamedEnded = new Set<string>();
    // Keep final arguments independently of the render buffer: a streamed
    // call may still become a background activity after its args have ended.
    const streamedToolCallArgs = new Map<string, unknown>();

    // Skipped / unrecognized chunk types warn at most once each. Mastra 1.31+
    // custom-data streams (e.g. `data-*` via context.writer.custom) can emit
    // the same payload-less type at high frequency; a per-chunk warn would
    // flood the log (#1635). Dedupe by type so integrators still see the
    // message without the spam.
    const warnedChunkTypes = lane?.warnedChunkTypes ?? new Set<string>();
    const warnOnce = (type: string | undefined, message: string) => {
      const key = type ?? "undefined";
      if (warnedChunkTypes.has(key)) return;
      warnedChunkTypes.add(key);
      console.warn(`[MastraAgent] ${message}: type=${key}`);
    };

    // Streamed calls that went to the background. The run's end answers them,
    // unless a later call reuses the id first.
    const detachedToolCalls = new Set<string>();
    const settleDetachedToolCall = (toolCallId: string) => {
      if (!detachedToolCalls.delete(toolCallId)) return;
      callbacks.onToolCallDetached?.({ toolCallId });
      forgetAnsweredToolCall(toolCallId);
    };
    const detachToolCall = (toolCallId: string) => {
      backgroundToolCalls.delete(toolCallId);
      if (streamedStarted.has(toolCallId)) detachedToolCalls.add(toolCallId);
    };

    const startStreamedToolCall = (toolCallId: string, toolName: string) => {
      settleDetachedToolCall(toolCallId);
      if (!streamedStarted.has(toolCallId)) {
        streamedStarted.add(toolCallId);
        callbacks.onToolCallStart?.({ toolCallId, toolName });
      }
    };

    const endStreamedToolCall = (toolCallId: string) => {
      if (streamedStarted.has(toolCallId) && !streamedEnded.has(toolCallId)) {
        streamedEnded.add(toolCallId);
        callbacks.onToolCallEnd?.({ toolCallId });
      }
    };

    // Keep deduplicating chunks until the result, even after TOOL_CALL_END.
    const forgetAnsweredToolCall = (toolCallId: string) => {
      streamedStarted.delete(toolCallId);
      streamedEnded.delete(toolCallId);
    };

    // Whether this stream has announced the native message id yet. Until it
    // has, the current id is the run's own fallback.
    let messageIdAnnounced = false;
    const adoptMessageId = (messageId: string) => {
      messageIdAnnounced = true;
      callbacks.onMessageId?.(messageId);
    };

    const reportReasoningArtifact = (
      artifact: ReasoningArtifact | undefined,
      payload: unknown,
    ) => {
      if (artifact && !isEmptyReasoningArtifact(artifact)) {
        callbacks.onReasoningArtifact?.(artifact, readReasoningSpanId(payload));
      }
    };

    const isWorkingMemoryResult = (payload: any) =>
      workingMemoryToolCalls.has(payload?.toolCallId) ||
      WORKING_MEMORY_TOOL_NAMES.has(payload?.toolName);

    const emitReplayedToolCall = (
      toolCallId: string,
      toolName: string,
      args: unknown,
    ) => {
      callbacks.onToolCallStart?.({ toolCallId, toolName });
      callbacks.onToolCallArgs?.({
        toolCallId,
        argsTextDelta: JSON.stringify(args ?? {}),
      });
      callbacks.onToolCallEnd?.({ toolCallId });
      streamedStarted.add(toolCallId);
      streamedEnded.add(toolCallId);
    };

    // A resumed call and its result, held until the stream announces the id
    // Mastra stores the call under (see the `tool-result` arm).
    let deferredReplay: {
      toolCallId: string;
      toolName: string;
      args: unknown;
      result: unknown;
      modelOutput: unknown;
    } | null = null;
    // Output that arrived while the call was held. It replays in order after
    // the call, so nothing overtakes the call or moves it off the stored id.
    let deferredChunks: any[] = [];

    // Emit the held call, its result, then the held output. Returns true when
    // a replayed chunk ended the stream, like handleChunk.
    const releaseDeferredReplay = (): boolean => {
      if (!deferredReplay) return false;
      const { toolCallId, toolName, args, result, modelOutput } =
        deferredReplay;
      deferredReplay = null;
      emitReplayedToolCall(toolCallId, toolName, args);
      callbacks.onToolResultPart?.({ toolCallId, result, modelOutput });
      forgetAnsweredToolCall(toolCallId);
      const chunks = deferredChunks;
      deferredChunks = [];
      return chunks.some((chunk) => processChunk(chunk));
    };

    // Hold output chunks behind the call until one announces the id, then
    // release everything under it. A chunk that ends the turn, or one past
    // MAX_DEFERRED_CHUNKS, releases under the run's own id instead. Chunks
    // that emit nothing pass through and keep the hold.
    const settleDeferredReplay = (chunk: any): "hold" | "pass" | "release" => {
      const type = chunk?.type;
      if (typeof type === "string" && type.startsWith("data-om-")) {
        if (!surfaceOM || !SURFACED_OM_CHUNK_TYPES.has(type)) return "pass";
      } else if (
        !chunk?.payload ||
        SILENT_CHUNK_TYPES.has(type) ||
        (type === "tool-result" && isWorkingMemoryResult(chunk.payload))
      ) {
        return "pass";
      }
      if (MESSAGE_ID_CHUNK_TYPES.has(type) && chunk.payload?.messageId) {
        adoptMessageId(chunk.payload.messageId);
        return "release";
      }
      if (
        TURN_ENDING_CHUNK_TYPES.has(type) ||
        deferredChunks.length >= MAX_DEFERRED_CHUNKS
      ) {
        return "release";
      }
      deferredChunks.push(chunk);
      return "hold";
    };

    const flush = () => {
      if (pendingToolCall) {
        const { toolCallId, toolName, args } = pendingToolCall;
        pendingToolCall = null;
        callbacks.onToolCallStart?.({ toolCallId, toolName });
        callbacks.onToolCallArgs?.({
          toolCallId,
          // The buffered path has the assembled args object — serialize the
          // whole thing as a single delta (the streaming path emits the raw
          // JSON-text fragments instead).
          argsTextDelta: JSON.stringify(args ?? {}),
        });
        callbacks.onToolCallEnd?.({ toolCallId });
        streamedStarted.add(toolCallId);
        streamedEnded.add(toolCallId);
      }
    };

    // --- useProcessedFinalText buffering ------------------------------------
    // When the flag is on, `text-delta` chunks are accumulated here instead of
    // streamed, and the assistant text is emitted once per boundary from the
    // processor-modified `finish.payload.response.uiMessages` (falling back to
    // this raw buffer on the terminal `finish`). All of this is inert when the
    // flag is off — bufferedText stays "" and the release helpers early-return.
    let bufferedText = "";
    // A retry request can still be terminal (e.g. an input processor abort).
    // Keep its reason until a new response arrives or the stream ends.
    let pendingRetryReason: string | undefined;
    // The last text we emitted within the current message window. Mastra ends a
    // response with a `step-finish` immediately followed by a terminal `finish`,
    // and BOTH can carry the same `response.uiMessages`; without this guard the
    // second boundary would re-emit the identical text as a duplicate bubble
    // (under the already-rotated messageId). Reset on each start / step-start so
    // dedup is scoped to one message and never suppresses distinct per-step text.
    let lastEmittedText: string | undefined;

    // Emit `text` as one assistant TEXT_MESSAGE_CHUNK, skipping an exact repeat
    // of what we just emitted for this message (see lastEmittedText).
    const emitProcessedText = (text: string) => {
      if (text === lastEmittedText) return;
      callbacks.onTextPart?.(text);
      lastEmittedText = text;
    };

    // Release buffered/processed assistant text at a finish boundary. Prefers
    // the processor-modified text from `uiMessages`; on the terminal `finish`
    // falls back to the raw buffer so nothing is dropped. On a non-terminal
    // `step-finish` with no `uiMessages`, keeps buffering (the text may still be
    // rewritten and surfaced on a later boundary — emitting raw now then
    // processed later would double-render).
    const releaseBufferedText = (chunkPayload: any, isTerminal: boolean) => {
      if (!this.useProcessedFinalText) return;
      const processedText = extractLastAssistantText(
        chunkPayload?.response?.uiMessages,
      );
      if (processedText !== undefined) {
        pendingRetryReason = undefined;
        bufferedText = "";
        emitProcessedText(processedText);
        return;
      }
      if (isTerminal && bufferedText) {
        const raw = bufferedText;
        bufferedText = "";
        emitProcessedText(raw);
      }
    };

    // Flush the raw buffer as-is (used when a turn ends without a `finish`, e.g.
    // a tool suspend/interrupt) so text streamed before the interrupt is not
    // lost. No-op when the flag is off or nothing is buffered.
    const flushBufferedTextRaw = () => {
      if (!this.useProcessedFinalText || !bufferedText) return;
      const raw = bufferedText;
      bufferedText = "";
      emitProcessedText(raw);
    };

    // taskIds for which an ACTIVITY_SNAPSHOT has already been emitted. Guards
    // against emitting a delta before its snapshot and bounds progress ticks to
    // tasks the client knows about.
    const knownTasks = new Set<string>();

    // Maps an in-flight background tool call (by toolCallId) to its task, so we
    // can correlate the loop's inline `tool-result` / `tool-error` back to the
    // activity. When a backgrounded tool finishes within the agent loop's wait
    // window, Mastra surfaces only `background-task-started` on the main stream
    // and delivers the outcome as an ordinary `tool-result` — there is no
    // `background-task-completed` here (that lives on the manager's own stream).
    const backgroundToolCalls = new Map<
      string,
      { taskId: string; toolName?: string }
    >();

    const toISO = (value: unknown): unknown =>
      value instanceof Date ? value.toISOString() : value;

    // Seed an activity for a task if we haven't already (defensive: a running /
    // output chunk should always follow a started chunk, but a delta with no
    // prior snapshot would be unrenderable).
    const ensureTaskSnapshot = (payload: any) => {
      const { taskId, toolName, toolCallId, args } = payload ?? {};
      if (!taskId || knownTasks.has(taskId)) return;
      knownTasks.add(taskId);
      const content: Record<string, any> = {
        taskId,
        toolName,
        toolCallId,
        // The task is dispatched and executing out of band; surface it as
        // "running" so the UI reads as active immediately (the inline path
        // never emits a separate running delta).
        status: "running",
        outputs: [],
      };
      if (args !== undefined) content.args = args;
      callbacks.onActivitySnapshot?.({
        messageId: taskId,
        activityType: MASTRA_BACKGROUND_TASK_ACTIVITY_TYPE,
        content,
      });
    };

    const emitTaskDelta = (
      taskId: string,
      patch: Array<Record<string, any>>,
    ) => {
      if (!taskId || patch.length === 0) return;
      callbacks.onActivityDelta?.({
        messageId: taskId,
        activityType: MASTRA_BACKGROUND_TASK_ACTIVITY_TYPE,
        patch,
      });
    };

    // --- Observational Memory (OM) activity ---------------------------------
    // cycleIds for which an OM ACTIVITY_SNAPSHOT has been emitted. Guards
    // against emitting a delta before its snapshot.
    const knownOmCycles = new Set<string>();

    const ensureOmSnapshot = (
      cycleId: string,
      content: Record<string, any>,
    ) => {
      if (!cycleId || knownOmCycles.has(cycleId)) return;
      knownOmCycles.add(cycleId);
      callbacks.onActivitySnapshot?.({
        messageId: cycleId,
        activityType: MASTRA_OBSERVATIONAL_MEMORY_ACTIVITY_TYPE,
        content: { cycleId, ...content },
      });
    };

    const emitOmDelta = (
      cycleId: string,
      patch: Array<Record<string, any>>,
    ) => {
      if (!cycleId || patch.length === 0) return;
      callbacks.onActivityDelta?.({
        messageId: cycleId,
        activityType: MASTRA_OBSERVATIONAL_MEMORY_ACTIVITY_TYPE,
        patch,
      });
    };

    // Build a JSON-patch "add" op for each defined field on `data` under
    // `keyMap` (sourceKey -> activity content path). Skips undefined values so
    // the delta stays minimal. Date values are normalised to ISO strings.
    const omPatch = (
      data: Record<string, any>,
      keyMap: Record<string, string>,
    ): Array<Record<string, any>> => {
      const patch: Array<Record<string, any>> = [];
      for (const [src, path] of Object.entries(keyMap)) {
        const value = data?.[src];
        if (value === undefined) continue;
        patch.push({ op: "add", path: `/${path}`, value: toISO(value) });
      }
      return patch;
    };

    // Map a single OM `data-om-*` chunk to activity events. Snapshot on the
    // start of a cycle, delta on its end/failure; activation is terminal so it
    // is a snapshot of its own. Only the substantive lifecycle is surfaced —
    // `data-om-status` (periodic token-window gauge), `data-om-thread-update`
    // (title changes) and the deprecated `data-om-observed` are intentionally
    // ignored (still swallowed, never a stream-stopper). The cycleId round-trips
    // as the activity messageId so start/end address the same activity message.
    const handleOmChunk = (chunk: any): void => {
      const data = chunk?.data ?? {};
      const cycleId: string | undefined = data.cycleId;
      switch (chunk.type) {
        case "data-om-observation-start": {
          if (!cycleId) break;
          ensureOmSnapshot(cycleId, {
            operationType: data.operationType,
            phase: "observation",
            status: "running",
            ...(data.threadId !== undefined && { threadId: data.threadId }),
            ...(data.recordId !== undefined && { recordId: data.recordId }),
            ...(data.startedAt !== undefined && {
              startedAt: toISO(data.startedAt),
            }),
            ...(data.tokensToObserve !== undefined && {
              tokensToObserve: data.tokensToObserve,
            }),
          });
          break;
        }
        case "data-om-buffering-start": {
          if (!cycleId) break;
          ensureOmSnapshot(cycleId, {
            operationType: data.operationType,
            phase: "buffering",
            status: "running",
            ...(data.threadId !== undefined && { threadId: data.threadId }),
            ...(data.recordId !== undefined && { recordId: data.recordId }),
            ...(data.startedAt !== undefined && {
              startedAt: toISO(data.startedAt),
            }),
            ...(data.tokensToBuffer !== undefined && {
              tokensToBuffer: data.tokensToBuffer,
            }),
          });
          break;
        }
        case "data-om-observation-end": {
          if (!cycleId) break;
          // Defensive: seed a snapshot if the start chunk was missed.
          ensureOmSnapshot(cycleId, {
            operationType: data.operationType,
            phase: "observation",
            status: "running",
          });
          emitOmDelta(cycleId, [
            { op: "add", path: "/status", value: "completed" },
            ...omPatch(data, {
              completedAt: "completedAt",
              durationMs: "durationMs",
              tokensObserved: "tokensObserved",
              observationTokens: "observationTokens",
              observations: "observations",
              currentTask: "currentTask",
              suggestedResponse: "suggestedResponse",
            }),
          ]);
          break;
        }
        case "data-om-buffering-end": {
          if (!cycleId) break;
          ensureOmSnapshot(cycleId, {
            operationType: data.operationType,
            phase: "buffering",
            status: "running",
          });
          emitOmDelta(cycleId, [
            { op: "add", path: "/status", value: "completed" },
            ...omPatch(data, {
              completedAt: "completedAt",
              durationMs: "durationMs",
              tokensBuffered: "tokensBuffered",
              bufferedTokens: "bufferedTokens",
              observations: "observations",
            }),
          ]);
          break;
        }
        case "data-om-observation-failed":
        case "data-om-buffering-failed": {
          if (!cycleId) break;
          const phase =
            chunk.type === "data-om-buffering-failed"
              ? "buffering"
              : "observation";
          ensureOmSnapshot(cycleId, {
            operationType: data.operationType,
            phase,
            status: "running",
          });
          emitOmDelta(cycleId, [
            { op: "add", path: "/status", value: "failed" },
            {
              op: "add",
              path: "/error",
              value: data.error ?? "Unknown error",
            },
            ...omPatch(data, {
              failedAt: "completedAt",
              durationMs: "durationMs",
            }),
          ]);
          break;
        }
        case "data-om-activation": {
          // Activation moves buffered observations into the active context. In
          // the async path it REUSES the buffering cycle's id (buffering-start/
          // -end then activation all share one cycleId), so when the cycle is
          // already known this is the terminal DELTA that advances that activity
          // to "activated". When the cycle is unknown (defensive / a future path
          // that activates without a prior buffering cycle on this stream) it is
          // a self-contained snapshot.
          if (!cycleId) break;
          const activationPatch = (data: Record<string, any>) =>
            omPatch(data, {
              activatedAt: "completedAt",
              chunksActivated: "chunksActivated",
              tokensActivated: "tokensActivated",
              observationTokens: "observationTokens",
              messagesActivated: "messagesActivated",
              generationCount: "generationCount",
              triggeredBy: "triggeredBy",
              observations: "observations",
            });
          if (knownOmCycles.has(cycleId)) {
            emitOmDelta(cycleId, [
              { op: "add", path: "/phase", value: "activation" },
              { op: "add", path: "/status", value: "activated" },
              ...activationPatch(data),
            ]);
          } else {
            ensureOmSnapshot(cycleId, {
              operationType: data.operationType,
              phase: "activation",
              status: "activated",
              ...(data.threadId !== undefined && { threadId: data.threadId }),
              ...(data.recordId !== undefined && { recordId: data.recordId }),
              ...(data.activatedAt !== undefined && {
                completedAt: toISO(data.activatedAt),
              }),
              ...(data.chunksActivated !== undefined && {
                chunksActivated: data.chunksActivated,
              }),
              ...(data.tokensActivated !== undefined && {
                tokensActivated: data.tokensActivated,
              }),
              ...(data.observationTokens !== undefined && {
                observationTokens: data.observationTokens,
              }),
              ...(data.messagesActivated !== undefined && {
                messagesActivated: data.messagesActivated,
              }),
              ...(data.generationCount !== undefined && {
                generationCount: data.generationCount,
              }),
              ...(data.triggeredBy !== undefined && {
                triggeredBy: data.triggeredBy,
              }),
              ...(data.observations !== undefined && {
                observations: data.observations,
              }),
            });
          }
          break;
        }
        default:
          // data-om-status / data-om-thread-update / data-om-observed and any
          // future data-om-* part: swallow without surfacing.
          break;
      }
    };

    const handleChunk = (chunk: any): boolean => {
      if (deferredReplay) {
        const settled = settleDeferredReplay(chunk);
        if (settled === "hold") return false;
        if (settled === "release" && releaseDeferredReplay()) return true;
      }
      return processChunk(chunk);
    };

    const processChunk = (chunk: any): boolean => {
      // Observational Memory data parts arrive on fullStream as
      // `{ type: "data-om-*", data: {...} }` (no `payload`). Handle them before
      // the payload guard below so they map to activity when surfacing is on,
      // and are swallowed silently (no warn) when off — an OM-enabled agent
      // still streams cleanly and emits no activity.
      if (
        typeof chunk?.type === "string" &&
        chunk.type.startsWith("data-om-")
      ) {
        if (surfaceOM) handleOmChunk(chunk);
        return false;
      }

      // Other chunks without a `payload` are not fatal. Mastra 1.31+ emits
      // custom-data chunks (e.g. `data-*` types via context.writer.custom)
      // that carry `data` instead of `payload`, plus new lifecycle chunk
      // types this switch doesn't recognize. Skip them gracefully (warn,
      // return false) so the rest of the stream — including RUN_FINISHED —
      // still flows, rather than aborting the run.
      if (!chunk || !chunk.payload) {
        warnOnce(chunk?.type, "Skipping stream chunk without payload");
        return false;
      }
      switch (chunk.type) {
        // A reasoning chunk's provider artefacts ride its `providerMetadata`
        // (and `signature`, on start/end); they are sent to the client as
        // REASONING_ENCRYPTED_VALUE for the reasoning message they belong to.
        case "reasoning-start": {
          callbacks.onReasoningStart?.(readReasoningSpanId(chunk.payload));
          reportReasoningArtifact(
            readReasoningArtifact(chunk.payload),
            chunk.payload,
          );
          break;
        }
        case "reasoning-delta": {
          callbacks.onReasoningPart?.(
            chunk.payload.text,
            readReasoningSpanId(chunk.payload),
          );
          reportReasoningArtifact(
            readReasoningArtifact(chunk.payload),
            chunk.payload,
          );
          break;
        }
        case "reasoning-end": {
          reportReasoningArtifact(
            readReasoningArtifact(chunk.payload),
            chunk.payload,
          );
          callbacks.onReasoningEnd?.();
          break;
        }
        // Declared by Mastra's ChunkType (the AI SDK v4 reasoning artefacts).
        case "reasoning-signature": {
          reportReasoningArtifact(
            readReasoningArtifact(chunk.payload),
            chunk.payload,
          );
          break;
        }
        case "redacted-reasoning": {
          reportReasoningArtifact(
            mergeReasoningArtifact(readReasoningArtifact(chunk.payload) ?? {}, {
              redactedData: chunk.payload.data,
            }),
            chunk.payload,
          );
          break;
        }
        // Mastra 1.31+ text lifecycle markers bracket the `text-delta` chunks.
        // AG-UI streams text via TEXT_MESSAGE_CHUNK and derives message
        // boundaries from start/finish + messageId rotation, so these markers
        // need no action — recognize them so they don't hit the `default:`
        // warning flood (#1635, #836).
        case "text-start":
        case "text-end":
          break;
        // A standalone (non-background) `tool-output` streams intermediate tool
        // output. The bridge surfaces completed tool results via `tool-result`;
        // there is no AG-UI mapping for interim output, so ignore it. (Task
        // output under a backgrounded tool is consumed inside
        // `background-task-output`, not here.) Recognized to avoid the warn.
        //
        // The exception is a delegated sub-agent's stream, which Mastra
        // forwards chunk by chunk as the delegating call's output. With
        // sub-agents attributed it is mapped as that sub-agent's invocation;
        // otherwise it is dropped like any other output.
        case "tool-output": {
          // A sub-agent's usage counts toward the run's however its stream is
          // shown. Read once, where every level of delegation arrives wrapped:
          // a lane sees only its own level.
          if (!lane) {
            for (const usage of delegatedUsage(chunk.payload)) {
              callbacks.onDelegatedUsage?.(usage);
            }
          }
          const delegation = callbacks.delegations?.match(chunk.payload);
          if (!delegation) break;
          // The delegating call goes out, and is closed, before the first
          // event of the invocation it started, so SUBAGENT_STARTED names a
          // call the client holds. A step's delegating calls all precede its
          // delegations, so one still held goes out with them. Another tool's
          // held call stays held: a following suspend can still suppress it.
          if (
            pendingToolCall &&
            (pendingToolCall.toolCallId === delegation.toolCallId ||
              isDelegationTool(pendingToolCall.toolName))
          ) {
            flush();
          }
          endStreamedToolCall(delegation.toolCallId);
          callbacks.delegations?.deliver(delegation);
          break;
        }
        // Mastra (>= 1.73) announces a resumed call before streaming on; the
        // call's result follows as usual.
        case "tool-call-resumed":
          break;
        case "text-delta": {
          if (chunk.payload.text) pendingRetryReason = undefined;
          flush();
          if (this.useProcessedFinalText) {
            // Hold deltas until a finish boundary — the processor-modified text
            // arrives via finish.payload.response.uiMessages.
            bufferedText += chunk.payload.text;
            callbacks.onTextBuffered?.();
          } else {
            callbacks.onTextPart?.(chunk.payload.text);
          }
          break;
        }
        // Tool-call args stream incrementally: start → delta(s) → end → the
        // final `tool-call`. For CLIENT tools we emit these live (progressive
        // render). For SERVER tools we ignore the delta chunks and buffer the
        // final `tool-call` (below) so it stays suppressible.
        case "tool-call-input-streaming-start": {
          // A new tool call begins: flush any prior buffered call.
          flush();
          // Working-memory update: capture its streaming args so we can emit
          // progressive STATE_DELTAs (below). It never renders as a tool.
          if (
            chunk.payload.toolCallId &&
            WORKING_MEMORY_TOOL_NAMES.has(chunk.payload.toolName)
          ) {
            workingMemoryStream = {
              toolCallId: chunk.payload.toolCallId,
              argsText: "",
            };
            workingMemoryToolCalls.add(chunk.payload.toolCallId);
            break;
          }
          if (chunk.payload.toolCallId && streamsLive(chunk.payload.toolName)) {
            startStreamedToolCall(
              chunk.payload.toolCallId,
              chunk.payload.toolName,
            );
          }
          break;
        }
        case "tool-call-delta": {
          const { toolCallId, argsTextDelta } = chunk.payload;
          // Working-memory update streaming: accumulate the raw args text and
          // re-parse the growing prefix, emitting an incremental STATE_DELTA as
          // the model writes the update (progressive shared-state render).
          if (
            workingMemoryStream &&
            toolCallId === workingMemoryStream.toolCallId
          ) {
            if (argsTextDelta != null) {
              workingMemoryStream.argsText += argsTextDelta;
              emitWorkingMemoryState(
                parseStreamingWorkingMemoryUpdate(workingMemoryStream.argsText),
              );
            }
            break;
          }
          // Only forward deltas for a call we opened as a live stream (client
          // tools, plus server tools under streamServerToolCalls). Deltas for a
          // buffered call are ignored; its args ride the final `tool-call`
          // chunk into the buffered path.
          if (
            toolCallId &&
            streamedStarted.has(toolCallId) &&
            argsTextDelta != null
          ) {
            callbacks.onToolCallArgs?.({ toolCallId, argsTextDelta });
          }
          break;
        }
        case "tool-call-input-streaming-end": {
          if (
            workingMemoryStream &&
            chunk.payload.toolCallId === workingMemoryStream.toolCallId
          ) {
            // Args fully streamed; the authoritative final state is emitted from
            // the following `tool-call` chunk (its assembled object). Stop
            // accumulating; keep the id suppressed for the tool-result.
            workingMemoryStream = null;
            break;
          }
          if (chunk.payload.toolCallId) {
            endStreamedToolCall(chunk.payload.toolCallId);
          }
          break;
        }
        case "tool-call": {
          pendingRetryReason = undefined;
          const { toolCallId, toolName, args } = chunk.payload;
          // Working-memory update: Mastra's built-in `updateWorkingMemory` tool.
          // The assembled args carry the final (authoritative) working memory —
          // emit a STATE_DELTA to it (a no-op patch if the streamed deltas above
          // already converged, or the whole change on the fall-back path where
          // no arg-deltas streamed). Suppress the normal tool render; the
          // `{ success: true }` result is swallowed below. A preceding buffered
          // call still flushes first.
          if (toolName && WORKING_MEMORY_TOOL_NAMES.has(toolName)) {
            flush();
            if (toolCallId) workingMemoryToolCalls.add(toolCallId);
            if (
              workingMemoryStream &&
              workingMemoryStream.toolCallId === toolCallId
            ) {
              workingMemoryStream = null;
            }
            emitWorkingMemoryState(parseWorkingMemoryUpdate(args));
            break;
          }
          if (toolCallId) settleDetachedToolCall(toolCallId);
          if (toolCallId && streamedStarted.has(toolCallId)) {
            // Args were already streamed live via deltas — close
            // the call (the streaming-end chunk may have been absent) and don't
            // re-emit. Retain the assembled args for a background handoff.
            streamedToolCallArgs.set(toolCallId, args);
            endStreamedToolCall(toolCallId);
            break;
          }
          // Server tool (or a client tool that emitted no deltas): buffer so a
          // following tool-call-suspended / background-task-started can suppress
          // it and reuse its args, matching the pre-streaming behavior.
          flush();
          pendingToolCall = { toolCallId, toolName, args };
          break;
        }
        case "tool-result": {
          streamedToolCallArgs.delete(chunk.payload.toolCallId);
          // Swallow the `{ success: true }` result of a working-memory update —
          // its tool-call was mapped to STATE_DELTA and never rendered, so a
          // TOOL_CALL_RESULT here would have no matching call (and is internal
          // plumbing regardless).
          // Matched by name too: a resumed stream carries the result of a
          // call made in the previous run.
          if (isWorkingMemoryResult(chunk.payload)) {
            workingMemoryToolCalls.delete(chunk.payload.toolCallId);
            break;
          }
          // For a backgrounded call, the agent loop's inline tool-result is a
          // placeholder ack ("…running in the background; you will be notified
          // when it completes"), NOT the real outcome — the task is detached
          // and its true result is delivered out of band (a later turn / the
          // manager's own stream). So suppress it: don't render a TOOL_CALL_
          // RESULT for a tool call we never rendered, and leave the activity in
          // its "running" state. Real completion arrives via the
          // background-task-completed / -failed chunks handled below.
          if (backgroundToolCalls.has(chunk.payload.toolCallId)) {
            detachToolCall(chunk.payload.toolCallId);
            break;
          }
          flush();
          // A delegation's sub-agent invocation ends before the delegating
          // call's own result.
          callbacks.delegations?.complete(chunk.payload.toolCallId);
          // Resume of a tool that suspended on the previous run: that run
          // discarded TOOL_CALL_START/ARGS/END (by design), so CopilotKit
          // never registered the id. Emit the triple now from the interrupt
          // snapshot before TOOL_CALL_RESULT, otherwise the result is
          // orphaned (#2668). Skip when START was already emitted (buffered
          // flush or live deltas). Do not emit on the first-run suspend path
          // (replay is unset). A resume entry does not round-trip the name or
          // args; Mastra puts them on tool-result instead.
          //
          // The call belongs to the message Mastra stores it under. When the
          // client already holds it there, re-emitting would add a second
          // copy (and ARGS would append to its arguments), so only the result
          // goes out. Otherwise the result arrives before the stream announces
          // that id, so the triple and result wait for it.
          if (
            replaySuspendedToolCall &&
            replaySuspendedToolCall.toolCallId === chunk.payload.toolCallId &&
            !streamedStarted.has(chunk.payload.toolCallId)
          ) {
            const { toolCallId, historyMessageId } = replaySuspendedToolCall;
            const toolName = chunk.payload.toolName || "tool";
            const args = chunk.payload.args ?? {};
            if (historyMessageId) {
              if (!messageIdAnnounced) {
                // The client owner may be a synthetic text segment. Native
                // continuation accounting stays on Mastra's stored id.
                adoptMessageId(
                  MastraAgent.continuationBaseId(historyMessageId) ??
                    historyMessageId,
                );
              }
              callbacks.onToolCallInHistory?.({
                toolCallId,
                parentMessageId: historyMessageId,
              });
              streamedStarted.add(toolCallId);
              streamedEnded.add(toolCallId);
            } else if (!messageIdAnnounced) {
              deferredReplay = {
                toolCallId,
                toolName,
                args,
                result: chunk.payload.result,
                modelOutput: readModelOutput(chunk.payload.providerMetadata),
              };
              break;
            } else {
              emitReplayedToolCall(toolCallId, toolName, args);
            }
          }
          callbacks.onToolResultPart?.({
            toolCallId: chunk.payload.toolCallId,
            result: chunk.payload.result,
            modelOutput: readModelOutput(chunk.payload.providerMetadata),
          });
          forgetAnsweredToolCall(chunk.payload.toolCallId);
          break;
        }
        case "tool-output-denied": {
          // A declined approval. Older Mastra versions report it as an ordinary
          // `tool-result` carrying the decline message, so it takes that path.
          const { toolCallId, toolName, args, approval } = chunk.payload;
          return handleChunk({
            type: "tool-result",
            payload: {
              toolCallId,
              toolName,
              args,
              result: approval?.reason || DEFAULT_DECLINE_MESSAGE,
            },
          });
        }
        case "tool-error": {
          const message = toolErrorMessage(chunk.payload.error);
          // An inline error on a backgrounded call means dispatch itself failed
          // -> mark the activity failed.
          const bgError = backgroundToolCalls.get(chunk.payload.toolCallId);
          if (bgError) {
            detachToolCall(chunk.payload.toolCallId);
            knownTasks.delete(bgError.taskId);
            emitTaskDelta(bgError.taskId, [
              { op: "add", path: "/status", value: "failed" },
              { op: "add", path: "/error", value: message },
            ]);
            break;
          }
          // A failed delegation ends its sub-agent invocation as failed.
          callbacks.delegations?.complete(chunk.payload.toolCallId, message);
          // Mastra continues the loop after a failed tool and sends no `error`
          // chunk, so the failure is the call's answer. It takes the
          // `tool-result` path (flush, resume replay, working-memory
          // suppression) with the error as its result; otherwise the call is
          // left unanswered and the client derives it as pending.
          return handleChunk({
            type: "tool-result",
            payload: {
              toolCallId: chunk.payload.toolCallId,
              toolName: chunk.payload.toolName,
              args: chunk.payload.args,
              result: { error: message },
            },
          });
        }
        case "error": {
          const error = new Error(chunk.payload.error as string);
          callbacks.onError(error);
          return true;
        }
        // A2UI progressive streaming (pillar 2): the auto-injected / explicit
        // `generate_a2ui` tool runs its `render_a2ui` subagent via `.stream()`
        // and pushes the render call's arg deltas onto this stream as custom
        // `data-a2ui-render` chunks (see @ag-ui/mastra a2ui-tool renderSubagent).
        // Translate them into synthetic INNER `render_a2ui` TOOL_CALL_* events so
        // the @ag-ui/a2ui-middleware paints the "building" skeleton + fills the
        // surface incrementally instead of bulk-painting the final envelope.
        case "data-a2ui-render": {
          const p = chunk.payload as {
            phase?: string;
            toolCallId?: string;
            toolName?: string;
            argsTextDelta?: string;
          };
          if (!p.toolCallId) break;
          if (p.phase === "start") {
            // Flush the buffered OUTER `generate_a2ui` tool-call onto the wire
            // FIRST, so the A2UIMiddleware has registered it as the active outer
            // call before this inner `render_a2ui` starts. That keys the streamed
            // surface to the outer call, so the final generate_a2ui result
            // envelope lands on the SAME activity id and REPLACES the streamed
            // surface (single paint) instead of duplicating it — and lets the
            // envelope be intercepted (no residual generate_a2ui tool card).
            flush();
            callbacks.onToolCallStart?.({
              toolCallId: p.toolCallId,
              toolName: p.toolName ?? "render_a2ui",
            });
          } else if (p.phase === "delta") {
            if (p.argsTextDelta != null) {
              callbacks.onToolCallArgs?.({
                toolCallId: p.toolCallId,
                argsTextDelta: p.argsTextDelta,
              });
            }
          } else if (p.phase === "end") {
            callbacks.onToolCallEnd?.({ toolCallId: p.toolCallId });
            // The render call is the bridge's own, so the bridge answers it:
            // left open, it would be reported (or derived) as a frontend call
            // the application owes a result for. Same content the
            // A2UIMiddleware uses when it closes a render call itself.
            callbacks.onToolResultPart?.({
              toolCallId: p.toolCallId,
              result: { status: "rendered" },
            });
          }
          break;
        }
        // An approval pause is a suspend Mastra raised on the tool's behalf:
        // same buffering and interrupt, but resumed by approve / decline.
        case "tool-call-approval":
        case "tool-call-suspended": {
          streamedToolCallArgs.delete(chunk.payload.toolCallId);
          // Suppress only the suspending call. A buffered sibling can still
          // execute after resume, so announce it before its result arrives.
          if (
            pendingToolCall &&
            pendingToolCall.toolCallId !== chunk.payload.toolCallId
          ) {
            flush();
          } else {
            pendingToolCall = null;
          }
          // Under streamServerToolCalls the call may already be OPEN rather
          // than buffered, and an emitted TOOL_CALL_START cannot be retracted —
          // close it so the suspend does not leave a start without a terminal.
          if (
            chunk.payload.toolCallId &&
            streamedStarted.has(chunk.payload.toolCallId)
          ) {
            endStreamedToolCall(chunk.payload.toolCallId);
          }
          if (!chunk.payload.toolCallId || !chunk.payload.toolName) {
            callbacks.onError(
              new Error(
                `Malformed ${chunk.type}: missing toolCallId or toolName in payload`,
              ),
            );
            return true;
          }
          // The turn interrupts here — no `finish` will release the buffer, so
          // emit any assistant text streamed before the suspend (raw; a suspend
          // carries no processor uiMessages) ahead of the interrupt event.
          flushBufferedTextRaw();
          callbacks.onToolSuspended({
            toolCallId: chunk.payload.toolCallId,
            toolName: chunk.payload.toolName,
            suspendPayload: chunk.payload.suspendPayload,
            args: chunk.payload.args,
            resumeSchema: chunk.payload.resumeSchema,
            // Mastra keys the suspended snapshot by the run's id, surfaced on
            // the chunk (`payload.runId`, else the chunk-level `runId`). This
            // can differ from the AG-UI RunAgentInput.runId, so it must be the
            // id resume sends back to `resumeStream`. See the resume path.
            runId: chunk.payload.runId ?? chunk.runId,
            ...(chunk.type === "tool-call-approval"
              ? { kind: "approval" as const }
              : {}),
          });
          break;
        }
        // Both "finish" and "step-finish" flush any pending tool call and rotate
        // the messageId so the next step's text gets a fresh ID. When a stream
        // ends with step-finish followed by finish, onFinishMessagePart fires
        // twice — the second rotation produces an unused messageId, which is harmless.
        //
        // For useProcessedFinalText, both release buffered/processed text BEFORE
        // rotating the id (so the emitted text inherits the finishing step's
        // messageId), but only the terminal `finish` may fall back to the raw
        // buffer — see releaseBufferedText.
        case "step-finish": {
          flush();
          releaseBufferedText(chunk.payload, false);
          callbacks.onFinishMessagePart?.();
          break;
        }
        case "finish": {
          flush();
          releaseBufferedText(chunk.payload, true);
          usage = chunk.payload?.output?.usage ?? chunk.payload?.usage;
          finishReason = chunk.payload?.stepResult?.reason;
          callbacks.onFinishMessagePart?.();
          break;
        }
        // Mastra announces the persisted message id for the upcoming step on
        // the start / step-start chunk, before any text streams. Adopt it so
        // the streamed assistant id equals the stored id (see onMessageId).
        case "start":
        case "step-start": {
          // A fresh message window begins: reset the dedup guard so distinct
          // per-step text is never suppressed (see lastEmittedText).
          lastEmittedText = undefined;
          if (chunk.payload?.messageId) {
            adoptMessageId(chunk.payload.messageId);
          }
          break;
        }
        // --- Background Tasks (@mastra/core >= 1.29) ---------------------
        // Mastra runs a tool flagged `background: { enabled: true }` out of
        // band; its lifecycle surfaces on fullStream as background-task-*
        // chunks. Map start -> ACTIVITY_SNAPSHOT (full content) and every
        // subsequent lifecycle chunk -> ACTIVITY_DELTA (JSON patch). The task
        // id round-trips as the activity messageId so all events for one task
        // address the same activity message. JSON-patch `add` to an existing
        // object member replaces it (RFC 6902 §4.1), so it is safe for both
        // first-write and updates.
        case "background-task-started": {
          const { taskId, toolName, toolCallId } = chunk.payload;
          // The final `tool-call` supplies the authoritative args. Buffered
          // calls are still suppressible, while streamed calls keep
          // their final args separately. Reuse either source for the activity
          // without emitting another tool-call family.
          const args =
            pendingToolCall && pendingToolCall.toolCallId === toolCallId
              ? pendingToolCall.args
              : streamedToolCallArgs.get(toolCallId);
          streamedToolCallArgs.delete(toolCallId);
          pendingToolCall = null;
          // Under streamServerToolCalls the call may already be OPEN rather
          // than buffered (same reasoning as tool-call-suspended above): close
          // it, because the work continues as an activity and its result
          // will not reach this call (the run's end answers it).
          if (toolCallId && streamedStarted.has(toolCallId)) {
            endStreamedToolCall(toolCallId);
          }
          if (taskId && toolCallId) {
            backgroundToolCalls.set(toolCallId, { taskId, toolName });
          }
          ensureTaskSnapshot({ taskId, toolName, toolCallId, args });
          break;
        }
        case "background-task-running":
        case "background-task-resumed": {
          const p = chunk.payload;
          ensureTaskSnapshot(p);
          const status =
            chunk.type === "background-task-resumed" ? "resumed" : "running";
          const patch: Array<Record<string, any>> = [
            { op: "add", path: "/status", value: status },
          ];
          if (p.args !== undefined)
            patch.push({ op: "add", path: "/args", value: p.args });
          if (p.startedAt !== undefined)
            patch.push({
              op: "add",
              path: "/startedAt",
              value: toISO(p.startedAt),
            });
          emitTaskDelta(p.taskId, patch);
          break;
        }
        case "background-task-output": {
          const p = chunk.payload;
          ensureTaskSnapshot(p);
          // p.payload is a `tool-output` chunk; surface its inner payload (the
          // actual streamed output) and fall back to the whole chunk.
          const output = p.payload?.payload ?? p.payload;
          emitTaskDelta(p.taskId, [
            { op: "add", path: "/status", value: "running" },
            { op: "add", path: "/outputs/-", value: output },
          ]);
          break;
        }
        case "background-task-progress": {
          // Aggregate heartbeat across all running tasks (no per-task id).
          // Tick the elapsed time on each task the client already knows about.
          const p = chunk.payload;
          const taskIds: string[] = Array.isArray(p.taskIds) ? p.taskIds : [];
          for (const taskId of taskIds) {
            if (!knownTasks.has(taskId)) continue;
            emitTaskDelta(taskId, [
              { op: "add", path: "/elapsedMs", value: p.elapsedMs },
            ]);
          }
          break;
        }
        case "background-task-suspended": {
          const p = chunk.payload;
          ensureTaskSnapshot(p);
          const patch: Array<Record<string, any>> = [
            { op: "add", path: "/status", value: "suspended" },
          ];
          if (p.suspendPayload !== undefined)
            patch.push({
              op: "add",
              path: "/suspendPayload",
              value: p.suspendPayload,
            });
          emitTaskDelta(p.taskId, patch);
          break;
        }
        case "background-task-completed": {
          const p = chunk.payload;
          ensureTaskSnapshot(p);
          knownTasks.delete(p.taskId);
          backgroundToolCalls.delete(p.toolCallId);
          emitTaskDelta(p.taskId, [
            {
              op: "add",
              path: "/status",
              value: p.isError ? "failed" : "completed",
            },
            { op: "add", path: "/result", value: p.result },
            { op: "add", path: "/completedAt", value: toISO(p.completedAt) },
          ]);
          break;
        }
        case "background-task-failed": {
          const p = chunk.payload;
          ensureTaskSnapshot(p);
          knownTasks.delete(p.taskId);
          backgroundToolCalls.delete(p.toolCallId);
          emitTaskDelta(p.taskId, [
            { op: "add", path: "/status", value: "failed" },
            {
              op: "add",
              path: "/error",
              value: p.error?.message ?? String(p.error ?? "Unknown error"),
            },
            { op: "add", path: "/completedAt", value: toISO(p.completedAt) },
          ]);
          break;
        }
        case "background-task-cancelled": {
          const p = chunk.payload;
          ensureTaskSnapshot(p);
          knownTasks.delete(p.taskId);
          backgroundToolCalls.delete(p.toolCallId);
          emitTaskDelta(p.taskId, [
            { op: "add", path: "/status", value: "cancelled" },
            { op: "add", path: "/completedAt", value: toISO(p.completedAt) },
          ]);
          break;
        }
        case "tripwire": {
          // A rejected attempt must not be released by a later finish boundary.
          // Text already streamed cannot be retracted, but held text can be dropped.
          bufferedText = "";
          pendingRetryReason = undefined;
          const reason =
            chunk.payload.reason || "The response was blocked by a processor.";
          if (chunk.payload.retry) {
            pendingRetryReason = reason;
          } else {
            flush();
            callbacks.onTextPart?.(reason);
          }
          break;
        }
        case "abort": {
          // @mastra/core emits a first-class `abort` chunk (payload `{}`) when
          // the abortSignal it was given fires, and closes the stream straight
          // after. When that signal is this run's own, the abort listener in
          // run() has already ended the run as cancelled. When it is not (a
          // remote server's run stopped under us), the stream simply ends and
          // the run finishes through the normal path, reported as cancelled.
          // A buffered call that never ran is not surfaced.
          pendingToolCall = null;
          callbacks.onAbort?.();
          break;
        }
        default: {
          warnOnce(chunk.type, "Unrecognized stream chunk type");
          break;
        }
      }
      return false;
    };

    return {
      handleChunk,
      releaseDeferredReplay,
      flush: () => {
        // Still held at the end means no id came: release under the run's id.
        releaseDeferredReplay();
        flush();
        if (pendingRetryReason !== undefined) {
          const reason = pendingRetryReason;
          pendingRetryReason = undefined;
          callbacks.onTextPart?.(reason);
        }
      },
      getUsage: () => usage,
      getFinishReason: () => finishReason,
    };
  }

  /**
   * Processes a Mastra fullStream (async iterable) using createChunkProcessor.
   *
   * @returns `"completed"` when the stream ended on its own (the only outcome
   * the caller finishes), `"cancelled"` when the run's signal fired mid-stream,
   * or `"error"` on an error or malformed chunk (already reported through
   * onError).
   */
  private async processFullStream(
    stream: AsyncIterable<any>,
    callbacks: MastraAgentStreamOptions,
    abortSignal: AbortSignal,
    clientToolNames: Set<string> = new Set(),
    initialState: Record<string, any> = {},
    replaySuspendedToolCall?: {
      toolCallId: string;
      // The assistant message in `input.messages` that already holds the call.
      historyMessageId?: string;
    } | null,
  ): Promise<"completed" | "cancelled" | "error"> {
    const { handleChunk, flush, releaseDeferredReplay } =
      this.createChunkProcessor(
        callbacks,
        clientToolNames,
        initialState,
        replaySuspendedToolCall,
      );
    try {
      for await (const chunk of stream) {
        // Cancelled (unsubscribe or abortRun): stop pulling from the source
        // instead of draining it to completion (#2288). Reported distinctly
        // from an error so the caller can tell "stopped on purpose" from
        // "failed". The caller finishes neither: the abort listener in run()
        // has ended a cancelled run, and an error reported itself through
        // onError.
        if (abortSignal.aborted) return "cancelled";
        if (handleChunk(chunk)) return "error";
      }
    } catch (error) {
      // A resumed call already streamed, and any output held behind it, must
      // reach the client before the failure.
      if (!abortSignal.aborted) releaseDeferredReplay();
      throw error;
    }
    flush();
    return "completed";
  }

  /**
   * Returns the messages from the first one Mastra has not already persisted
   * for this thread — the new turn — so we don't re-feed (and re-persist)
   * history Mastra memory already owns. Compares the incoming list against the
   * ids Mastra has stored (recall), mirroring LangGraph's continuation check.
   *
   * Faithful because the bridge streams assistant messages under Mastra's
   * stored id (see onMessageId), so re-sent history matches stored ids and is
   * dropped. Remote agents and agents without memory get the full list (no
   * stored history to dedupe against). Defensive: if filtering would drop
   * everything, or recall fails, forwards the full list.
   */
  private async selectNewMessages(
    threadId: string,
    resourceId: string,
    messages: Message[],
    requestContext: RequestContext,
  ): Promise<Message[]> {
    if (!this.isLocalMastraAgent(this.agent)) return messages;
    try {
      const memory = await this.agent.getMemory({
        requestContext,
      });
      if (!memory) return messages;
      const { messages: stored } = await memory.recall({
        threadId,
        resourceId,
        perPage: false,
      });
      const storedIds = new Set<string>();
      for (const m of (stored ?? []) as Array<{ id?: string }>) {
        if (!m?.id) continue;
        storedIds.add(m.id);
      }
      if (storedIds.size === 0) return messages; // first turn / empty thread
      // The bridge streams assistant text that follows a tool call under
      // continuation ids derived from the turn's base id — one per text segment
      // (see makeStreamCallbacks). Mastra stores the whole turn under the base
      // id, so no continuation id ever appears in recall. Match the whole family
      // back to its stored base instead, otherwise the split text is re-sent
      // (and duplicated) each turn.
      const isStored = (id: string): boolean => {
        if (storedIds.has(id)) return true;
        const base = MastraAgent.continuationBaseId(id);
        return base !== null && storedIds.has(base);
      };
      // A reasoning message is never stored under its own id: it belongs to
      // the next message that can own it (see convertAGUIMessagesToMastra), so
      // it is kept or dropped with that message, below. When that is a tool
      // result, its call's assistant message travels with it as a paired call.
      // Developer messages become system instructions and must be supplied on
      // every run, even if their id appears in recalled conversation history.
      // Forward the contiguous tail from the first message Mastra has not
      // stored, stored messages inside it included. A tool message is never
      // stored under its own id (Mastra keeps the result inside the assistant
      // message that made the call), so an earlier turn's result counts as
      // new; sending it without the turns after it would put earlier and later
      // assistant messages next to each other, and Mastra merges adjacent
      // assistant messages into the first one.
      const firstFresh = messages.findIndex(
        (m) =>
          m.role !== "reasoning" &&
          m.role !== "developer" &&
          !(m.id && isStored(m.id)),
      );
      const fresh = messages.filter(
        (m, index) =>
          m.role !== "reasoning" &&
          (m.role === "developer" ||
            (firstFresh !== -1 && index >= firstFresh)),
      );
      // Never send an empty turn (a no-op run). If everything was already
      // stored, fall back to forwarding the full list.
      if (fresh.length === 0) return messages;
      const withReasoning = (keep: Set<Message>) =>
        messages.filter((m, index) => {
          if (m.role !== "reasoning") return keep.has(m);
          const owner = messages.slice(index + 1).find(canOwnReasoning);
          return owner !== undefined && keep.has(owner);
        });

      // Tool-result tails: a `tool` message must travel with its matching
      // assistant tool-call so the AI SDK resolves call→result into a single
      // message. That assistant message is usually already stored (filtered out
      // above), so re-include it — id-alignment makes Mastra upsert it by id, so
      // no extra row is created. Without this, a lone tool-result leaves the
      // stored call unresolved: Mastra appends a separate result message (a
      // call/result split) and the model re-calls the tool.
      const freshSet = new Set(fresh);
      const neededToolCallIds = new Set(
        fresh
          .filter((m) => m.role === "tool")
          .map((m) => (m as { toolCallId?: string }).toolCallId)
          .filter(Boolean),
      );
      if (neededToolCallIds.size === 0) return withReasoning(freshSet);
      const pairedCalls = messages.filter(
        (m) =>
          !freshSet.has(m) &&
          m.role === "assistant" &&
          (m.toolCalls ?? []).some((tc) => neededToolCallIds.has(tc.id)),
      );
      // Preserve original order so each tool-call precedes its result.
      return withReasoning(new Set([...fresh, ...pairedCalls]));
    } catch (error) {
      // recall() throws for a thread that does not exist yet. That is every
      // first turn, not a failure: nothing is stored, so the full list is the
      // right thing to send. Only warn when the thread exists (or the lookup
      // itself fails).
      if (await this.threadIsMissing(threadId, resourceId, requestContext))
        return messages;
      console.warn(
        `[MastraAgent] Failed to compute new-message diff for thread ${threadId}; sending full history:`,
        error,
      );
      return messages;
    }
  }

  private async threadIsMissing(
    threadId: string,
    resourceId: string,
    requestContext: RequestContext,
  ): Promise<boolean> {
    if (!this.isLocalMastraAgent(this.agent)) return false;
    try {
      const memory = await this.agent.getMemory({
        requestContext,
      });
      if (!memory) return false;
      // Concrete Memory implementations check thread ownership and want the
      // resourceId alongside the threadId; the abstract signature omits it.
      const thread = await memory.getThreadById({
        threadId,
        resourceId,
      } as { threadId: string });
      return thread == null;
    } catch {
      return false;
    }
  }

  /**
   * The shared-state slice of a run's input.state: everything except the
   * `messages` list (which the bridge strips before syncing state to working
   * memory). This is what the client holds as its coagent state, so it is the
   * correct base for the first mid-run STATE_DELTA. Returns `{}` when there is
   * no usable state.
   */
  private workingMemoryStateSlice(
    state: RunAgentInput["state"],
  ): Record<string, any> {
    if (!state || typeof state !== "object") return {};
    const { messages, ...rest } = state as Record<string, any>;
    void messages;
    return rest;
  }

  /**
   * Coerces a working-memory value read back from Mastra (a JSON string for
   * schema/json working memory, or already an object, or a `{ workingMemory }`
   * envelope from the remote HTTP route) into a plain object for merging.
   * Returns `{}` for markdown/non-JSON/template ($schema) values.
   */
  private coerceWorkingMemoryObject(raw: unknown): Record<string, any> {
    let value: unknown = raw;
    if (
      value &&
      typeof value === "object" &&
      "workingMemory" in (value as Record<string, unknown>)
    ) {
      value = (value as Record<string, unknown>).workingMemory;
    }
    if (typeof value === "string") {
      try {
        value = JSON.parse(value);
      } catch {
        return {};
      }
    }
    if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      !("$schema" in (value as Record<string, unknown>))
    ) {
      return value as Record<string, any>;
    }
    return {};
  }

  /**
   * Syncs the run's `input.state` (the client's shared state, minus `messages`)
   * into Mastra's resource-scoped working memory BEFORE streaming, so a UI edit
   * reaches the agent on the next run. Merges the client state over the existing
   * working memory: keys the client doesn't manage are preserved, while its
   * shared-state keys (e.g. `recipe`) overwrite wholesale — so a removed value
   * (an unchecked preference) is actually removed, not left lingering.
   *
   * Working memory lives in the RESOURCE store (default scope "resource"),
   * written via `updateWorkingMemory` — NOT `thread.metadata`, which the model
   * never reads. Local agents write through their own `Memory`; remote agents
   * write through the `MastraClient` (`remoteClient`) so the SAME edit reaches a
   * remote server. No-op when there is no client state or (for remote) no client.
   */
  private async syncInputStateToWorkingMemory(
    input: RunAgentInput,
    requestContext: RequestContext,
  ): Promise<void> {
    const rest = this.workingMemoryStateSlice(input.state);
    if (Object.keys(rest).length === 0) return;

    const resourceId = this.resourceId ?? input.threadId;
    const memoryConfig = { workingMemory: { enabled: true } };

    if (this.isLocalMastraAgent(this.agent)) {
      const memory = await this.agent.getMemory({
        requestContext,
      });
      if (!memory) return;

      let existing: Record<string, any> = {};
      try {
        existing = this.coerceWorkingMemoryObject(
          await memory.getWorkingMemory({
            resourceId,
            threadId: input.threadId,
            memoryConfig,
          }),
        );
      } catch {
        // No/invalid existing working memory — start from the client state.
      }

      const write = () =>
        memory.updateWorkingMemory({
          resourceId,
          threadId: input.threadId,
          workingMemory: JSON.stringify({ ...existing, ...rest }),
          memoryConfig,
        });

      try {
        await write();
      } catch (error) {
        // Thread-scoped working memory lives in thread.metadata, so Mastra
        // refuses the update until the thread exists — and on the first turn
        // it does not yet (the stream creates it). Create it and retry once;
        // anything else is a real failure and still fails the run.
        if (
          await memory.getThreadById({
            threadId: input.threadId,
            resourceId,
          } as { threadId: string })
        ) {
          throw error;
        }
        await memory.createThread({ threadId: input.threadId, resourceId });
        await write();
      }
      return;
    }

    // Remote agent: write through the MastraClient (working-memory HTTP route).
    // Requires the client (set by getRemoteAgents) and the agent id.
    const agentId = this.nativeAgentId ?? this.agentId;
    if (!this.remoteClient || !agentId) return;
    const client = this.remoteClient;

    let existing: Record<string, any> = {};
    try {
      existing = this.coerceWorkingMemoryObject(
        await client.getWorkingMemory({
          agentId,
          threadId: input.threadId,
          resourceId,
        }),
      );
    } catch {
      // No/invalid (or not-yet-created) working memory — start from client state.
    }

    const workingMemory = JSON.stringify({ ...existing, ...rest });
    const write = () =>
      client.updateWorkingMemory({
        agentId,
        threadId: input.threadId,
        resourceId,
        workingMemory,
      });

    try {
      await write();
    } catch {
      // The remote working-memory HTTP route requires the thread to exist. On
      // the first turn it may not yet. So create the thread and retry once.
      // Best-effort: if it still fails, skip rather than fail the run — the
      // stream creates the thread, and later turns will sync.
      try {
        await client.createMemoryThread({
          agentId,
          threadId: input.threadId,
          resourceId,
        } as unknown as Parameters<MastraClient["createMemoryThread"]>[0]);
        await write();
      } catch (error) {
        console.warn(
          `[MastraAgent] Failed to sync input.state to remote working memory for thread ${input.threadId}:`,
          error,
        );
      }
    }
  }

  /**
   * Reads the Mastra execution traceId off a consumed stream response, if any.
   *
   * `traceId` is exposed by Mastra observability v-next on the stream response
   * (`MastraModelOutput.traceId`); it may be a plain string or a Promise that
   * resolves after the stream is consumed, so we await a thenable. Probed
   * structurally so the bridge stays compatible with cores / remote clients
   * that don't expose it (they simply yield undefined). Best-effort: a read
   * that throws is swallowed so it never blocks RUN_FINISHED.
   */
  private async resolveTraceId(response: unknown): Promise<string | undefined> {
    if (!response || typeof response !== "object") return undefined;
    try {
      const raw = (response as { traceId?: unknown }).traceId;
      const traceId =
        raw && typeof (raw as PromiseLike<unknown>).then === "function"
          ? await (raw as PromiseLike<unknown>)
          : raw;
      return typeof traceId === "string" && traceId.length > 0
        ? traceId
        : undefined;
    } catch (error) {
      console.warn("[MastraAgent] Failed to read execution traceId:", error);
      return undefined;
    }
  }

  /**
   * The frontend tools from `RunAgentInput.tools`, in the `clientTools` shape
   * Mastra expects. Shared by the initial `agent.stream(...)` and the resumed
   * `agent.resumeStream(...)` call so a resumed run is offered the same tools
   * as the run it continues (#2667) — without it, an agent that answers only
   * through frontend tools ends the resumed run with nothing on the wire.
   *
   * Mastra merges `clientTools` over the agent's own tools, so a frontend tool
   * with the name of a server tool is left out: the server's tool wins.
   */
  private async buildClientTools(
    tools: RunAgentInput["tools"],
    requestContext: RequestContext,
    abortSignal: AbortSignal,
  ): Promise<Record<string, any>> {
    const clientTools: Record<string, any> = {};
    if (!tools?.length) return clientTools;
    const serverToolNames = await this.listServerToolNames(
      requestContext,
      abortSignal,
    );
    for (const tool of tools) {
      if (serverToolNames.has(tool.name)) {
        console.warn(
          `[MastraAgent] Ignoring client tool "${tool.name}": agent ${this.agentId || "(unnamed)"} already has a server tool with this name.`,
        );
        continue;
      }
      clientTools[tool.name] = {
        id: tool.name,
        description: tool.description,
        inputSchema: tool.parameters,
      };
    }
    return clientTools;
  }

  /**
   * The names of the server tools that Mastra merges `clientTools` over: the
   * agent's own, its memory's, and those of its default toolsets. Mastra merges
   * the rest (sub-agents, workflows, workspace, skills) after `clientTools`, so
   * a frontend tool cannot replace those.
   */
  private async listServerToolNames(
    requestContext: RequestContext,
    abortSignal: AbortSignal,
  ): Promise<Set<string>> {
    let tools: object | undefined;
    let memoryTools: object | undefined;
    let toolsets: Record<string, object> | undefined;
    if (this.isLocalMastraAgent(this.agent)) {
      // Optional calls: a handle that only implements the streaming surface has
      // no tools to list.
      tools = await this.agent.listTools?.({ requestContext });
      const defaults = await this.agent.getDefaultOptions?.({ requestContext });
      toolsets = defaults?.toolsets;
      try {
        const memory = await this.agent.getMemory({ requestContext });
        memoryTools = memory?.listTools?.(defaults?.memory?.options);
      } catch {
        // Best-effort, like the bridge's other memory reads. A durable agent
        // resolves its memory without the request context, for example.
        console.warn(
          `[MastraAgent] Cannot check client tool names against the memory of agent ${this.agentId || "(unnamed)"}: its memory could not be read.`,
        );
      }
    } else {
      const details = await this.readRemoteAgentDetails(abortSignal);
      tools = details?.tools;
      toolsets = details?.defaultOptions?.toolsets;
    }
    return new Set(
      [tools, memoryTools, ...Object.values(toolsets ?? {})].flatMap((group) =>
        Object.keys(group ?? {}),
      ),
    );
  }

  /**
   * A remote agent's details, read from its server within two seconds. For
   * remote agents the check of client tool names is best effort, based on the
   * tool list their server reports.
   */
  private async readRemoteAgentDetails(abortSignal: AbortSignal) {
    const signal = AbortSignal.any([abortSignal, AbortSignal.timeout(2_000)]);
    try {
      signal.throwIfAborted();
      // Raced as well as passed on: the client retries an aborted fetch, and a
      // handle without `ClientOptions` never sees the signal.
      return await Promise.race([
        this.remoteAgentForRun(signal).details(),
        new Promise<never>((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        }),
      ]);
    } catch (error) {
      // A cancelled run must not go on to start the remote one.
      if (abortSignal.aborted) throw error;
      console.warn(
        `[MastraAgent] Cannot check client tool names for remote agent ${this.agentId || "(unnamed)"}: its server tools could not be read.`,
      );
      return undefined;
    }
  }

  /**
   * Auto-inject the backend-owned `generate_a2ui` tool (pillar 1: easy devex)
   * when the runtime/middleware forwarded `injectA2UITool`. The dev wires NO
   * tool; recovery + subagent ride along. Injected per-run as a server toolset
   * so its execute runs in-process (where the loop lives); the
   * middleware-injected `render_a2ui` client tool is dropped from
   * `clientTools` (mutated in place) so the model calls `generate_a2ui`. Opt
   * out via `injectA2UITool:false`; customize via the `a2ui` config.
   * USER-PREVAILS if the agent already wires `generate_a2ui`. Best-effort: a
   * failure degrades to no A2UI, the turn still runs.
   *
   * LOCAL ONLY — the injected tool carries an in-process `execute`, so it
   * cannot cross the @mastra/client-js wire. Callers gate on
   * `isLocalMastraAgent`.
   *
   * Shared by the initial stream and the resume path, so a resumed run keeps
   * the A2UI toolset the interrupted run had (#2667).
   */
  private async planA2UIToolsets(
    input: RunAgentInput,
    clientTools: Record<string, any>,
    requestContext: RequestContext,
  ): Promise<Record<string, unknown> | undefined> {
    if (!this.isLocalMastraAgent(this.agent)) return undefined;
    try {
      const existing = await this.agent.listTools({ requestContext });
      const existingToolNames = [
        ...Object.keys(existing ?? {}),
        ...Object.keys(clientTools),
      ];
      const plan = planA2UIInjection({
        model: this.a2ui?.model ?? (this.agent as { model?: unknown }).model,
        input,
        existingToolNames,
        config: this.a2ui,
      });
      if (!plan) return undefined;
      for (const drop of plan.dropToolNames) delete clientTools[drop];
      return { a2ui: { [plan.toolName]: plan.tool } };
    } catch (error) {
      console.warn(
        "[MastraAgent] A2UI auto-injection skipped (continuing without A2UI):",
        error,
      );
      return undefined;
    }
  }

  /**
   * Streams a local or remote Mastra agent, emitting AG-UI events via callbacks.
   * For local agents, iterates fullStream with processFullStream.
   * For remote agents, uses processDataStream with createChunkProcessor.
   * Calls onRunFinished on success. For errors, onError is called either from
   * within stream processing (error chunks) or from the catch block (thrown exceptions).
   */
  private async streamMastraAgent(
    {
      threadId,
      runId,
      messages,
      tools,
      context: inputContext = [],
      forwardedProps,
      state,
    }: RunAgentInput,
    requestContext: RequestContext,
    callbacks: MastraAgentStreamOptions,
    abortSignal: AbortSignal,
    onClientTools?: (clientTools: Record<string, unknown>) => void,
  ): Promise<void> {
    const { onError, onRunFinished, ...chunkCallbacks } = callbacks;
    const clientTools = await this.buildClientTools(
      tools,
      requestContext,
      abortSignal,
    );
    onClientTools?.(clientTools);
    // Names of the frontend tools — only these stream their args live (see
    // createChunkProcessor). Server tools (on the Mastra agent) are absent here.
    const clientToolNames = new Set<string>(Object.keys(clientTools));
    // Seed shared-state diffing from the state the client already holds (its
    // coagent state, minus the message list the bridge strips before syncing to
    // working memory). The first mid-run STATE_DELTA then patches from what the
    // UI shows, not from empty. See createChunkProcessor.
    const initialState = this.workingMemoryStateSlice(state);
    const resourceId = this.resourceId ?? threadId;

    // AG-UI clients (e.g. CopilotKit) re-send the entire conversation every
    // turn. Mastra memory already owns the thread history, so forwarding the
    // full history re-persists it and balloons storage. Instead we send only
    // the *new* messages: messages whose id Mastra has not already stored.
    // This mirrors LangGraph's continuation check (filter incoming against the
    // checkpoint's message ids) and is faithful because the bridge streams
    // assistant messages under Mastra's stored id (see onMessageId), so re-sent
    // history matches and is filtered out. Mastra still loads full history from
    // memory on read, so the model sees the complete conversation.
    //
    // What attributed sub-agents produced is the client's view only: it never
    // goes back to Mastra as this agent's own history (whatever the
    // visibility, as a client can hold it from an earlier configuration).
    const ownMessages = withoutSubagentMessages(messages);
    const messagesToSend = await this.selectNewMessages(
      threadId,
      resourceId,
      ownMessages,
      requestContext,
    );
    // Convert only the new turn, but resolve tool-message names against the
    // full incoming history (the assistant tool-call may have been filtered
    // out of messagesToSend).
    const convertedMessages = convertAGUIMessagesToMastra(
      messagesToSend,
      ownMessages,
    );
    if (this.isLocalMastraAgent(this.agent)) {
      try {
        const a2uiToolsets = await this.planA2UIToolsets(
          {
            forwardedProps,
            context: inputContext,
            messages,
            threadId,
            runId,
            tools,
          } satisfies RunAgentInput,
          clientTools,
          requestContext,
        );
        onClientTools?.(clientTools);

        const inputProcessors = await this.runGuidanceInputProcessors(
          this.agent,
          requestContext,
          inputContext,
        );
        const streamOptions: Record<string, unknown> = {
          memory: {
            thread: threadId,
            resource: resourceId,
          },
          runId,
          clientTools,
          requestContext,
          ...(a2uiToolsets ? { toolsets: a2uiToolsets } : {}),
          ...(inputProcessors ? { inputProcessors } : {}),
          // Cancellation from the run() Observable teardown (#2288). Honoured
          // by @mastra/core, which stops generation and emits an `abort` chunk.
          abortSignal,
          // A durable agent keeps `fullStream` open across a suspension unless
          // told otherwise, so the run would never reach RUN_FINISHED with its
          // interrupt (#3485). A plain Agent ignores this, and resumeStream()
          // already defaults it to true.
          closeOnSuspend: true,
        };
        // Pipe the background-task lifecycle into this run's fullStream (and
        // re-enter the loop on completion) when opted in. Only meaningful for
        // local agents with storage + a memory scope; Mastra falls through to
        // the default stream otherwise.
        if (this.untilIdle) {
          streamOptions.untilIdle = this.untilIdle;
        }
        if (this.tracingOptions) {
          streamOptions.tracingOptions = this.tracingOptions;
        }
        if (this.headers && Object.keys(this.headers).length > 0) {
          streamOptions.modelSettings = {
            ...((streamOptions.modelSettings as
              | Record<string, unknown>
              | undefined) ?? {}),
            headers: this.headers,
          };
        }
        const response = await this.agent.stream(
          convertedMessages,
          streamOptions,
        );

        if (response && typeof response === "object") {
          const outcome = await this.processFullStream(
            response.fullStream,
            { ...chunkCallbacks, onError },
            abortSignal,
            clientToolNames,
            initialState,
          );

          // Cancelled runs are settled by the abort listener in run(); errors
          // have already gone out through onError.
          if (outcome === "completed") {
            await onRunFinished?.(async () => ({
              traceId: await this.resolveTraceId(response),
              usage: await this.resolveUsage(response),
              finishReason: await this.resolveFinishReason(response),
            }));
          }
        } else {
          throw new Error("Invalid response from local agent");
        }
      } catch (error) {
        // A cancelled run can surface as a rejection (an aborted stream), which
        // is not a failure to report.
        if (abortSignal?.aborted) return;
        onError(error as Error);
      }
    } else {
      let stopped = false;
      try {
        const streamOptions: Record<string, unknown> = {
          memory: {
            thread: threadId,
            resource: resourceId,
          },
          runId,
          clientTools,
          requestContext,
          // No `abortSignal` in the stream params: @mastra/client-js Omits it
          // there and reads the fetch signal from construction-time
          // `ClientOptions.abortSignal`, so a per-call signal would only be
          // JSON-serialized into the POST body as `{}`. This run's signal is
          // bound to a per-run handle instead, see remoteAgentForRun.
          // Same as the local path: a remote durable agent must end its stream
          // at the suspension (#3485). The server passes this through.
          closeOnSuspend: true,
        };
        if (this.tracingOptions) {
          streamOptions.tracingOptions = this.tracingOptions;
        }
        if (this.headers && Object.keys(this.headers).length > 0) {
          streamOptions.modelSettings = {
            ...((streamOptions.modelSettings as
              | Record<string, unknown>
              | undefined) ?? {}),
            headers: this.headers,
          };
        }
        // Per-run handle so this run's signal reaches the fetch.
        const response = await this.remoteAgentForRun(abortSignal).stream(
          convertedMessages,
          streamOptions,
        );

        // Remote agents use processDataStream (callback-based) — share
        // chunk handling logic via createChunkProcessor.
        if (response && typeof response.processDataStream === "function") {
          const { handleChunk, flush, getUsage, getFinishReason } =
            this.createChunkProcessor(
              { ...chunkCallbacks, onError },
              clientToolNames,
              initialState,
            );

          await response.processDataStream({
            onChunk: async (chunk: any) => {
              if (stopped) return;
              // Cancelled (unsubscribe or abortRun): stop consuming (#2288).
              // The per-run handle also aborts the underlying fetch, so the
              // server stops producing rather than just going unread.
              if (abortSignal.aborted) {
                stopped = true;
                return;
              }
              if (handleChunk(chunk)) stopped = true;
            },
          });
          if (!stopped) {
            flush();
            await onRunFinished?.(async () => ({
              traceId: await this.resolveTraceId(response),
              usage: await this.resolveUsage(response, getUsage()),
              finishReason: await this.resolveFinishReason(
                response,
                getFinishReason(),
              ),
            }));
          }
        } else {
          throw new Error("Invalid response from remote agent");
        }
      } catch (error) {
        // Aborting the fetch rejects here. That is a cancellation, not a
        // failure: the run is settled by the abort listener in run().
        if (abortSignal.aborted) return;
        if (!stopped) onError(error as Error);
      }
    }
  }

  static async getRemoteAgents(
    options: GetRemoteAgentsOptions,
  ): Promise<Record<string, AbstractAgent>> {
    return getRemoteAgents(options);
  }

  static getLocalAgents(
    options: GetLocalAgentsOptions,
  ): Record<string, AbstractAgent> {
    return getLocalAgents(options);
  }

  static getLocalAgent(options: GetLocalAgentOptions) {
    return getLocalAgent(options);
  }

  static getNetwork(options: GetNetworkOptions) {
    return getNetwork(options);
  }
}
