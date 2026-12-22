import { BridgeError } from "./errors";
import { randomBytes, randomUUID } from "node:crypto";
import { EventType, type BaseEvent, type RunAgentInput } from "@ag-ui/core";
import type { Event, Message, Part } from "@opencode-ai/sdk/v2";
import { EventMapper } from "./event-mapper";
import {
  answerInterrupt,
  toInterrupt,
  type PendingInterrupt,
} from "./permissions";
import {
  sessionKey,
  type SessionRecord,
  type SessionStore,
} from "./session-store";
import type { OpenCodeTransport } from "./transport";

export interface RunContext {
  owner: string;
  directory: string;
  signal?: AbortSignal;
}
export interface BridgeOptions {
  transport: OpenCodeTransport;
  store: SessionStore;
  directory: string;
  timeoutMs?: number;
  interruptTtlMs?: number;
}
/** Each instance is bound to a trusted project directory and a private OpenCode server. */
export class OpenCodeBridge {
  constructor(private readonly options: BridgeOptions) {}
  async run(
    input: RunAgentInput,
    context: RunContext,
    emit: (event: BaseEvent) => void,
  ): Promise<void> {
    const { transport, store } = this.options;
    const controller = new AbortController();
    const signal = controller.signal;
    const cancel = () =>
      controller.abort(context.signal?.reason ?? new Error("Cancelled"));
    context.signal?.addEventListener("abort", cancel, { once: true });
    if (context.signal?.aborted) cancel();
    const timeout = setTimeout(
      () => controller.abort(new Error("Run timed out")),
      this.options.timeoutMs ?? 600_000,
    );
    let release: (() => Promise<void>) | undefined;
    let record: SessionRecord | undefined;
    let mapper: EventMapper | undefined;
    let key: string | undefined;
    let ownsActive = false;
    let finished = false;
    emit({
      type: EventType.RUN_STARTED,
      threadId: input.threadId,
      runId: input.runId,
    });
    const finish = (outcome: Record<string, unknown>) => {
      finished = true;
      emit({
        type: EventType.RUN_FINISHED,
        threadId: input.threadId,
        runId: input.runId,
        outcome,
      });
    };
    try {
      signal.throwIfAborted();
      if (context.directory !== this.options.directory)
        throw new BridgeError("Project directory is not authorized");
      if (input.tools?.length)
        throw new BridgeError("Client-defined tools are not supported");
      if (
        input.context?.length ||
        (input.state && Object.keys(input.state).length)
      )
        throw new BridgeError("Shared state and context are not supported");
      key = sessionKey(context.owner, input.threadId, context.directory);
      release = await store.acquire(key);
      record = await store.read(key);
      const resume = input.resume?.length ? input.resume : undefined;
      if (
        record?.pending?.some(
          (pending) => Date.parse(pending.expiresAt) <= Date.now(),
        )
      ) {
        ownsActive = true;
        await transport.abort(record.sessionID);
        delete record.active;
        delete record.pending;
        delete record.mapper;
        await store.write(key, record);
        ownsActive = false;
        if (resume)
          throw new BridgeError("Interrupt expired; OpenCode run aborted");
      }
      if (resume && (!record?.pending?.length || resume.length !== 1))
        throw new BridgeError(
          "Exactly one stored interrupt answer is required to resume",
        );
      if (
        resume &&
        input.messages.some(
          (m) => m.role === "user" && !record!.consumed.includes(m.id),
        )
      )
        throw new BridgeError(
          "Do not submit a new user turn with an interrupt answer",
        );
      if (record?.active && !record.pending?.length)
        throw new BridgeError(
          "Previous run requires recovery; streaming resume is unsupported",
        );
      if (record?.pending?.length && !resume)
        throw new BridgeError(
          "Answer the pending interrupt before sending another turn",
        );
      let user: { id: string; content: string } | undefined;
      if (!resume) {
        const messages = input.messages.filter((m) => m.role === "user");
        const newMessages = messages.filter(
          (m) => !record?.consumed.includes(m.id),
        );
        if (newMessages.length !== 1)
          throw new BridgeError(
            "Supply exactly one new user message; history import is unsupported",
          );
        const candidate = newMessages[0];
        if (typeof candidate.content !== "string" || !candidate.content.trim())
          throw new BridgeError("Only nonempty user text is supported");
        if (
          input.messages.some(
            (m) =>
              m.role !== "user" &&
              m.role !== "assistant" &&
              m.role !== "tool" &&
              m.role !== "system" &&
              m.role !== "developer",
          )
        )
          throw new BridgeError("Unsupported message role");
        user = { id: candidate.id, content: candidate.content };
      }
      const stream = await transport.subscribe(signal);
      if (!record) {
        record = { sessionID: await transport.create(signal), consumed: [] };
        await store.write(key, record);
      }
      mapper = new EventMapper(
        emit,
        input.messages,
        resume ? record.mapper : undefined,
      );
      const known = new Set<string>();
      const parts = new Map<string, Part>();
      const seen = new Set<string>();
      const buffered: Event[] = [];
      const correlate = (info: Message) => {
        if (
          info.sessionID !== record!.sessionID ||
          info.role !== "assistant" ||
          info.parentID !== record!.active?.messageID
        )
          return false;
        known.add(info.id);
        return true;
      };
      const synchronize = async () => {
        const messages = await transport.messages(record!.sessionID, signal);
        for (const message of messages)
          if (correlate(message.info)) {
            for (const part of message.parts) {
              parts.set(part.id, part);
              mapper!.part(part);
            }
          }
        return messages;
      };
      const addPending = (candidate: PendingInterrupt) => {
        const pending = record!.pending ?? [];
        if (
          candidate.request.sessionID === record!.sessionID &&
          !pending.some(
            (item) =>
              item.kind === candidate.kind &&
              item.request.id === candidate.request.id,
          )
        ) {
          pending.push(candidate);
          record!.pending = pending;
        }
        return record!.pending ?? [];
      };
      const expiresAt = () =>
        new Date(
          Date.now() + (this.options.interruptTtlMs ?? 300_000),
        ).toISOString();
      const collectPending = async (reconcile = false) => {
        const [permissions, questions] = await Promise.all([
          transport.permissions(signal),
          transport.questions(signal),
        ]);
        if (reconcile && record!.pending?.length) {
          const livePermissions = new Set(
            permissions
              .filter((request) => request.sessionID === record!.sessionID)
              .map((request) => request.id),
          );
          const liveQuestions = new Set(
            questions
              .filter((request) => request.sessionID === record!.sessionID)
              .map((request) => request.id),
          );
          record!.pending = record!.pending.filter((item) =>
            item.kind === "permission"
              ? livePermissions.has(item.request.id)
              : liveQuestions.has(item.request.id),
          );
          if (!record!.pending.length) delete record!.pending;
        }
        for (const request of permissions)
          addPending({
            kind: "permission",
            request,
            id: randomUUID(),
            expiresAt: expiresAt(),
          });
        for (const request of questions)
          addPending({
            kind: "question",
            request,
            id: randomUUID(),
            expiresAt: expiresAt(),
          });
        return record!.pending ?? [];
      };
      if (resume) {
        await synchronize();
        await collectPending();
        // Persist the uncertainty BEFORE sending a reply, so a crash never retries an approval.
        const pending = record.pending!.find(
          (item) => item.id === resume[0].interruptId,
        );
        if (!pending)
          throw new BridgeError("Unknown or already answered interrupt");
        // Validation errors keep the interrupt answerable. After sending a reply,
        // failures abort the owned turn; a failed abort retains the recovery marker.
        const denied = await answerInterrupt(
          transport,
          pending,
          resume[0],
          record.sessionID,
          signal,
          async () => {
            record!.pending = record!.pending!.filter(
              (item) => item.id !== pending.id,
            );
            if (!record!.pending.length) delete record!.pending;
            await store.write(key!, record!);
            ownsActive = true;
          },
        );
        if (denied) {
          await transport.abort(record.sessionID);
          await synchronize();
          mapper.close(true);
          delete record.active;
          delete record.pending;
          delete record.mapper;
          await store.write(key, record);
          ownsActive = false;
          finish({ type: "cancelled" });
          return;
        }
        const remaining = await collectPending(true);
        await store.write(key, record);
        if (remaining.length) {
          await synchronize();
          mapper.close();
          record.mapper = mapper.state;
          await store.write(key, record);
          ownsActive = false;
          finish({
            type: "interrupt",
            interrupts: [toInterrupt(remaining[0])],
          });
          return;
        }
      } else {
        record.active = {
          messageID: `msg_${Date.now().toString(16)}${randomBytes(12).toString("hex")}`,
          userID: user!.id,
        };
        record.consumed.push(user!.id);
        await store.write(key, record);
        ownsActive = true;
        const instructions = input.messages
          .filter((m) => m.role === "system" || m.role === "developer")
          .map((m) => m.content)
          .join("\n\n");
        await transport.prompt(
          record.sessionID,
          record.active.messageID,
          user!.content,
          signal,
          instructions || undefined,
        );
      }
      const apply = (event: Event) => {
        if (event.type === "message.part.updated") {
          const part = event.properties.part;
          if (known.has(part.messageID)) {
            parts.set(part.id, part);
            mapper!.part(part);
          } else buffered.push(event);
        } else if (
          event.type === "message.part.delta" &&
          event.properties.field === "text"
        ) {
          const p = event.properties;
          if (!known.has(p.messageID)) {
            buffered.push(event);
            return;
          }
          const part = parts.get(p.partID);
          if (part?.type === "text") {
            const updated = { ...part, text: part.text + p.delta };
            parts.set(part.id, updated);
            mapper!.part(updated);
          }
        }
      };
      for await (const event of stream) {
        signal.throwIfAborted();
        if (seen.has(event.id)) continue;
        seen.add(event.id);
        const properties = event.properties;
        if (
          !("sessionID" in properties) ||
          properties.sessionID !== record.sessionID
        )
          continue;
        if (
          event.type === "message.updated" &&
          correlate(event.properties.info)
        ) {
          const waiting = buffered.splice(0);
          for (const pending of waiting) apply(pending);
          const info = event.properties.info;
          if (info.role === "assistant" && info.error)
            throw new BridgeError("OpenCode assistant failed");
          if (
            info.role === "assistant" &&
            info.time.completed &&
            info.finish &&
            info.finish !== "tool-calls" &&
            info.finish !== "unknown"
          ) {
            const messages = await synchronize();
            const current = messages.find(
              (message) => message.info.id === info.id,
            );
            if (current) {
              let lastTool = -1;
              current.parts.forEach((part, index) => {
                if (part.type === "tool" && !part.metadata?.providerExecuted)
                  lastTool = index;
              });
              if (
                lastTool >= 0 &&
                !current.parts
                  .slice(lastTool + 1)
                  .some((part) => part.type === "text" && part.text.trim())
              )
                continue;
            }
            mapper.close();
            delete record.active;
            delete record.mapper;
            await store.write(key, record);
            ownsActive = false;
            finish({ type: "success" });
            return;
          }
        }
        apply(event);
        if (event.type === "session.error")
          throw new BridgeError("OpenCode session failed");
        if (
          event.type === "permission.asked" ||
          event.type === "question.asked"
        ) {
          const request = event.properties;
          if (request.tool && !known.has(request.tool.messageID)) continue;
          await collectPending();
          // The event can precede its appearance in the list endpoint.
          const common = { id: randomUUID(), expiresAt: expiresAt() };
          const pending =
            event.type === "permission.asked"
              ? addPending({
                  ...common,
                  kind: "permission",
                  request: event.properties,
                })
              : addPending({
                  ...common,
                  kind: "question",
                  request: event.properties,
                });
          mapper.close();
          record.pending = pending;
          record.mapper = mapper.state;
          await store.write(key, record);
          ownsActive = false;
          finish({
            type: "interrupt",
            interrupts: [toInterrupt(pending[0])],
          });
          return;
        }
      }
      throw new BridgeError(
        "OpenCode event stream ended; streaming resume is unsupported",
      );
    } catch (error) {
      if (ownsActive && record && key) {
        try {
          await transport.abort(record.sessionID);
          delete record.active;
          delete record.pending;
          delete record.mapper;
          await store.write(key, record);
        } catch {
          /* Leave the durable active marker: explicit recovery is required. */
        }
      }
      mapper?.close(ownsActive);
      if (!finished) {
        // Do not expose SDK errors, provider credentials, prompts, or paths.
        const safe =
          error instanceof BridgeError ? error.message : "OpenCode run failed";
        if (context.signal?.aborted) finish({ type: "cancelled" });
        else
          emit({
            type: EventType.RUN_ERROR,
            message: safe,
            code: signal.aborted ? "TIMEOUT" : "OPENCODE_ERROR",
          });
      }
    } finally {
      clearTimeout(timeout);
      context.signal?.removeEventListener("abort", cancel);
      controller.abort();
      await release?.();
    }
  }
}
