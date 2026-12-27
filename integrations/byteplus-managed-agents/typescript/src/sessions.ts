import { randomUUID } from "node:crypto";
import { mkdir, open, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { MessageSchema } from "@ag-ui/core/schemas";
import { z } from "zod";
import type { SessionLease, SessionRecord, SessionStore } from "./types";
import { AdapterError, fingerprint, json, object } from "./validation";

const MAX_RECORD_BYTES = 32 * 1024 * 1024;
const nativeRecord = z.object({
  type: z.string().min(1).max(128),
  id: z.string().min(1).max(512).optional(),
  created_at: z.string().optional(),
  session_thread_id: z.string().optional(),
}).passthrough();
const recordSchema = z.object({
  sessionId: z.string(),
  creationPending: z.boolean().optional(),
  creationAttempted: z.boolean().optional(),
  configurationFingerprint: z.string().min(1),
  revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  primaryThreadId: z.string().optional(),
  messages: z.array(z.unknown().refine((value) => MessageSchema.safeParse(value).success)),
  state: z.unknown().refine((value) => value !== undefined),
  seenEventIds: z.array(z.string()),
  recoveryCheckpoint: z.string().refine((value) => Number.isFinite(Date.parse(value))).optional(),
  messageLedger: z.record(z.object({
    fingerprint: z.string().min(1),
    event: nativeRecord.extend({ type: z.literal("user.message"), id: z.string().min(1) }),
    status: z.enum(["pending", "accepted", "ambiguous"]),
  }).passthrough()),
  pendingActions: z.record(z.object({
    id: z.string().min(1),
    kind: z.enum(["frontend", "backend", "approval"]),
    name: z.string().min(1),
    input: z.unknown().refine((value) => value !== undefined),
    threadId: z.string().optional(),
    result: nativeRecord.optional(),
    delivered: z.boolean().optional(),
    executionStarted: z.boolean().optional(),
    deliveryAmbiguous: z.boolean().optional(),
  }).passthrough()),
  active: z.boolean(),
  lastIdle: nativeRecord.extend({ type: z.literal("session.status_idle") }).optional(),
  childThreads: z.record(z.object({
    agentId: z.string(),
    status: z.string().min(1),
    runId: z.string().optional(),
    parentThreadId: z.string().optional(),
  }).passthrough()),
  artifacts: z.array(z.object({
    id: z.string().min(1),
    name: z.string().optional(),
    mimeType: z.string().optional(),
    size: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    url: z.string().optional(),
  }).passthrough()).max(256).optional(),
}).passthrough();

function parseRecord(source: string): SessionRecord {
  try {
    const { messageLedger, ...rest } = object(JSON.parse(source));
    // User message IDs are opaque dictionary keys, including "__proto__".
    // Validate entry payloads normally and create own data properties safely.
    const record = {
      ...object(json(rest)),
      messageLedger: Object.fromEntries(Object.entries(object(messageLedger)).map(([id, entry]) => [id, json(entry)])),
    };
    if (!recordSchema.safeParse(record).success) throw new AdapterError("INVALID_SESSION_RECORD");
    const validated = record as unknown as SessionRecord;
    if (!validated.sessionId && !validated.creationPending) throw new AdapterError("INVALID_SESSION_RECORD");
    for (const [id, action] of Object.entries(validated.pendingActions)) {
      if (action.id !== id || (action.delivered && !action.result)) throw new AdapterError("INVALID_SESSION_RECORD");
      if (action.result && (action.result.type !== (action.kind === "approval" ? "user.tool_confirmation" : "user.custom_tool_result") ||
          (action.kind === "approval" ? action.result.tool_use_id : action.result.custom_tool_use_id) !== id)) {
        throw new AdapterError("INVALID_SESSION_RECORD");
      }
    }
    return validated;
  } catch {
    throw new AdapterError("INVALID_SESSION_RECORD");
  }
}

const fileLeases = new Map<string, SessionLease>();

export class InMemorySessionStore implements SessionStore {
  private records = new Map<string, SessionRecord>();

  async get(key: string) {
    const record = this.records.get(key);
    return record ? structuredClone(record) : undefined;
  }

  async set(key: string, record: SessionRecord) {
    this.records.set(key, structuredClone(record));
  }
}

/** Single-process durable example store; use a transactional store for replicas. */
export class FileSessionStore implements SessionStore {
  private readonly directory: string;

  constructor(directory: string) { this.directory = resolve(directory); }

  readonly withSessionLease: SessionLease = async (key, operation) => {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const identity = await realpath(this.directory);
    let lease = fileLeases.get(identity);
    if (!lease) {
      lease = createLocalSessionLease();
      fileLeases.set(identity, lease);
    }
    return lease(key, operation);
  };

  private path(key: string) { return join(this.directory, `${fingerprint(key)}.json`); }

  async get(key: string): Promise<SessionRecord | undefined> {
    let file;
    try {
      file = await open(this.path(key), "r");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      while (true) {
        const buffer = Buffer.alloc(64 * 1024);
        const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
        if (!bytesRead) break;
        size += bytesRead;
        if (size > MAX_RECORD_BYTES) throw new AdapterError("SESSION_STORE_LIMIT");
        chunks.push(buffer.subarray(0, bytesRead));
      }
      return parseRecord(Buffer.concat(chunks, size).toString("utf8"));
    } finally {
      await file.close();
    }
  }

  async set(key: string, record: SessionRecord) {
    const source = JSON.stringify(record);
    if (Buffer.byteLength(source) > MAX_RECORD_BYTES) throw new AdapterError("SESSION_STORE_LIMIT");
    parseRecord(source);
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const temporary = `${this.path(key)}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, source, { mode: 0o600, flag: "wx" });
      await rename(temporary, this.path(key));
    }
    catch (error) {
      try { await unlink(temporary); }
      catch (cleanup) {
        if ((cleanup as NodeJS.ErrnoException).code !== "ENOENT") throw new AggregateError([error, cleanup], "Session store write failed");
      }
      throw error;
    }
  }
}

/** Reject concurrent turns instead of queuing stale RunAgentInput snapshots. */
export function createLocalSessionLease(): SessionLease {
  const active = new Set<string>();
  return async (key, operation) => {
    if (active.has(key)) throw new AdapterError("SESSION_BUSY");
    active.add(key);
    try { return await operation(); } finally { active.delete(key); }
  };
}

const leases = new WeakMap<SessionStore, SessionLease>();

export function leaseFor(store: SessionStore): SessionLease {
  if (store instanceof FileSessionStore) return store.withSessionLease;
  let lease = leases.get(store);
  if (!lease) {
    lease = createLocalSessionLease();
    leases.set(store, lease);
  }
  return lease;
}
