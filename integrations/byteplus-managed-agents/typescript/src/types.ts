import type { AgentConfig } from "@ag-ui/client";
import type { Message, RunAgentInput } from "@ag-ui/core";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** Native additions are retained for application hooks, never forwarded as RAW. */
export interface NativeEvent {
  id?: string;
  type: string;
  created_at?: string;
  session_thread_id?: string;
  [key: string]: unknown;
}

export interface NativeSession {
  id: string;
  status?: string;
  [key: string]: unknown;
}

export interface NativeEventPage {
  data: NativeEvent[];
  next_page?: string;
}

export interface NativeStream {
  /** Resolves only after the provider sends the documented ': ready' comment. */
  ready: Promise<void>;
  events: AsyncIterable<NativeEvent>;
  close(): Promise<void>;
}

export interface ManagedAgentsTransport {
  createSession(body: Record<string, unknown>, signal: AbortSignal): Promise<NativeSession>;
  getSession(sessionId: string, signal: AbortSignal): Promise<NativeSession>;
  sendEvents(sessionId: string, events: NativeEvent[], signal: AbortSignal): Promise<NativeEvent[]>;
  openEvents(sessionId: string, options: {
    signal: AbortSignal;
    eventDeltas?: string[];
    threadId?: string;
  }): Promise<NativeStream>;
  listEvents(sessionId: string, options: {
    signal: AbortSignal;
    page?: string;
    createdAtGte?: string;
    threadId?: string;
  }): Promise<NativeEventPage>;
}

export interface PendingAction {
  id: string;
  kind: "frontend" | "backend" | "approval";
  name: string;
  input: unknown;
  threadId?: string;
  result?: NativeEvent;
  delivered?: boolean;
  executionStarted?: boolean;
  deliveryAmbiguous?: boolean;
}

export interface SessionRecord {
  sessionId: string;
  creationPending?: boolean;
  /** Only explicit false permits retrying a pending creation; legacy absence remains ambiguous. */
  creationAttempted?: boolean;
  configurationFingerprint: string;
  revision: number;
  primaryThreadId?: string;
  messages: Message[];
  state: Json;
  seenEventIds: string[];
  /** Only advanced after ALL requested history pages have been reconciled. */
  recoveryCheckpoint?: string;
  messageLedger: Record<string, {
    fingerprint: string;
    event: NativeEvent;
    status: "pending" | "accepted" | "ambiguous";
  }>;
  pendingActions: Record<string, PendingAction>;
  active: boolean;
  lastIdle?: NativeEvent;
  childThreads: Record<string, { agentId: string; status: string; runId?: string; parentThreadId?: string }>;
  artifacts?: Artifact[];
}

export interface SessionStore {
  get(key: string): Promise<SessionRecord | undefined>;
  set(key: string, record: SessionRecord): Promise<void>;
}

/** The application must supply a distributed lease when running multiple replicas. */
export type SessionLease = <T>(key: string, operation: () => Promise<T>) => Promise<T>;

export interface BackendTool {
  name: string;
  description: string;
  /** Opt in only when execute enforces idempotency at its side-effect boundary. */
  idempotent?: boolean;
  parameters: Record<string, unknown>;
  /** Rejects invalid input before side effects; returns the validated value. */
  validate(input: unknown): unknown;
  execute(input: unknown, context: {
    signal: AbortSignal;
    /** Stable idempotency key. Use this at the side-effect boundary. */
    toolCallId: string;
    sessionId: string;
    threadId?: string;
  }): Promise<Json>;
}

export interface Artifact {
  id: string;
  name?: string;
  mimeType?: string;
  size?: number;
  /** Application-owned URL; never a provider credential or unchecked native URL. */
  url?: string;
}

export interface BytePlusManagedAgentConfig extends AgentConfig {
  managedAgentId: string;
  agentVersion?: number;
  environmentId: string;
  /** Trusted authenticated server context, NOT a client-supplied forwardedProp. */
  principalScope: string;
  transport?: ManagedAgentsTransport;
  sessionStore?: SessionStore;
  withSessionLease?: SessionLease;
  backendTools?: BackendTool[];
  /** Explicit native tool policy; omission inherits the administrator's base agent. */
  nativeTools?: Record<string, unknown>[];
  streamDeltas?: boolean;
  discloseReasoning?: boolean;
  sharedState?: {
    validate(value: unknown): Json;
    /** Optional initial application state, used only for a new binding. */
    initial?: Json;
  };
  turnTimeoutMs?: number;
  cancellationTimeoutMs?: number;
  maxReconnects?: number;
  maxHistoryEvents?: number;
  resolveArtifacts?: (event: NativeEvent, context: {
    sessionId: string;
    principalScope: string;
    /** Aborted on reader detach or when the run's cancellation deadline expires. */
    signal: AbortSignal;
  }) => Promise<Artifact[]>;
  onDiagnostic?: (diagnostic: {
    code: string;
    operation: string;
  }) => void;
}

export interface TurnContext {
  input: RunAgentInput;
  record: SessionRecord;
  config: BytePlusManagedAgentConfig;
  signal: AbortSignal;
}
