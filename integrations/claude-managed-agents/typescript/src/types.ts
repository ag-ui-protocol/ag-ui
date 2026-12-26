import type Anthropic from "@anthropic-ai/sdk";
import type { BetaManagedAgentsSessionEvent } from "@anthropic-ai/sdk/resources/beta/sessions/events";
import type { StateCommit } from "./state";
import type { AgentConfig } from "@ag-ui/client";

/**
 * A tool the agent may call, executed on this server rather than in the
 * browser. Registered on the managed agent as a `custom` tool; when the
 * agent calls it we run `handler`, stream the call and result to the UI,
 * and post the result back into the session.
 */
export interface BackendCustomTool {
  name: string;
  description: string;
  /** JSON Schema for the tool input. */
  parameters: Record<string, unknown>;
  handler: (input: unknown) => Promise<string> | string;
}

/** What a swallowed failure was doing when it failed. */
export type ManagedAgentsErrorContext = {
  /** Stable identifier for the operation, e.g. `"interrupt"`. */
  operation: string;
  sessionId?: string;
  threadId?: string;
};

/**
 * Notified when a best-effort operation fails. These failures are deliberately
 * swallowed — they must not fail the run — but without a hook they are also
 * invisible, leaving an operator with a wedged thread and nothing in the logs.
 *
 * May be `async`: the returned promise is awaited where the caller is already
 * awaiting, and its rejection is absorbed either way. A synchronous throw is
 * absorbed too. Nothing the hook does can fail a run.
 */
export type ManagedAgentsErrorHandler = (
  error: unknown,
  context: ManagedAgentsErrorContext,
) => void | Promise<void>;

/** Recovery state derived from a completed traversal of one native root timeline. */
export interface RecoveryCheckpoint {
  version: 1;
  sessionId: string;
  processedAt: string;
  /** IDs at the inclusive lower bound, in their native order. The last is the anchor. */
  boundaryIds: string[];
  pending: BetaManagedAgentsSessionEvent[];
  answeredIds: string[];
  stateToolIds: string[];
  sharedState?: StateCommit;
  runtimeContext?: string;
  running?: boolean;
}

/** Persistent mapping between an AG-UI thread and a managed session. */
export interface SessionRecord {
  sessionId: string;
  /** Last successfully delivered runtime context snapshot; persist across restarts. */
  runtimeContext?: string;
  /** Last native-committed shared state. */
  primaryThreadId?: string;
  sharedState?: StateCommit;
  sessionThreadId?: string;
  lastEventId?: string;
  /** Native history folded through this position; the UI delivery cursor can be newer. */
  recoveryCheckpoint?: RecoveryCheckpoint;
  /** Adopted sessions retain the tools configured by their owner. */
  preserveTools?: boolean;
  ended?: boolean;
  pendingConfirmations?: PendingConfirmation[];
  /** Native child ownership and delivery state, independent of the root cursor. */
  childToolCalls?: Record<string, string>;
  deliveredChildResultIds?: string[];
  /** Custom tool names currently registered on the session's agent. */
  toolNames: string[];
  /** Fingerprint of the canonical custom tool definitions registered on the session's agent. */
  toolDefinitionsFingerprint?: string;
  /** ID of the last user message forwarded into the session. */
  lastUserMessageId?: string;
  /**
   * Custom tool calls handed to the frontend that the session is parked on.
   * The next run must answer them with `role: "tool"` messages.
   */
  pendingClientToolUseIds: string[];
}

/**
 * Where thread-to-session mappings live. The default is in-memory (lost on
 * restart, in which case a fresh session is created). Provide your own to
 * survive restarts or run multiple replicas.
 *
 * `key` is opaque: it is derived from the managed agent id and the AG-UI thread
 * id, so two agents sharing one store never adopt each other's sessions. Treat
 * it as a string to store under, not as a thread id to parse. Thread ids are
 * client-supplied, so put the endpoint behind your own authentication and use a
 * store that partitions by caller if you need multi-tenant isolation.
 */
export interface SessionStore {
  get(
    key: string,
  ): Promise<SessionRecord | undefined> | SessionRecord | undefined;
  set(key: string, record: SessionRecord): Promise<void> | void;
  delete(key: string): Promise<void> | void;
}

export interface ManagedAgentsAgentConfig extends AgentConfig {
  /** Resolve and authorize an existing native session in the current caller's scope.
   * Never return a binding solely because a client supplied a session ID.
   * Return undefined only for a genuinely new thread; throw for forbidden/missing imports.
   */
  resolveSession?: (
    threadId: string,
  ) => SessionBinding | undefined | Promise<SessionBinding | undefined>;
  /**
   * ID of the Anthropic managed agent (`agent_...`) that powers each session.
   * Named apart from AG-UI's own `agentId` so the two never collide.
   */
  managedAgentId: string;
  /** Pin an agent version; omit to use the latest at session creation. */
  agentVersion?: number;
  /** ID of the environment the agent runs in. */
  environmentId: string;
  /**
   * Anthropic client. The default reads `ANTHROPIC_API_KEY`, like
   * `new Anthropic()`, and follows no redirect. A client passed here is used as
   * it is: refusing redirects is then up to whoever built it.
   */
  client?: Anthropic;
  /**
   * Thread-to-session store. Defaults to an in-memory store. Records are keyed by
   * `managedAgentId:threadId`; see {@link SessionStore}.
   */
  sessionStore?: SessionStore;
  /** Tools the agent can call that this server executes. */
  backendTools?: BackendCustomTool[];
  /** Title for newly created sessions. Defaults to `AG-UI thread <threadId>`. */
  sessionTitle?: (threadId: string) => string;
  /**
   * Vault IDs (`vlt_...`) for stored credentials the agent may use, attached to
   * each session this agent creates. Required for MCP servers that authenticate;
   * the API only accepts them at session creation, so changing them takes effect
   * on new threads.
   */
  vaultIds?: string[];
  /**
   * When a built-in tool is gated on user confirmation (`evaluated_permission: "ask"`),
   * answer it automatically on fresh runs. `undefined` (default) exposes an
   * AG-UI approval interrupt. Reconnect always preserves explicit decisions.
   */
  toolConfirmation?: "allow" | "deny";
  /** Abort a turn that runs longer than this. Defaults to 5 minutes. */
  turnTimeoutMs?: number;
  /**
   * Notified when a best-effort operation fails (an interrupt that could not be
   * posted, a tool result that could not be delivered, a preview that had to be
   * dropped). Without it these are silent. See {@link ManagedAgentsErrorHandler}.
   */
  onError?: ManagedAgentsErrorHandler;
  /**
   * Request text and thinking previews so replies stream incrementally.
   * Set to false to receive each reply as a whole message only. Default true.
   */
  streamDeltas?: boolean;
}

export interface SessionBinding {
  sessionId: string;
  sessionThreadId?: string;
  /** Last native event already saved by the importing application. */
  lastEventId?: string;
  /** Last imported AG-UI user message ID. Needed to distinguish a new follow-up. */
  lastUserMessageId?: string;
}

export interface PendingConfirmation {
  id: string;
  toolName: string;
  sessionThreadId?: string;
}
