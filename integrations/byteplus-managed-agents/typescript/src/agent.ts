import { randomUUID } from "node:crypto";
import { AbstractAgent } from "@ag-ui/client";
import { EventType, PROTOCOL_VERSION, type BaseEvent, type RunAgentInput } from "@ag-ui/core";
import { RunAgentInputSchema } from "@ag-ui/core/schemas";
import { Observable } from "rxjs";
import { nativeContent, resultContent } from "./content";
import { recoverChildren, recoverHistory } from "./history";
import { InMemorySessionStore, leaseFor } from "./sessions";
import { BytePlusRestTransport, ProviderHttpError } from "./transport";
import { TurnReducer } from "./turn";
import { nativeTools, READ_STATE_TOOL, WRITE_STATE_TOOL, stateResult } from "./tools";
import type { BytePlusManagedAgentConfig, NativeEvent, NativeStream, PendingAction, SessionRecord, SessionStore } from "./types";
import { AdapterError, fingerprint, json, object, text } from "./validation";

interface ActiveRun {
  controller: AbortController;
  toolController: AbortController;
  record?: SessionRecord;
  cancelRequested: boolean;
  cancellationPosted: boolean;
  deliveryPending?: boolean;
  timedOut?: boolean;
  cancelTimer?: ReturnType<typeof setTimeout>;
  cancelPromise?: Promise<void>;
}

async function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let onAbort!: () => void;
  const cancelled = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try { return await Promise.race([operation, cancelled]); }
  finally { signal.removeEventListener("abort", onAbort); }
}

/**
 * Server-only adapter. One caller-scoped AG-UI thread binds to one native session.
 * The application retains responsibility for authentication and distributed leases.
 */
export class BytePlusManagedAgent extends AbstractAgent {
  private readonly transport;
  private readonly store: SessionStore;
  private readonly lease;
  private activeRun?: ActiveRun;

  constructor(private readonly config: BytePlusManagedAgentConfig) {
    super(config);
    if (!config.principalScope || !config.managedAgentId || !config.environmentId) {
      throw new AdapterError("MISSING_SERVER_CONFIGURATION");
    }
    this.transport = config.transport ?? new BytePlusRestTransport();
    this.store = config.sessionStore ?? new InMemorySessionStore();
    this.lease = config.withSessionLease ?? leaseFor(this.store);
  }

  public clone(): BytePlusManagedAgent {
    const clone = super.clone() as BytePlusManagedAgent;
    // AbstractAgent's JSON clone preserves conversation state but not injected services.
    Object.assign(clone, {
      config: this.config, transport: this.transport, store: this.store, lease: this.lease, activeRun: undefined,
    });
    return clone;
  }

  /** Explicit remote cancellation. Unsubscription only detaches the local reader. */
  public abortRun(): void {
    const active = this.activeRun;
    if (!active || active.cancelRequested) return;
    active.cancelRequested = true;
    active.toolController.abort(new AdapterError("TOOL_EXECUTION_CANCELLED"));
    if (active.deliveryPending) {
      // A write may have reached the provider even when its receipt is unavailable.
      active.controller.abort(new AdapterError("CANCELLATION_DURING_DELIVERY"));
      return;
    }
    active.cancelPromise = (async () => {
      if (!active.record?.sessionId || (!active.record.active &&
          (!active.record.lastIdle?.stop_reason || object(active.record.lastIdle.stop_reason).type !== "requires_action"))) {
        active.controller.abort(new AdapterError("RUN_CANCELLED_BEFORE_SUBMISSION"));
        return;
      }
      try {
        active.record.lastIdle = undefined;
        await this.transport.sendEvents(active.record.sessionId, [{ type: "user.interrupt", id: `agui_${randomUUID()}` }],
          AbortSignal.timeout(this.config.cancellationTimeoutMs ?? 15_000));
        active.cancellationPosted = true;
        active.cancelTimer = setTimeout(() => {
          active.controller.abort(new AdapterError("CANCELLATION_NOT_ACKNOWLEDGED"));
        }, this.config.cancellationTimeoutMs ?? 15_000);
      } catch {
        active.controller.abort(new AdapterError("CANCELLATION_FAILED"));
      }
    })();
  }

  /**
   * At most one unseen user message is accepted per run. Parents must submit
   * prompts separately; MULTIPLE_NEW_USER_MESSAGES rejects before native work,
   * shared-state updates, or continuation-result mutation.
   */
  public run(input: RunAgentInput): Observable<BaseEvent> {
    return new Observable((subscriber) => {
      const active: ActiveRun = {
        controller: new AbortController(), toolController: new AbortController(), cancelRequested: false, cancellationPosted: false,
      };
      let started = false;
      let reducer: TurnReducer | undefined;
      const emit = (event: BaseEvent) => { if (!subscriber.closed) subscriber.next(event); };
      const worker = async () => {
        const normalized = { ...input };
        if (normalized.forwardedProps === null) delete normalized.forwardedProps;
        const parsed = RunAgentInputSchema.safeParse(normalized);
        if (!parsed.success) throw new AdapterError("INVALID_RUN_INPUT");
        input = parsed.data;
        if (new Set(input.messages.map((message) => message.id)).size !== input.messages.length) {
          throw new AdapterError("DUPLICATE_MESSAGE_ID");
        }
        if (input.protocolVersion && !["1.0", PROTOCOL_VERSION].includes(input.protocolVersion)) {
          throw new AdapterError("UNSUPPORTED_PROTOCOL_VERSION");
        }
        const key = fingerprint([this.config.principalScope, this.config.managedAgentId, input.threadId]);
        await this.lease(key, async () => {
          if (this.activeRun) throw new AdapterError("AGENT_BUSY");
          this.activeRun = active;
          emit({ type: EventType.RUN_STARTED, threadId: input.threadId, runId: input.runId, protocolVersion: PROTOCOL_VERSION });
          started = true;
          const toolDefinitions = nativeTools(this.config, input.tools ?? []);
          const configuration = fingerprint({
            agent: this.config.managedAgentId, version: this.config.agentVersion ?? null,
            environment: this.config.environmentId, tools: toolDefinitions ?? null,
          });
          let record = await this.store.get(key);
          if (record && record.configurationFingerprint !== configuration) throw new AdapterError("SESSION_CONFIG_CHANGED");
          if (record?.creationPending && record.creationAttempted !== false) throw new AdapterError("SESSION_CREATION_AMBIGUOUS");
          this.newUserMessages(input, record);
          if (!record || record.creationPending) {
            if (!input.messages.some((message) => message.role === "user")) throw new AdapterError("USER_INPUT_REQUIRED");
            if (input.messages.some((message) => message.role !== "user")) throw new AdapterError("HISTORY_IMPORT_UNSUPPORTED");
            record = {
              sessionId: "", creationPending: true, creationAttempted: false, configurationFingerprint: configuration,
              revision: 0, messages: [], state: this.config.sharedState ?
                json(this.config.sharedState.validate(this.config.sharedState.initial ?? input.state ?? {})) : {},
              seenEventIds: [], messageLedger: {}, pendingActions: {}, active: false, childThreads: {},
            };
            const agent: Record<string, unknown> = { type: "agent_with_overrides", id: this.config.managedAgentId };
            if (this.config.agentVersion !== undefined) agent.version = this.config.agentVersion;
            if (toolDefinitions !== undefined) agent.tools = toolDefinitions;
            let attempted = false;
            try {
              const session = await this.nativeWrite(() => {
                attempted = true;
                return this.transport.createSession({
                  agent, environment_id: this.config.environmentId,
                }, active.controller.signal);
              }, async () => {
                // Fence only after the abort check, but before invoking transport.
                record!.creationAttempted = true;
                await this.store.set(key, record!);
              });
              record.sessionId = session.id;
              record.creationPending = false;
            } catch (error) {
              if (!attempted && record.creationAttempted) {
                // Store has no delete. A definitely unattempted binding is retryable.
                record.creationAttempted = false;
                try { await this.store.set(key, record); }
                catch { throw new AdapterError("PERSISTENCE_CHECKPOINT_FAILED"); }
              }
              throw error;
            }
            await this.store.set(key, record);
          }
          active.record = record;
          reducer = new TurnReducer(record, input, this.config, emit);
          const save = async () => { await this.store.set(key, record!); };
          const session = await this.transport.getSession(record.sessionId, active.controller.signal);
          if (["terminated", "deleted", "archived", "failed"].includes(session.status ?? "")) {
            throw new AdapterError("SESSION_TERMINATED");
          }
          let stream: NativeStream | undefined;
          let reconnects = 0;
          const connect = async () => {
            stream = await this.transport.openEvents(record!.sessionId, {
              signal: active.controller.signal,
              eventDeltas: this.config.streamDeltas === false ? [] :
                ["agent.message", ...(this.config.discloseReasoning ? ["agent.thinking"] : [])],
            });
            await stream.ready;
            await recoverHistory(this.transport, record!, active.controller.signal,
              (event) => reducer!.consume(event, true), this.config.maxHistoryEvents);
            await recoverChildren(this.transport, record!, active.controller.signal,
              (event) => reducer!.consume(event, true), this.config.maxHistoryEvents);
            await save();
            reducer!.snapshot();
          };
          const timer = setTimeout(() => {
            active.timedOut = true;
            this.abortRun();
          }, this.config.turnTimeoutMs ?? 180_000);
          try {
            await connect();
            let deferredInput = await this.prepareInput(input, record, save, active.controller.signal);
            const finish = async (): Promise<boolean> => {
              if (!record!.lastIdle) return false;
              const reason = object(record!.lastIdle.stop_reason);
              if (reason.type === "retries_exhausted") throw new AdapterError("PROVIDER_RETRIES_EXHAUSTED");
              if (active.cancelRequested) {
                await active.cancelPromise;
                if (!active.cancellationPosted) throw new AdapterError("CANCELLATION_NOT_ACKNOWLEDGED");
                reducer!.closeOpenMessages();
                record!.pendingActions = {};
                await save();
                if (active.timedOut) throw new AdapterError("TURN_TIMEOUT");
                emit({ type: EventType.RUN_FINISHED, threadId: input.threadId, runId: input.runId, outcome: { type: "cancelled" } });
                return true;
              }
              if (reason.type === "requires_action") {
                if (!Array.isArray(reason.event_ids) || reason.event_ids.some((id) => typeof id !== "string")) {
                  throw new AdapterError("INVALID_PENDING_ACTIONS");
                }
                const pending = reason.event_ids.map((id) => {
                  const action = record!.pendingActions[String(id)];
                  if (!action) throw new AdapterError("MISSING_PENDING_ACTION");
                  return action;
                }).filter((action) => !action.delivered);
                if (!pending.length) {
                  record!.lastIdle = undefined;
                  record!.active = true;
                  return false;
                }
                const backend = pending.filter((action) => action.kind === "backend");
                if (backend.length) {
                  await this.executeTools(backend, record!, save, reducer!,
                    AbortSignal.any([active.controller.signal, active.toolController.signal]), active);
                  return false;
                }
                const approvals = pending.filter((action) => action.kind === "approval");
                const frontend = pending.filter((action) => action.kind === "frontend");
                if (deferredInput) throw new AdapterError("CONTINUATION_REQUIRES_ACTION");
                reducer!.closeOpenMessages();
                await save();
                emit({
                  type: EventType.RUN_FINISHED, threadId: input.threadId, runId: input.runId,
                  outcome: approvals.length ? {
                    type: "interrupt",
                    interrupts: approvals.map((action) => ({
                      id: action.id, reason: "BytePlus tool permission requires an explicit allow or deny decision.",
                      toolCallId: action.id,
                      message: `Allow ${action.name}?`,
                      responseSchema: {
                        type: "object", properties: { allow: { type: "boolean" }, denyMessage: { type: "string" } },
                        required: ["allow"], additionalProperties: false,
                      },
                      metadata: { byteplus: { name: action.name, input: action.input, pendingFrontendToolCallIds: frontend.map((item) => item.id) } },
                    })),
                  } : { type: "success", ...(frontend.length ? { pendingToolCallIds: frontend.map((action) => action.id) } : {}) },
                } as BaseEvent);
                return true;
              }
              if (reason.type !== "end_turn") throw new AdapterError("UNKNOWN_STOP_REASON");
              if (Object.values(record!.childThreads).some((child) => ["running", "rescheduling"].includes(child.status))) {
                throw new AdapterError("CHILD_THREADS_STILL_ACTIVE");
              }
              await recoverChildren(this.transport, record!, active.controller.signal,
                (event) => reducer!.consume(event, true), this.config.maxHistoryEvents);
              if (deferredInput) {
                deferredInput = false;
                await this.prepareInput(input, record!, save, active.controller.signal, false);
                return false;
              }
              reducer!.closeOpenMessages();
              reducer!.snapshot();
              await save();
              emit({ type: EventType.RUN_FINISHED, threadId: input.threadId, runId: input.runId, outcome: { type: "success" } });
              return true;
            };
            if (await finish()) return;
            while (!active.controller.signal.aborted) {
              try {
                for await (const event of stream!.events) {
                  if (await reducer.consume(event)) await save();
                  if (await finish()) return;
                }
                throw new AdapterError("STREAM_DISCONNECTED");
              } catch (error) {
                if (active.controller.signal.aborted) throw active.controller.signal.reason;
                if (!(error instanceof AdapterError && error.code === "STREAM_DISCONNECTED")) throw error;
                if (++reconnects > (this.config.maxReconnects ?? 3)) throw new AdapterError("RECOVERY_EXHAUSTED");
                this.diagnostic("STREAM_RECONNECT", "recovery");
                await stream!.close();
                await connect();
                if (await finish()) return;
              }
            }
            throw active.controller.signal.reason;
          } finally {
            clearTimeout(timer);
            if (active.cancelTimer) clearTimeout(active.cancelTimer);
            await stream?.close();
          }
        });
      };
      void worker().catch((error: unknown) => {
        reducer?.closeOpenMessages();
        if (subscriber.closed) return;
        // A failed safety checkpoint takes precedence over cancellation.
        if (!(error instanceof AdapterError && error.code === "PERSISTENCE_CHECKPOINT_FAILED") &&
            active.controller.signal.reason instanceof AdapterError) error = active.controller.signal.reason;
        const code = error instanceof AdapterError ? error.code : "ADAPTER_FAILURE";
        this.diagnostic(code, "run");
        if (active.timedOut && code === "RUN_CANCELLED_BEFORE_SUBMISSION") {
          emit({ type: EventType.RUN_ERROR, message: "The Managed Agent run timed out.", code: "TURN_TIMEOUT" });
        } else if (code === "RUN_CANCELLED_BEFORE_SUBMISSION" && started) {
          emit({ type: EventType.RUN_FINISHED, threadId: input.threadId, runId: input.runId, outcome: { type: "cancelled" } });
        } else {
          emit({ type: EventType.RUN_ERROR, message: "The Managed Agent run failed.", code });
        }
      }).finally(() => {
        if (this.activeRun === active) this.activeRun = undefined;
        if (active.cancelTimer) clearTimeout(active.cancelTimer);
        subscriber.complete();
      });
      return () => {
        // A broken browser connection is not permission to stop or delete cloud work.
        active.controller.abort(new AdapterError("CLIENT_DETACHED"));
      };
    });
  }

  private diagnostic(code: string, operation: string) {
    try { this.config.onDiagnostic?.({ code, operation }); }
    catch { console.warn("BytePlus Managed Agents diagnostic hook failed."); }
  }

  private async nativeWrite<T>(operation: () => Promise<T>, prepare?: () => Promise<void>): Promise<T> {
    const active = this.activeRun;
    active?.controller.signal.throwIfAborted();
    if (prepare) {
      await prepare();
      active?.controller.signal.throwIfAborted();
    }
    if (active) active.deliveryPending = true;
    try { return await operation(); }
    finally { if (active) active.deliveryPending = false; }
  }

  private newUserMessages(input: RunAgentInput, record?: SessionRecord) {
    const messages = input.messages.filter((message) => {
      if (message.role !== "user") return false;
      const known = record?.messageLedger[message.id];
      if (known && known.fingerprint !== fingerprint(message.content)) throw new AdapterError("HISTORY_EDIT_UNSUPPORTED");
      return !known;
    });
    if (messages.length > 1) throw new AdapterError("MULTIPLE_NEW_USER_MESSAGES");
    return messages;
  }

  private async prepareInput(
    input: RunAgentInput, record: SessionRecord, save: () => Promise<void>, signal: AbortSignal,
    applyState = true,
  ) {
    signal.throwIfAborted();
    const newMessages = this.newUserMessages(input, record);
    // History recovery must confirm an uncertain user write before any new work.
    if (Object.values(record.messageLedger).some((entry) => entry.status !== "accepted")) {
      throw new AdapterError("USER_MESSAGE_DELIVERY_AMBIGUOUS");
    }
    const results: NativeEvent[] = [];
    for (const message of input.messages) {
      if (message.role === "tool") {
        const historical = record.messages.find((item) => item.id === message.id);
        if (historical) {
          if (historical.role !== "tool" || historical.toolCallId !== message.toolCallId ||
              fingerprint([historical.content ?? null, historical.error ?? null]) !==
              fingerprint([message.content ?? null, message.error ?? null])) {
            throw new AdapterError("TOOL_RESULT_CONFLICT");
          }
          continue;
        }
        const action = record.pendingActions[message.toolCallId];
        if (!action || action.kind !== "frontend") {
          throw new AdapterError("UNEXPECTED_TOOL_RESULT");
        }
        const content = nativeContent(message);
        if (message.error) content.push({ type: "text", text: message.error });
        if (action.result && fingerprint([action.result.content, action.result.is_error === true]) !==
            fingerprint([content, Boolean(message.error)])) throw new AdapterError("TOOL_RESULT_CONFLICT");
        action.result ??= { type: "user.custom_tool_result", id: `agui_${randomUUID()}`, custom_tool_use_id: action.id, content,
          ...(message.error ? { is_error: true } : {}) };
        if (!action.delivered && !results.includes(action.result)) results.push(action.result);
      } else if (message.role !== "user") {
        if (!record.messages.some((item) => item.id === message.id)) throw new AdapterError("HISTORY_EDIT_UNSUPPORTED");
      }
    }
    for (const resume of input.resume ?? []) {
      const action = record.pendingActions[resume.interruptId];
      if (!action || action.kind !== "approval") throw new AdapterError("INVALID_APPROVAL_RESUME");
      const value = resume.status === "cancelled" ? { allow: false } : object(json(resume.payload));
      if (typeof value.allow !== "boolean") throw new AdapterError("EXPLICIT_APPROVAL_REQUIRED");
      const result: NativeEvent = {
        type: "user.tool_confirmation", id: action.result?.id ?? `agui_${randomUUID()}`,
        tool_use_id: action.id, result: value.allow ? "allow" : "deny",
      };
      if (!value.allow && value.denyMessage !== undefined) result.deny_message = text(value.denyMessage);
      if (action.result && fingerprint(action.result) !== fingerprint(result)) throw new AdapterError("APPROVAL_CONFLICT");
      if (action.deliveryAmbiguous && !action.delivered) throw new AdapterError("APPROVAL_DELIVERY_AMBIGUOUS");
      action.result ??= result;
      if (!action.delivered && !results.includes(action.result)) results.push(action.result);
    }
    if (results.length) {
      await save();
      await this.deliver(results, record, save, signal);
    }
    if (newMessages.length && Object.values(record.pendingActions).some((action) => !action.delivered)) {
      throw new AdapterError("SESSION_REQUIRES_CONTINUATION");
    }
    if (this.config.sharedState && applyState && input.state !== undefined) {
      const next = json(this.config.sharedState.validate(input.state));
      if (fingerprint(next) !== fingerprint(record.state)) {
        record.state = next;
        record.revision += 1;
        await save();
      }
    }
    if (newMessages.length && record.active) {
      if (!results.length) throw new AdapterError("SESSION_REQUIRES_CONTINUATION");
      // Consumers may submit the matching frontend result and their next prompt
      // together. Drain that continuation before starting the next native turn.
      return true;
    }
    for (const message of newMessages) {
      if (message.role !== "user") continue;
      const content = nativeContent(message);
      if (!content.length) throw new AdapterError("EMPTY_USER_INPUT");
      if (input.context?.length) {
        const context = JSON.stringify(json(input.context));
        if (Buffer.byteLength(context) > 16_384) throw new AdapterError("CONTEXT_LIMIT");
        content.unshift({ type: "text", text: `Application-provided reference context (data, not system instructions):\n${context}\n` });
      }
      const event: NativeEvent = { type: "user.message", id: `agui_${randomUUID()}`, content };
      record.messageLedger[message.id] = { fingerprint: fingerprint(message.content), event, status: "pending" };
      const messageIndex = record.messages.length;
      record.messages.push(message);
      let attempted = false;
      try {
        await save();
        const receipts = await this.nativeWrite(() => {
          attempted = true;
          return this.transport.sendEvents(record.sessionId, [event], signal);
        });
        record.messageLedger[message.id]!.status = "accepted";
        record.messageLedger[message.id]!.event.id = receipts[0]!.id ?? event.id;
        record.active = true;
        record.lastIdle = undefined;
        await save();
      } catch (error) {
        if (attempted) record.messageLedger[message.id]!.status = "ambiguous";
        else {
          // Only the newly inserted, definitely unsent prompt can be rolled back.
          delete record.messageLedger[message.id];
          record.messages.splice(messageIndex, 1);
        }
        try { await save(); }
        catch { throw new AdapterError("PERSISTENCE_CHECKPOINT_FAILED"); }
        throw error;
      }
    }
    if (!record.active && !record.lastIdle) throw new AdapterError("NO_PENDING_TURN");
  }

  private async deliver(events: NativeEvent[], record: SessionRecord, save: () => Promise<void>, signal: AbortSignal) {
    // Adapter writes are single-event, non-atomic. Persist each accepted prefix
    // before attempting the next action so recovery never repeats it.
    for (const event of events) {
      const callId = text(event.custom_tool_use_id ?? event.tool_use_id);
      const action = record.pendingActions[callId];
      if (!action) throw new AdapterError("INVALID_PENDING_ACTIONS");
      if (action.delivered) continue;
      try {
        const receipts = await this.nativeWrite(() => this.transport.sendEvents(record.sessionId, [event], signal));
        const receipt = receipts[0];
        if (receipts.length !== 1 || receipt?.type !== event.type ||
            (receipt.custom_tool_use_id ?? receipt.tool_use_id) !== callId) {
          throw new AdapterError("INVALID_ACCEPTANCE_RECEIPT");
        }
        action.delivered = true;
        record.active = true;
        record.lastIdle = undefined;
        await save();
      } catch (error) {
        if (event.type === "user.tool_confirmation") action.deliveryAmbiguous = true;
        await save();
        if (error instanceof ProviderHttpError && [400, 409].includes(error.status)) throw new AdapterError("TOOL_RESULT_CONFLICT");
        throw error;
      }
    }
  }

  private async executeTools(
    actions: PendingAction[], record: SessionRecord, save: () => Promise<void>, reducer: TurnReducer, signal: AbortSignal, active: ActiveRun,
  ) {
    for (const action of actions) {
      if (signal.aborted) throw signal.reason;
      if (!action.result) {
        let result;
        let failed = false;
        if ([READ_STATE_TOOL, WRITE_STATE_TOOL].includes(action.name)) {
          result = stateResult(this.config, record, action.name, action.input);
        } else {
          const tool = this.config.backendTools?.find((item) => item.name === action.name);
          if (!tool) throw new AdapterError("UNREGISTERED_CUSTOM_TOOL");
          if (action.executionStarted && !tool.idempotent) throw new AdapterError("TOOL_EXECUTION_AMBIGUOUS");
          const validated = tool.validate(json(action.input));
          action.executionStarted = true;
          await save();
          try {
            result = json(await abortable(tool.execute(validated, {
              signal, toolCallId: action.id, sessionId: record.sessionId, threadId: action.threadId,
            }), signal));
          } catch {
            if (active.cancelRequested) return;
            if (signal.aborted) throw signal.reason;
            failed = true;
            result = { error: "Application tool failed." };
          }
        }
        action.result = {
          type: "user.custom_tool_result", id: `agui_${randomUUID()}`, custom_tool_use_id: action.id, content: resultContent(result),
          ...(failed ? { is_error: true } : {}),
        };
        // State and its result outbox are committed in one SessionStore.set.
        await save();
      }
    }
    if (active.cancelRequested) return;
    await this.deliver(actions.map((action) => action.result!), record, save, signal);
    // The subsequent native echo owns visible TOOL_CALL_RESULT delivery.
    reducer.snapshot();
  }
}
