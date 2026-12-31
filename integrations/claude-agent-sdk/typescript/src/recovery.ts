import { buildAguiToolMessage } from "./utils";

/** Session bindings are host-owned metadata, separate from SDK transcript storage. */
import type {
  HookCallback,
  Options,
  SDKDeferredToolUse,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  RunAgentInput,
  ToolMessage,
  RunFinishedOutcome,
} from "@ag-ui/core";

export interface SessionBinding {
  sessionId: string;
  profile: string;
  pending?: SDKDeferredToolUse;
  /** Unresolved batch/child calls retained for diagnosis, never independently replayed. */
  unsupportedPendingTools?: (SDKDeferredToolUse & {
    parentToolUseId?: string;
    /** Set on a child call the SDK genuinely deferred; it keeps blocking the thread. */
    deferred?: boolean;
  })[];
  frontendTools?: RunAgentInput["tools"];
}
export interface SessionBindingStore {
  load(threadId: string): Promise<SessionBinding | undefined>;
  save(threadId: string, binding: SessionBinding): Promise<void>;
}
export interface SessionRecoveryConfig {
  store: SessionBindingStore;
  /** Resolve trusted execution configuration; never accept this from forwardedProps. */
  resolveProfile(profile: string): Promise<Options>;
  profile: string;
  /** Native tools whose single calls require a durable decision. */
  deferTools?: string[];
}

/**
 * Content of the TOOL_CALL_RESULT that closes a subagent child call the turn
 * ended without answering. It says the call did not finish; it is not a result
 * the tool produced. The tool message in MESSAGES_SNAPSHOT carries the same
 * text as its `error`.
 */
export const ABANDONED_CHILD_TOOL_RESULT =
  "The subagent ended before this call returned a result.";

class UnmatchedToolResult extends Error {
  constructor() {
    super("No saved SDK deferral matches this frontend result.");
  }
}

/** Convert trusted native transcript results using the same projection as live events. */
export function historicalToolResults(
  messages: { message: unknown }[],
): ToolMessage[] {
  const results: ToolMessage[] = [];
  for (const { message } of messages) {
    if (
      !message ||
      typeof message !== "object" ||
      !("content" in message) ||
      !Array.isArray(message.content)
    )
      continue;
    const content: unknown[] = message.content;
    for (const block of content) {
      if (
        block &&
        typeof block === "object" &&
        "type" in block &&
        block.type === "tool_result" &&
        "tool_use_id" in block &&
        typeof block.tool_use_id === "string"
      )
        results.push(
          buildAguiToolMessage(
            block.tool_use_id,
            "content" in block ? block.content : undefined,
            "is_error" in block && block.is_error === true,
          ),
        );
    }
  }
  return results;
}

/**
 * Release a binding blocked only by abandoned subagent children. Earlier
 * releases retained every child call still open when the parent turn ended
 * (background subagents, error results). The parent session never resumes
 * those, so a request whose last message is a new user message may proceed;
 * an empty, assistant-last or tool-result request, or a resume, leaves the
 * binding untouched. Children marked `deferred` keep
 * blocking. Bindings saved by older releases carry no marker, so a genuinely
 * deferred child saved by an older release is cleared too, unless that child
 * is the binding's pending call. Clears `binding` in place; returns true
 * when the caller must save it. Call it, and save on true, before
 * `RecoveryRun.restore`: the restore never clears, so a binding still holding
 * children makes it throw.
 */
export function clearStaleChildren(
  binding: SessionBinding | undefined,
  input: RunAgentInput,
): boolean {
  const tools = binding?.unsupportedPendingTools;
  if (
    !binding ||
    !tools?.length ||
    !tools.every((tool) => tool.parentToolUseId && !tool.deferred)
  )
    return false;
  const pending = binding.pending;
  if (pending && tools.some((tool) => tool.id === pending.id)) return false;
  if (input.resume?.length || input.messages.at(-1)?.role !== "user")
    return false;
  console.info(
    "[ClaudeAdapter] Clearing abandoned subagent child tool calls for a new user turn:",
    tools.map((tool) => tool.id),
  );
  delete binding.unsupportedPendingTools;
  return true;
}
type ChildTool = SDKDeferredToolUse & {
  parentToolUseId: string;
  deferred?: true;
};

/** In-memory identity for a child tool call; persisted diagnostics keep the raw tool ID. */
function scopedToolKey(toolUseId: string, agentId?: string | null): string {
  return agentId ? `${agentId}\u0000${toolUseId}` : toolUseId;
}

export class RecoveryRun {
  static async restore(
    binding: SessionBinding | undefined,
    input: RunAgentInput,
    deferTools: string[],
    loadHistory: () => Promise<ToolMessage[]>,
  ): Promise<RecoveryRun> {
    try {
      return new RecoveryRun(binding, input, deferTools);
    } catch (error) {
      if (!(error instanceof UnmatchedToolResult) || !binding) throw error;
      // History is host-loaded from this binding's original SDK session, never
      // inferred from client message order, tool names, or forwarded props.
      return new RecoveryRun(binding, input, deferTools, await loadHistory());
    }
  }

  private deferredTools = new Map<string, SDKDeferredToolUse>();
  /**
   * Child calls dropped at a turn end without a result. The adapter closes
   * each one the client saw start with {@link ABANDONED_CHILD_TOOL_RESULT},
   * so a finished run leaves none of them pending.
   */
  readonly abandonedChildren = new Set<string>();
  private childTools = new Map<string, ChildTool>();
  /** Scoped child identities a PreToolUse hook deferred. */
  private hostDeferredTools = new Set<string>();
  /**
   * Parent IDs seen on results before the child's assistant record bound its
   * parent. Cleared once the assistant record reconciles the placeholder.
   */
  private earlyParents = new Map<string, Set<string>>();
  /** A retained multi-call batch keeps its diagnostic until open children finish. */
  private retainedBatch = false;
  private childEntriesFor(toolUseId: string): [string, ChildTool][] {
    return [...this.childTools.entries()].filter(
      ([, child]) => child.id === toolUseId,
    );
  }
  private findChildEntry(
    toolUseId: string,
    agentId?: string | null,
  ): [string, ChildTool] | undefined {
    if (agentId) {
      const exactKey = scopedToolKey(toolUseId, agentId);
      const exact = this.childTools.get(exactKey);
      if (exact) return [exactKey, exact];
    }
    const candidates = this.childEntriesFor(toolUseId);
    if (agentId) {
      // Only correlate with an unscoped entry when it is the sole candidate.
      if (candidates.length === 1 && candidates[0][0] === toolUseId)
        return candidates[0];
      return undefined;
    }
    return candidates.length === 1 ? candidates[0] : undefined;
  }
  private rekeyChild(from: string, to: string) {
    if (from === to) return;
    const child = this.childTools.get(from);
    if (child) {
      this.childTools.delete(from);
      this.childTools.set(to, child);
    }
    if (this.hostDeferredTools.delete(from)) this.hostDeferredTools.add(to);
    const parents = this.earlyParents.get(from);
    if (parents) {
      this.earlyParents.delete(from);
      const existing = this.earlyParents.get(to);
      if (existing) for (const parent of parents) existing.add(parent);
      else this.earlyParents.set(to, parents);
    }
  }
  observeChildTool(
    tool: SDKDeferredToolUse,
    parentToolUseId: string,
    agentId?: string | null,
  ): boolean {
    const existing = this.findChildEntry(tool.id, agentId);
    let key = existing?.[0] ?? scopedToolKey(tool.id, agentId);
    if (agentId && key !== scopedToolKey(tool.id, agentId)) {
      const scoped = scopedToolKey(tool.id, agentId);
      this.rekeyChild(key, scoped);
      key = scoped;
    }
    const deferred =
      this.hostDeferredTools.has(key) ||
      this.deferredTools.has(tool.id) ||
      existing?.[1].deferred === true;
    this.childTools.set(
      key,
      structuredClone({
        ...tool,
        parentToolUseId,
        ...(deferred ? { deferred: true as const } : {}),
      }),
    );
    const early = this.earlyParents.get(key);
    this.earlyParents.delete(key);
    if (early?.has(parentToolUseId)) {
      this.observeToolResult(tool.id, parentToolUseId, agentId);
    }
    return deferred;
  }
  observeHostDeferral(tool: SDKDeferredToolUse, agentId?: string | null) {
    // A top-level host deferral is recorded through the SDK's pending result;
    // only a hook carrying an agent identity identifies a child call.
    if (!agentId) return;
    const key = scopedToolKey(tool.id, agentId);
    const existing = this.findChildEntry(tool.id, agentId);
    if (existing && existing[0] !== key) this.rekeyChild(existing[0], key);
    this.hostDeferredTools.add(key);
    const current = this.childTools.get(key);
    if (current) {
      if (!current.deferred)
        this.childTools.set(key, { ...current, deferred: true });
      return;
    }
    // The hook can arrive before its assistant record. Retain the identity from
    // the hook so cancellation cannot lose the child diagnostic.
    this.childTools.set(
      key,
      structuredClone({
        ...tool,
        parentToolUseId: "",
        deferred: true as const,
      }),
    );
  }
  checkpointDeferred(
    sessionId: string,
    profile: string,
    childDeferred = false,
  ): boolean {
    if (this.deferredTools.size < 2 && !childDeferred) return false;
    if (!sessionId)
      throw new Error("Deferred batch is missing its original session UUID.");
    this.observe(sessionId, profile);
    this.recordUnsupportedPendingTools();
    return true;
  }
  assertSupported() {
    if (
      this.binding?.unsupportedPendingTools?.some(
        (tool) => tool.parentToolUseId || tool.deferred,
      )
    )
      throw new Error(
        "Claude SDK child tool calls remain unresolved. Original child identities are retained for diagnosis; child deferral recovery is unsupported.",
      );
    if ((this.binding?.unsupportedPendingTools?.length ?? 0) > 1)
      throw new Error(
        "Claude SDK cannot resume multiple pending tool calls. The original pending batch is retained; SDK batch recovery is unsupported.",
      );
  }

  private decision?: {
    behavior: "allow" | "deny";
    message?: string;
    updatedInput?: Record<string, unknown>;
  };
  private consumed = false;
  private frontendResult?: {
    content: ToolMessage["content"];
    error?: ToolMessage["error"];
  };
  readonly tools: NonNullable<RunAgentInput["tools"]>;
  private delivered = false;
  private failure?: string;
  private frontendNames: Set<string>;
  constructor(
    public binding: SessionBinding | undefined,
    input: RunAgentInput,
    deferTools: string[] = [],
    historicalResults: ToolMessage[] = [],
  ) {
    this.assertSupported();
    this.tools = structuredClone(
      (binding?.pending && binding.frontendTools
        ? binding.frontendTools
        : input.tools) ?? [],
    );
    this.frontendNames = new Set([
      ...this.tools.map((tool) => `mcp__ag_ui__${tool.name}`),
      ...deferTools,
    ]);
    const pending = binding?.pending;
    if (pending?.name.startsWith("mcp__ag_ui__")) {
      const results = input.messages.filter(
        (message) =>
          message.role === "tool" && message.toolCallId === pending.id,
      );
      if (results.length > 1)
        throw new Error("Multiple results for one deferred tool call.");
      if (results.length === 1 && results[0].role === "tool") {
        // TOOL_CALL_RESULT has no error field. Middleware carries the marker
        // in metadata so ordinary client reduction and cold restore retain it.
        const marker = results[0].metadata?.["ag-ui:tool-result"];
        const middlewareError =
          marker &&
          typeof marker === "object" &&
          "error" in marker &&
          typeof marker.error === "string"
            ? marker.error
            : undefined;
        this.frontendResult = {
          content: results[0].content,
          error: results[0].error ?? middlewareError,
        };
        this.decision = { behavior: "allow" };
      }
    }
    const responses = input.resume ?? [];
    if (
      responses.length &&
      (this.frontendResult !== undefined ||
        input.messages.some(
          (message) =>
            message.role === "tool" && message.toolCallId === pending?.id,
        ))
    )
      throw new Error(
        "Submit either a native decision or a frontend result, not both.",
      );
    if (responses.length > 1)
      throw new Error(
        "Claude SDK durable deferral supports one tool call at a time.",
      );
    if (responses.length) {
      const response = responses[0];
      if (!binding?.pending || response.interruptId !== binding.pending.id) {
        throw new Error(
          "No saved SDK deferral matches this approval; historical callbacks cannot be recovered.",
        );
      }
      const payload =
        response.status === "cancelled"
          ? { behavior: "deny", message: "Cancelled by user" }
          : response.payload;
      if (!payload || !["allow", "deny"].includes(payload.behavior))
        throw new Error("Approval payload requires behavior: allow or deny.");
      this.decision = payload;
    }
    // Only a result proved to exist in native storage can be ignored as
    // history. Check every trailing result, not just the last one.
    for (let i = input.messages.length - 1; i >= 0; i--) {
      const message = input.messages[i];
      if (message.role !== "tool") break;
      if (
        input.messages.filter(
          (m) => m.role === "tool" && m.toolCallId === message.toolCallId,
        ).length > 1
      )
        throw new Error("Multiple results for one deferred tool call.");
      if (
        this.frontendResult !== undefined &&
        message.toolCallId === pending?.id
      )
        continue;
      const saved = historicalResults.filter(
        (result) => result.toolCallId === message.toolCallId,
      );
      // Client reduction can retain an error only in result-event metadata.
      // An explicit error remains authoritative; never coerce the marker.
      const marker: unknown = message.metadata?.["ag-ui:tool-result"];
      const metadataError =
        marker &&
        typeof marker === "object" &&
        "error" in marker &&
        typeof marker.error === "string"
          ? marker.error
          : undefined;
      const error = message.error ?? metadataError;
      if (
        message.toolCallId === pending?.id ||
        saved.length !== 1 ||
        !sameJson(saved[0].content, message.content) ||
        saved[0].error !== error
      )
        throw new UnmatchedToolResult();
    }
  }
  readonly resolveFrontendResult = (
    name: string,
    args: Record<string, unknown>,
  ) => {
    const pending = this.binding?.pending;
    if (
      !this.consumed ||
      this.delivered ||
      this.frontendResult === undefined ||
      pending?.name !== `mcp__ag_ui__${name}` ||
      !sameJson(args, pending.input)
    )
      throw new Error(
        "Frontend tool invocation has no matching resumed result.",
      );
    this.delivered = true;
    return this.frontendResult;
  };
  get resuming() {
    return !!this.decision;
  }
  get outcome(): RunFinishedOutcome | undefined {
    const pending = this.binding?.pending;
    if (!pending) return undefined;
    return pending.name.startsWith("mcp__ag_ui__")
      ? { type: "success", pendingToolCallIds: [pending.id] }
      : { type: "interrupt", interrupts: this.interrupts };
  }
  get interrupts() {
    const pending = this.binding?.pending;
    return pending
      ? [
          {
            id: pending.id,
            toolCallId: pending.id,
            reason: "tool_approval",
            metadata: {
              source: "claude-sdk-deferred",
              toolName: pending.name,
              input: pending.input,
            },
          },
        ]
      : [];
  }
  get awaitingDecision() {
    return !!this.binding?.pending && !this.decision;
  }
  readonly hook: HookCallback = async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const pending = this.binding?.pending;
    if (!pending || this.consumed) {
      if (this.frontendNames.has(input.tool_name)) {
        if (
          !input.tool_input ||
          typeof input.tool_input !== "object" ||
          Array.isArray(input.tool_input)
        )
          throw new Error("Deferred tool input must be an object.");
        const tool: SDKDeferredToolUse = {
          id: input.tool_use_id,
          name: input.tool_name,
          input: { ...input.tool_input },
        };
        // A child can reuse a parent's tool ID, so track it under its agent.
        // Otherwise the parent's result would clear the child's deferral.
        if (input.agent_id) this.observeHostDeferral(tool, input.agent_id);
        else this.deferredTools.set(tool.id, structuredClone(tool));
      }
      return this.frontendNames.has(input.tool_name)
        ? {
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "defer",
            },
          }
        : {};
    }
    if (
      input.tool_use_id !== pending.id ||
      input.tool_name !== pending.name ||
      !sameJson(input.tool_input, pending.input)
    ) {
      this.failure = "Resumed tool does not match the saved SDK deferral.";
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: this.failure,
        },
      };
    }
    if (!this.decision)
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "defer",
        },
      };
    this.consumed = true;
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: this.decision.behavior,
        ...(this.decision.message
          ? { permissionDecisionReason: this.decision.message }
          : {}),
        ...(this.decision.updatedInput
          ? { updatedInput: this.decision.updatedInput }
          : {}),
      },
    };
  };
  observeToolResult(
    toolUseId: string,
    parentToolUseId?: string | null,
    agentId?: string | null,
  ): boolean {
    const candidates = this.childEntriesFor(toolUseId);
    const childEntry = this.findChildEntry(toolUseId, agentId);
    if (!childEntry && candidates.length > 1) return false;
    if (childEntry) {
      const [key, child] = childEntry;
      if (!child.parentToolUseId) {
        if (parentToolUseId) {
          const parents = this.earlyParents.get(key) ?? new Set<string>();
          parents.add(parentToolUseId);
          this.earlyParents.set(key, parents);
        }
        return false;
      }
      if (child.parentToolUseId !== parentToolUseId) return false;
      this.hostDeferredTools.delete(key);
      this.childTools.delete(key);
      this.earlyParents.delete(key);
    } else {
      this.hostDeferredTools.delete(scopedToolKey(toolUseId, agentId));
    }
    // A correlated child result can complete the last outstanding call in a batch.
    const deferredToolResolved = this.deferredTools.delete(toolUseId);
    const observed = deferredToolResolved || childEntry !== undefined;
    const changed = this.observePendingToolResult(toolUseId);
    // Refresh the saved diagnostic when a deferred call resolves; an ordinary
    // child can outlive the last deferred one. Retained batches keep the
    // existing completion checks below.
    if (
      !this.retainedBatch &&
      (childEntry?.[1].deferred || deferredToolResolved) &&
      this.binding?.unsupportedPendingTools
    ) {
      this.recordUnsupportedPendingTools();
      if (!this.binding.unsupportedPendingTools.length)
        delete this.binding.unsupportedPendingTools;
      return true;
    }
    if (
      observed &&
      this.deferredTools.size === 0 &&
      this.childTools.size === 0 &&
      this.binding?.unsupportedPendingTools
    ) {
      delete this.binding.unsupportedPendingTools;
      this.retainedBatch = false;
      return true;
    }
    return changed;
  }
  private observePendingToolResult(toolUseId: string): boolean {
    if (this.binding?.pending?.id !== toolUseId) return false;
    if (!this.consumed)
      throw new Error(
        "SDK resolved the saved call without applying its approval hook.",
      );
    if (this.frontendResult !== undefined && !this.delivered)
      throw new Error("SDK omitted the submitted frontend result.");
    delete this.binding.pending;
    return true;
  }
  private deferredChildEntries() {
    const pendingId = this.binding?.pending?.id;
    const children = new Map<
      string,
      SDKDeferredToolUse & { parentToolUseId: string; deferred: true }
    >();
    for (const [key, child] of this.childTools) {
      if (
        this.deferredTools.has(child.id) ||
        this.hostDeferredTools.has(key) ||
        child.id === pendingId ||
        child.deferred
      )
        children.set(key, { ...child, deferred: true });
    }
    return children;
  }
  private recordUnsupportedPendingTools() {
    const children = [...this.deferredChildEntries().values()];
    const childIds = new Set(children.map((child) => child.id));
    this.binding!.unsupportedPendingTools = [
      ...[...this.deferredTools]
        .filter(([id]) => !childIds.has(id))
        .map(([, tool]) => tool),
      ...children,
    ];
    this.retainedBatch ||= this.deferredTools.size > 1;
    // Child identities are diagnostic, never parent-session resume targets.
    if (this.binding!.pending && childIds.has(this.binding!.pending.id))
      delete this.binding!.pending;
  }
  observe(
    sessionId: string,
    profile: string,
    result?: {
      stop_reason?: string | null;
      deferred_tool_use?: SDKDeferredToolUse;
      is_error?: boolean;
    },
  ) {
    if (this.failure) throw new Error(this.failure);
    if (this.binding && sessionId !== this.binding.sessionId)
      throw new Error("SDK changed the original session UUID during resume.");
    this.binding ??= { sessionId, profile };
    if (this.tools.length || this.binding.frontendTools)
      this.binding.frontendTools = structuredClone(this.tools);
    if (!result) {
      if (this.deferredChildEntries().size)
        this.recordUnsupportedPendingTools();
      return;
    }
    if (result.stop_reason === "tool_deferred_unavailable")
      throw new Error(
        "Deferred tool is unavailable. Restore the original tool/MCP configuration before resuming.",
      );
    if (result.stop_reason === "tool_deferred") {
      const pending = result.deferred_tool_use;
      if (
        !pending?.id ||
        !pending.name ||
        !pending.input ||
        typeof pending.input !== "object"
      )
        throw new Error(
          "SDK deferral is missing its original tool identity/input.",
        );
      this.binding.pending = pending;
      this.deferredTools.set(pending.id, structuredClone(pending));
    } else if (!result.is_error && this.binding.pending) {
      if (this.frontendResult !== undefined && !this.delivered)
        throw new Error(
          "SDK did not deliver the submitted frontend result to the original tool.",
        );
      if (!this.consumed)
        throw new Error("SDK did not replay the saved deferred tool call.");
      delete this.binding.pending;
    }
    // Only a genuinely deferred child blocks the thread. Other open children
    // live in a subagent transcript the parent session never resumes (for
    // example background subagents or an error result mid-subagent).
    const pendingId = this.binding.pending?.id;
    const deferredChildren = new Map<
      string,
      SDKDeferredToolUse & { parentToolUseId: string; deferred: true }
    >();
    const abandoned: { key: string; id: string }[] = [];
    for (const [key, child] of this.childTools) {
      if (
        this.deferredTools.has(child.id) ||
        this.hostDeferredTools.has(key) ||
        child.id === pendingId ||
        child.deferred
      )
        deferredChildren.set(key, { ...child, deferred: true });
      else abandoned.push({ key, id: child.id });
    }
    if (abandoned.length) {
      console.info(
        "[ClaudeAdapter] Dropping unresolved subagent child tool calls at turn end; they are not deferred:",
        abandoned.map(({ id }) => id),
      );
      for (const { key, id } of abandoned) {
        this.childTools.delete(key);
        this.hostDeferredTools.delete(key);
        this.earlyParents.delete(key);
        this.abandonedChildren.add(id);
      }
    }
    if (this.deferredTools.size > 1 || deferredChildren.size) {
      this.recordUnsupportedPendingTools();
    } else if (!result.is_error || this.deferredTools.size === 0) {
      delete this.binding.unsupportedPendingTools;
      this.retainedBatch = false;
    }
  }
}
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ak = Object.keys(a),
    bk = Object.keys(b);
  return (
    ak.length === bk.length &&
    ak.every(
      (k) =>
        Object.prototype.hasOwnProperty.call(b, k) &&
        sameJson(
          (a as Record<string, unknown>)[k],
          (b as Record<string, unknown>)[k],
        ),
    )
  );
}

/** Read-only diagnostic for legacy bindings that retained only the SDK's last call. */
export function unresolvedToolUses(
  messages: { message: unknown }[],
): SDKDeferredToolUse[] {
  const pending = new Map<string, SDKDeferredToolUse>();
  for (const { message } of messages) {
    if (
      !message ||
      typeof message !== "object" ||
      !("content" in message) ||
      !Array.isArray(message.content)
    )
      continue;
    for (const block of message.content) {
      if (
        block?.type === "tool_use" &&
        typeof block.id === "string" &&
        typeof block.name === "string" &&
        block.input &&
        typeof block.input === "object"
      )
        pending.set(
          block.id,
          structuredClone({
            id: block.id,
            name: block.name,
            input: block.input,
          }),
        );
      else if (block?.type === "tool_result") pending.delete(block.tool_use_id);
    }
  }
  return [...pending.values()];
}
