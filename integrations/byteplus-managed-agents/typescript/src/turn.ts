import { EventType, type BaseEvent, type Message, type RunAgentInput } from "@ag-ui/core";
import type { BytePlusManagedAgentConfig, NativeEvent, SessionRecord } from "./types";
import { contentText } from "./content";
import { READ_STATE_TOOL, WRITE_STATE_TOOL } from "./tools";
import { abortable, AdapterError, json, nativeEvent, object, text } from "./validation";

interface Preview {
  reasoning: boolean;
  open: boolean;
  parts: Map<number, string>;
  sent: string;
  subagentRunId?: string;
}

/** Pure event translation and ledger updates. Never executes or resubmits tools. */
export class TurnReducer {
  private previews = new Map<string, Preview>();
  private activeChildren = new Map<string, string>();
  /** Current-stream starts and closes are independent of persisted native history. */
  private announcedChildren = new Map<string, boolean>();
  private seen: Set<string>;

  constructor(
    readonly record: SessionRecord,
    private readonly input: RunAgentInput,
    private readonly config: BytePlusManagedAgentConfig,
    private readonly emit: (event: BaseEvent) => void,
    private readonly signal: AbortSignal = new AbortController().signal,
  ) {
    this.seen = new Set(record.seenEventIds);
    for (const [thread, child] of Object.entries(record.childThreads)) {
      if (child.runId && ["running", "rescheduling"].includes(child.status)) this.activeChildren.set(thread, child.runId);
    }
  }

  private send(type: EventType, fields: Record<string, unknown> = {}) {
    this.emit({ type, ...fields } as BaseEvent);
  }

  private announceChild(thread: string, ancestors = new Set<string>()) {
    const run = this.activeChildren.get(thread);
    if (!run || this.announcedChildren.has(run)) return;
    if (ancestors.has(thread)) throw new AdapterError("CHILD_THREAD_CYCLE");
    ancestors.add(thread);
    const child = this.record.childThreads[thread]!;
    if (child.parentThreadId) this.announceChild(child.parentThreadId, ancestors);
    const parent = child.parentThreadId && this.activeChildren.get(child.parentThreadId);
    this.send(EventType.SUBAGENT_STARTED, {
      name: child.agentId, subagentRunId: run,
      ...(parent && this.announcedChildren.has(parent) ? { parentSubagentRunId: parent } : {}),
    });
    this.announcedChildren.set(run, true);
  }

  private childTag(event: NativeEvent): { subagentRunId?: string } {
    const thread = event.session_thread_id;
    const child = thread && this.record.childThreads[thread];
    const id = child && typeof event.turn_id === "string" ? `byteplus-child:${thread}:${event.turn_id}` :
      thread && this.activeChildren.get(thread);
    return id ? { subagentRunId: id } : {};
  }

  private attribution(event: NativeEvent) {
    if (!event.session_thread_id || !this.record.childThreads[event.session_thread_id]) return {};
    return { ...this.childTag(event), metadata: { byteplus: {
      threadId: event.session_thread_id, nativeEventId: event.id ?? null,
    } } };
  }

  private upsert(message: Message) {
    const index = this.record.messages.findIndex((item) => item.id === message.id);
    if (index < 0) this.record.messages.push(message);
    else this.record.messages[index] = message;
  }

  private start(id: string, reasoning: boolean, tag: { subagentRunId?: string } = {}) {
    const preview: Preview = { reasoning, open: false, parts: new Map(), sent: "", ...tag };
    this.previews.set(id, preview);
    return preview;
  }

  private open(id: string, preview: Preview) {
    if (preview.open) return;
    preview.open = true;
    const tag = preview.subagentRunId ? { subagentRunId: preview.subagentRunId } : {};
    if (preview.reasoning) {
      this.send(EventType.REASONING_START, { messageId: id, ...tag });
      this.send(EventType.REASONING_MESSAGE_START, { messageId: id, role: "reasoning", ...tag });
    } else {
      this.send(EventType.TEXT_MESSAGE_START, { messageId: id, role: "assistant", ...tag });
    }
  }

  private append(id: string, preview: Preview, delta: string) {
    if (!delta) return;
    this.open(id, preview);
    preview.sent += delta;
    const tag = preview.subagentRunId ? { subagentRunId: preview.subagentRunId } : {};
    this.send(preview.reasoning ? EventType.REASONING_MESSAGE_CONTENT : EventType.TEXT_MESSAGE_CONTENT, {
      messageId: id, delta, ...tag,
    });
    this.upsert({ id, role: preview.reasoning ? "reasoning" : "assistant", content: preview.sent, ...tag });
  }

  private end(id: string, preview: Preview) {
    if (!preview.open) return;
    const tag = preview.subagentRunId ? { subagentRunId: preview.subagentRunId } : {};
    this.send(preview.reasoning ? EventType.REASONING_MESSAGE_END : EventType.TEXT_MESSAGE_END, { messageId: id, ...tag });
    if (preview.reasoning) this.send(EventType.REASONING_END, { messageId: id, ...tag });
    preview.open = false;
  }

  snapshot() {
    this.send(EventType.MESSAGES_SNAPSHOT, { messages: structuredClone(this.record.messages) });
    if (this.config.sharedState) this.send(EventType.STATE_SNAPSHOT, { snapshot: structuredClone(this.record.state) });
    if (this.record.artifacts?.length) this.send(EventType.CUSTOM, {
      name: "byteplus.artifacts", value: { artifacts: structuredClone(this.record.artifacts) },
    });
    if (Object.keys(this.record.childThreads).length) this.send(EventType.CUSTOM, {
      name: "byteplus.subagents", value: { threads: structuredClone(this.record.childThreads) },
    });
    for (const thread of this.activeChildren.keys()) this.announceChild(thread);
  }

  closeOpenMessages() {
    for (const [id, preview] of this.previews) this.end(id, preview);
  }

  private toolCall(event: NativeEvent, replay: boolean) {
    const id = text(event.id);
    const name = text(event.name);
    const input = json(event.input ?? {});
    if (event.type === "agent.custom_tool_use") {
      const backend = this.config.backendTools?.some((tool) => tool.name === name) ||
        (this.config.sharedState && [READ_STATE_TOOL, WRITE_STATE_TOOL].includes(name));
      const frontend = this.input.tools?.some((tool) => tool.name === name);
      if (!backend && !frontend) throw new AdapterError("UNREGISTERED_CUSTOM_TOOL");
      this.record.pendingActions[id] ??= {
        id, name, input, kind: backend ? "backend" : "frontend", threadId: event.session_thread_id,
      };
    } else if (event.evaluated_permission === "ask") {
      this.record.pendingActions[id] ??= {
        id, name, input, kind: "approval", threadId: event.session_thread_id,
      };
    }
    const messageId = `byteplus-tools:${typeof event.turn_id === "string" ? event.turn_id : id}`;
    let message = this.record.messages.find((item) => item.id === messageId);
    if (!message || message.role !== "assistant") {
      message = { id: messageId, role: "assistant", toolCalls: [], ...this.attribution(event) };
      this.record.messages.push(message);
    }
    message.toolCalls ??= [];
    if (!message.toolCalls.some((call) => call.id === id)) {
      message.toolCalls.push({ id, type: "function", function: { name, arguments: JSON.stringify(input) } });
    }
    if (!replay) {
      const tag = this.childTag(event);
      this.send(EventType.TOOL_CALL_START, { toolCallId: id, toolCallName: name, parentMessageId: messageId, ...tag });
      this.send(EventType.TOOL_CALL_ARGS, { toolCallId: id, delta: JSON.stringify(input), ...tag });
      this.send(EventType.TOOL_CALL_END, { toolCallId: id, ...tag });
    }
  }

  async consume(event: NativeEvent, replay = false): Promise<boolean> {
    if (event.type === "event_start") {
      if (replay) return false;
      const inner = nativeEvent(event.event);
      if (!inner.id || !["agent.message", "agent.thinking"].includes(inner.type)) {
        throw new AdapterError("INVALID_PREVIEW");
      }
      if (this.seen.has(inner.id)) return false;
      if (inner.type === "agent.thinking" && !this.config.discloseReasoning) return false;
      const id = `byteplus:${inner.id}`;
      if (!this.previews.has(id)) this.start(id, inner.type === "agent.thinking", this.childTag(inner));
      return false;
    }
    if (event.type === "event_delta") {
      if (replay) return false;
      const nativeId = text(event.event_id);
      if (this.seen.has(nativeId)) return false;
      const id = `byteplus:${nativeId}`;
      const preview = this.previews.get(id);
      if (!preview) return false; // A reconnect can start after the provisional start frame.
      const delta = object(event.delta);
      const content = object(delta.content);
      if (delta.type !== "content_delta" || content.type !== "text" ||
          !Number.isInteger(delta.index) || Number(delta.index) < 0) throw new AdapterError("INVALID_PREVIEW");
      const index = Number(delta.index);
      preview.parts.set(index, (preview.parts.get(index) ?? "") + text(content.text));
      const combined = [...preview.parts.entries()].sort(([a], [b]) => a - b).map(([, part]) => part).join("");
      if (combined.startsWith(preview.sent)) this.append(id, preview, combined.slice(preview.sent.length));
      return false;
    }
    if (!event.id) throw new AdapterError("MISSING_NATIVE_EVENT_ID");
    if (this.seen.has(event.id)) return false;
    if (this.record.seenEventIds.length >= (this.config.maxHistoryEvents ?? 20_000)) {
      throw new AdapterError("HISTORY_LIMIT");
    }
    switch (event.type) {
      case "agent.message":
      case "agent.thinking": {
        if (event.type === "agent.thinking" && !this.config.discloseReasoning) break;
        const id = `byteplus:${event.id}`;
        const reasoning = event.type === "agent.thinking";
        const canonical = contentText(event.content);
        const preview = this.previews.get(id) ?? this.start(id, reasoning, this.childTag(event));
        if (!replay) {
          if (canonical.startsWith(preview.sent)) this.append(id, preview, canonical.slice(preview.sent.length));
        }
        this.end(id, preview);
        this.upsert({ id, role: reasoning ? "reasoning" : "assistant", content: canonical, ...this.attribution(event) });
        // The complete event is authoritative. Repair this ID, never append a replacement message.
        if (!replay && canonical !== preview.sent) this.snapshot();
        this.previews.delete(id);
        break;
      }
      case "user.message": {
        const entry = Object.entries(this.record.messageLedger).find(([, item]) => item.event.id === event.id);
        if (entry) {
          if (entry[1].status !== "accepted") {
            this.record.active = true;
            this.record.lastIdle = undefined;
          }
          entry[1].status = "accepted";
        } else {
          this.upsert({ id: `byteplus:${event.id}`, role: "user", content: contentText(event.content), ...this.attribution(event) });
        }
        break;
      }
      case "agent.custom_tool_use":
      case "agent.tool_use":
      case "agent.mcp_tool_use":
        this.toolCall(event, replay);
        break;
      case "user.custom_tool_result":
      case "user.tool_result":
      case "agent.tool_result":
      case "agent.mcp_tool_result": {
        const callId = text(event.custom_tool_use_id ?? event.tool_use_id ?? event.mcp_tool_use_id);
        const content = contentText(event.content ?? []);
        const messageId = `byteplus:${event.id}`;
        this.upsert({ id: messageId, role: "tool", toolCallId: callId, content,
          ...(event.is_error === true ? { error: "The native tool reported failure." } : {}),
          ...this.attribution(event) });
        if (this.record.pendingActions[callId]) this.record.pendingActions[callId]!.delivered = true;
        if (!replay) this.send(EventType.TOOL_CALL_RESULT, { messageId, toolCallId: callId, content, ...this.childTag(event) });
        break;
      }
      case "user.tool_confirmation": {
        const callId = text(event.tool_use_id);
        const action = this.record.pendingActions[callId];
        if (action) {
          action.delivered = true;
          action.deliveryAmbiguous = false;
        }
        break;
      }
      case "session.status_running":
        this.record.active = true;
        this.record.lastIdle = undefined;
        break;
      case "session.status_idle":
        this.record.active = false;
        this.record.lastIdle = event;
        break;
      case "session.status_rescheduled":
        this.record.active = true;
        break;
      case "session.deleted":
      case "session.status_terminated":
        throw new AdapterError("SESSION_TERMINATED");
      case "session.error": {
        const error = object(event.error);
        const retry = error.retry_status ? object(error.retry_status) : undefined;
        if (!retry || retry.type !== "retrying") throw new AdapterError("PROVIDER_TURN_ERROR");
        break;
      }
      case "session.thread_created": {
        const thread = text(event.session_thread_id);
        if (!event.parent_thread_id) {
          this.record.primaryThreadId = thread;
        } else {
          this.record.childThreads[thread] = { agentId: text(event.agent_name), status: "created", parentThreadId: text(event.parent_thread_id) };
        }
        break;
      }
      case "session.thread_status_running": {
        const thread = text(event.session_thread_id);
        if (thread === this.record.primaryThreadId) break;
        const run = `byteplus-child:${thread}:${text(event.turn_id)}`;
        this.activeChildren.set(thread, run);
        this.record.childThreads[thread] = { ...this.record.childThreads[thread], agentId: text(event.agent_name), status: "running", runId: run };
        if (!replay) this.announceChild(thread);
        break;
      }
      case "session.thread_status_idle":
      case "session.thread_status_terminated": {
        const thread = text(event.session_thread_id);
        if (thread === this.record.primaryThreadId) break;
        const run = this.activeChildren.get(thread);
        if (run && this.announcedChildren.get(run) === true) {
          // Recovery may close an invocation announced earlier in this stream.
          this.announcedChildren.set(run, false);
          const reason = event.stop_reason ? object(event.stop_reason) : undefined;
          if (reason?.type === "end_turn" || reason?.type === "requires_action") {
            this.send(EventType.SUBAGENT_FINISHED, {
              subagentRunId: run, outcome: { type: reason.type === "end_turn" ? "success" : "suspended" },
            });
          } else {
            this.send(EventType.SUBAGENT_ERROR, { subagentRunId: run, message: "The child thread failed.", code: "CHILD_THREAD_FAILED" });
          }
        }
        this.activeChildren.delete(thread);
        if (this.record.childThreads[thread]) this.record.childThreads[thread]!.status =
          event.type === "session.thread_status_terminated" ? "terminated" : "idle";
        break;
      }
      case "session.thread_status_rescheduled": {
        const thread = text(event.session_thread_id);
        if (this.record.childThreads[thread]) this.record.childThreads[thread]!.status = "rescheduling";
        break;
      }
      case "agent.thread_message_received":
      case "agent.thread_message_sent":
        if (!replay) this.send(EventType.CUSTOM, {
          name: "byteplus.thread_message",
          value: { type: event.type, threadId: event.session_thread_id ?? null,
            fromThreadId: event.from_session_thread_id ?? null, toThreadId: event.to_session_thread_id ?? null,
            content: contentText(event.content ?? []) },
        });
        break;
    }
    if (this.config.resolveArtifacts && ["agent.message", "agent.tool_result", "user.custom_tool_result"].includes(event.type)) {
      const artifacts = await abortable(() => this.config.resolveArtifacts!(event, {
        sessionId: this.record.sessionId, principalScope: this.config.principalScope, signal: this.signal,
      }), this.signal);
      if (artifacts.length) {
        json(artifacts);
        for (const artifact of artifacts) {
          if (artifact.url) {
            const url = new URL(artifact.url, "https://application.invalid");
            if (url.protocol !== "https:" || url.username || url.password) throw new AdapterError("UNSAFE_ARTIFACT_URL");
          }
          if (artifact.size !== undefined && (!Number.isSafeInteger(artifact.size) || artifact.size < 0)) {
            throw new AdapterError("INVALID_ARTIFACT_METADATA");
          }
        }
        this.record.artifacts ??= [];
        for (const artifact of artifacts) {
          text(artifact.id);
          const index = this.record.artifacts.findIndex((item) => item.id === artifact.id);
          if (index < 0) this.record.artifacts.push(artifact);
          else this.record.artifacts[index] = artifact;
        }
        if (this.record.artifacts.length > 256) throw new AdapterError("ARTIFACT_LIMIT");
        if (!replay) this.send(EventType.CUSTOM, { name: "byteplus.artifacts", value: { artifacts } });
      }
    }
    // Only acknowledge an event after translation and application hooks succeed.
    this.seen.add(event.id);
    this.record.seenEventIds.push(event.id);
    return true;
  }
}
