import {
  AbstractAgent,
  type RunAgentInput,
  type BaseEvent,
  type Message,
  type ToolMessage,
  type Tool,
  EventType,
  type RunStartedEvent,
  type RunFinishedEvent,
  type RunErrorEvent,
  type TextMessageStartEvent,
  type TextMessageContentEvent,
  type TextMessageEndEvent,
  type ToolCallStartEvent,
  type ToolCallArgsEvent,
  type ToolCallEndEvent,
  type ToolCallResultEvent,
  type StepStartedEvent,
  type StepFinishedEvent,
  type MessagesSnapshotEvent,
  type RawEvent,
  PROTOCOL_VERSION,
  contentHasMedia,
  contentToText,
  fetchWithoutRedirects,
} from "@ag-ui/client";
import { Observable } from "rxjs";
import type { AgentCapabilities } from "@ag-ui/core";
import { globalFetch } from "./global-fetch";

const IAM_TOKEN_URL = "https://iam.cloud.ibm.com/identity/token";
const FETCH_TIMEOUT_MS = 120_000;
const MAX_BUFFER_SIZE = 1024 * 1024; // 1MB

export interface WatsonxAgentConfig {
  region: string;
  instanceId: string;
  agentId: string;
  apiKey?: string;
  bearerToken?: string;
  /**
   * Instance URL to send chat requests to, in place of the one derived from
   * `region` and `instanceId`
   * (`https://api.{region}.watson-orchestrate.cloud.ibm.com/instances/{instanceId}`).
   * Use it for a private endpoint or an OpenAI-compatible mock.
   */
  baseUrl?: string;
  /**
   * Declares that the global `fetch` does not follow redirects itself. On
   * React Native, and wherever the whatwg-fetch polyfill is installed, fetch
   * ignores `redirect: "manual"`, so the agent refuses to send a request
   * unless this is true. Set it only after replacing the global `fetch` with
   * one that returns the 3xx instead of following it (for example, one over a
   * native HTTP client with redirects turned off); with any other fetch, a
   * redirect re-sends the credentials and the body to the redirect target.
   */
  fetchHonorsManualRedirect?: boolean;
}

export class WatsonxAgent extends AbstractAgent {
  /**
   * Declares this agent's framework. A host reads `identity.type` to tell
   * which framework an agent runs on; a bundler can rename the class, so the
   * class name cannot tell it. Other capabilities stay undeclared, which AG-UI
   * reads as unknown, not as unsupported.
   */
  override async getCapabilities(): Promise<AgentCapabilities> {
    return { identity: { type: "watsonx" } };
  }

  private region: string;
  private instanceId: string;
  private watsonxAgentId: string;
  private apiKey?: string;
  private baseUrlOverride?: string;
  private fetchHonorsManualRedirect: boolean;
  private cachedToken?: string;
  private tokenExpiresAt = 0;
  private tokenRefreshPromise?: Promise<string>;
  private activeAbortController?: AbortController;
  private stepInProgress = false;

  constructor(config: WatsonxAgentConfig) {
    super({ agentId: config.agentId });
    if (!config.apiKey && !config.bearerToken) {
      throw new Error("WatsonxAgent requires either apiKey or bearerToken");
    }
    this.region = config.region;
    this.instanceId = config.instanceId;
    this.watsonxAgentId = config.agentId;
    this.apiKey = config.apiKey;
    this.baseUrlOverride = config.baseUrl?.replace(/\/+$/, "");
    this.fetchHonorsManualRedirect = config.fetchHonorsManualRedirect ?? false;
    this.cachedToken = config.bearerToken;
    if (config.bearerToken) {
      this.tokenExpiresAt = Date.now() + 55 * 60 * 1000;
    }
  }

  private get baseUrl(): string {
    if (this.baseUrlOverride) return this.baseUrlOverride;
    return `https://api.${this.region}.watson-orchestrate.cloud.ibm.com/instances/${this.instanceId}`;
  }

  private async getToken(): Promise<string> {
    if (this.cachedToken && Date.now() < this.tokenExpiresAt) {
      return this.cachedToken;
    }

    if (!this.apiKey) {
      throw new Error(
        "watsonx: bearer token expired and no apiKey provided for refresh",
      );
    }

    if (!this.tokenRefreshPromise) {
      this.tokenRefreshPromise = this.refreshToken().finally(() => {
        this.tokenRefreshPromise = undefined;
      });
    }
    return this.tokenRefreshPromise;
  }

  private async refreshToken(): Promise<string> {
    const response = await fetchWithoutRedirects(
      globalFetch,
      IAM_TOKEN_URL,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: `grant_type=urn:ibm:params:oauth:grant-type:apikey&apikey=${encodeURIComponent(this.apiKey!)}`,
      },
      { fetchHonorsManualRedirect: this.fetchHonorsManualRedirect },
    );

    if (!response.ok) {
      throw new Error(
        `watsonx IAM token exchange failed: HTTP ${response.status}`,
      );
    }

    const data = await response.json();
    if (!data.access_token || typeof data.access_token !== "string") {
      throw new Error("watsonx IAM response missing access_token");
    }
    if (!data.expiration || typeof data.expiration !== "number") {
      throw new Error("watsonx IAM response missing expiration");
    }
    const token: string = data.access_token;
    this.cachedToken = token;
    this.tokenExpiresAt = data.expiration * 1000 - 60_000;
    return token;
  }

  run(input: RunAgentInput): Observable<BaseEvent> {
    return new Observable<BaseEvent>((subscriber) => {
      const abortController = new AbortController();
      this.activeAbortController = abortController;
      this.stream(input, subscriber, abortController.signal)
        .then(() => subscriber.complete())
        .catch((err) => {
          if (this.stepInProgress) {
            subscriber.next({
              type: EventType.STEP_FINISHED,
              stepName: "watsonx-orchestrate",
            } as StepFinishedEvent);
            this.stepInProgress = false;
          }
          const message =
            err instanceof Error
              ? `watsonx request failed: ${err.message.slice(0, 200)}`
              : "watsonx request failed";
          const errorEvent: RunErrorEvent = {
            type: EventType.RUN_ERROR,
            message,
            code: "WATSONX_ERROR",
          };
          subscriber.next(errorEvent);
          subscriber.complete();
        })
        .finally(() => {
          this.activeAbortController = undefined;
        });

      return () => abortController.abort();
    });
  }

  private async stream(
    input: RunAgentInput,
    subscriber: import("rxjs").Subscriber<BaseEvent>,
    signal: AbortSignal,
  ): Promise<void> {
    const { threadId, runId, messages } = input;

    const runStarted: RunStartedEvent = {
      type: EventType.RUN_STARTED,
      threadId,
      runId,
      protocolVersion: PROTOCOL_VERSION,
    };
    subscriber.next(runStarted);

    // Emit TOOL_CALL_RESULT for any tool messages in the input,
    // mirroring langgraph's pattern of surfacing tool results the client sent.
    for (const msg of messages) {
      if (msg.role === "tool") {
        const toolMsg = msg as ToolMessage;
        const toolResult: ToolCallResultEvent = {
          type: EventType.TOOL_CALL_RESULT,
          messageId: toolMsg.id,
          toolCallId: toolMsg.toolCallId,
          content: toolMsg.content,
          role: "tool",
        };
        subscriber.next(toolResult);
      }
    }

    const watsonxMessages = this.mapMessages(messages);

    const token = await this.getToken();

    const timeoutSignal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
    const combinedSignal = AbortSignal.any([signal, timeoutSignal]);

    const { messages: _, stream: _s, tools: _t, ...safeProps } =
      (input.forwardedProps ?? {}) as Record<string, unknown>;
    const requestBody: Record<string, unknown> = {
      ...safeProps,
      messages: watsonxMessages,
      stream: true,
    };

    if (input.tools && input.tools.length > 0) {
      requestBody.tools = input.tools.map((t: Tool) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description || "",
          parameters: t.parameters ?? {},
        },
      }));
    }

    const stepName = "watsonx-orchestrate";
    const stepStarted: StepStartedEvent = {
      type: EventType.STEP_STARTED,
      stepName,
    };
    subscriber.next(stepStarted);
    this.stepInProgress = true;

    const response = await fetchWithoutRedirects(
      globalFetch,
      `${this.baseUrl}/v1/orchestrate/${this.watsonxAgentId}/chat/completions`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "X-IBM-THREAD-ID": threadId,
        },
        body: JSON.stringify(requestBody),
        signal: combinedSignal,
      },
      { fetchHonorsManualRedirect: this.fetchHonorsManualRedirect },
    );

    if (!response.ok || !response.body) {
      throw new Error(`watsonx returned HTTP ${response.status}`);
    }

    const reader = response.body
      .pipeThrough(new TextDecoderStream())
      .getReader();

    let msgId: string | null = null;
    let msgStarted = false;
    let accumulatedContent = "";
    const activeToolCalls = new Map<
      number,
      { id: string; name: string; args: string; ended: boolean }
    >();
    // Every tool call of this run in start order. activeToolCalls is cleared
    // on finish_reason "tool_calls", so the snapshot reads from here.
    const streamedToolCalls: { id: string; name: string; args: string }[] = [];
    let buffer = "";

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += value;
        if (buffer.length > MAX_BUFFER_SIZE) {
          throw new Error("watsonx SSE buffer exceeded 1MB — aborting");
        }
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          this.processSSELine(line, subscriber, activeToolCalls, streamedToolCalls, {
            get msgId() {
              return msgId;
            },
            set msgId(v: string | null) {
              msgId = v;
            },
            get msgStarted() {
              return msgStarted;
            },
            set msgStarted(v: boolean) {
              msgStarted = v;
            },
            get accumulatedContent() {
              return accumulatedContent;
            },
            set accumulatedContent(v: string) {
              accumulatedContent = v;
            },
          });
        }
      }

      // Process remaining buffer after stream ends
      if (buffer.trim().startsWith("data:")) {
        const trimmed = buffer.trim();
        const data = trimmed.startsWith("data: ")
          ? trimmed.slice(6).trim()
          : trimmed.slice(5).trim();
        if (data && data !== "[DONE]") {
          try {
            this.processSSELine(trimmed, subscriber, activeToolCalls, streamedToolCalls, {
              get msgId() {
                return msgId;
              },
              set msgId(v: string | null) {
                msgId = v;
              },
              get msgStarted() {
                return msgStarted;
              },
              set msgStarted(v: boolean) {
                msgStarted = v;
              },
              get accumulatedContent() {
                return accumulatedContent;
              },
              set accumulatedContent(v: string) {
                accumulatedContent = v;
              },
            });
          } catch (e) {
            if (!(e instanceof SyntaxError)) throw e;
          }
        }
      }
    } finally {
      reader.releaseLock();
    }

    for (const [, tc] of activeToolCalls) {
      if (!tc.ended) {
        const toolEnd: ToolCallEndEvent = {
          type: EventType.TOOL_CALL_END,
          toolCallId: tc.id,
        };
        subscriber.next(toolEnd);
      }
    }

    if (msgStarted && msgId) {
      const msgEnd: TextMessageEndEvent = {
        type: EventType.TEXT_MESSAGE_END,
        messageId: msgId,
      };
      subscriber.next(msgEnd);
    }

    // Emit STEP_FINISHED now that streaming is complete.
    const stepFinished: StepFinishedEvent = {
      type: EventType.STEP_FINISHED,
      stepName,
    };
    subscriber.next(stepFinished);
    this.stepInProgress = false;

    // Emit MESSAGES_SNAPSHOT with the full conversation: input messages
    // plus the assistant's response — its text and its tool calls. The
    // snapshot replaces the client's messages, so leaving the tool calls out
    // would erase them before a frontend tool could run.
    const snapshotMessages: Message[] = [...messages];
    if ((accumulatedContent && msgId) || streamedToolCalls.length > 0) {
      snapshotMessages.push({
        id: msgId ?? crypto.randomUUID(),
        role: "assistant",
        ...(accumulatedContent ? { content: accumulatedContent } : {}),
        ...(streamedToolCalls.length > 0
          ? {
              toolCalls: streamedToolCalls.map((tc) => ({
                id: tc.id,
                type: "function" as const,
                function: { name: tc.name, arguments: tc.args },
              })),
            }
          : {}),
      });
    }
    const messagesSnapshot: MessagesSnapshotEvent = {
      type: EventType.MESSAGES_SNAPSHOT,
      messages: snapshotMessages,
    };
    subscriber.next(messagesSnapshot);

    const runFinished: RunFinishedEvent = {
      type: EventType.RUN_FINISHED,
      threadId,
      runId,
    };
    subscriber.next(runFinished);
  }

  private mapMessages(messages: Message[]): Record<string, unknown>[] {
    return messages.map((m) => {
      const base: Record<string, unknown> = {
        role: m.role,
        content: this.contentForPrompt(m),
      };
      if ("toolCallId" in m && m.toolCallId) {
        base.tool_call_id = m.toolCallId;
      }
      if (m.role === "tool" && m.error) {
        // watsonx has no error field, so the failure goes into the text.
        const error = `Error: ${m.error}`;
        base.content = base.content ? `${base.content}\n\n${error}` : error;
      }
      if ("toolCalls" in m && m.toolCalls) {
        base.tool_calls = m.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function" as const,
          function: {
            name: tc.function.name,
            arguments: tc.function.arguments || "",
          },
        }));
      }
      return base;
    });
  }

  /**
   * The text watsonx receives for a message. watsonx orchestrate takes a text
   * prompt, so 1.0 content parts are flattened to their text parts; media
   * parts are dropped with a warning rather than serialized into the prompt
   * (which would leak base64 data and file handles to the model).
   */
  private contentForPrompt(m: Message): unknown {
    const content = m.content;
    if (content === undefined || typeof content === "string") return content;
    if (Array.isArray(content)) {
      if (contentHasMedia(content)) {
        const dropped = [
          ...new Set(
            content.filter((p) => p.type !== "text").map((p) => p.type),
          ),
        ];
        console.warn(
          `[@ag-ui/watsonx] dropping non-text content part(s) of type(s) ${dropped.join(", ")} ` +
            `from a ${m.role} message (id ${m.id}); watsonx orchestrate only receives text`,
        );
      }
      return contentToText(content);
    }
    // Non-conversation content, e.g. an activity message's object payload.
    return JSON.stringify(content);
  }

  private processSSELine(
    line: string,
    subscriber: import("rxjs").Subscriber<BaseEvent>,
    activeToolCalls: Map<number, { id: string; name: string; args: string; ended: boolean }>,
    streamedToolCalls: { id: string; name: string; args: string }[],
    state: { msgId: string | null; msgStarted: boolean; accumulatedContent: string },
  ): void {
    // Handle both "data: " and "data:" (without trailing space)
    if (!line.startsWith("data:")) return;
    const data = line.startsWith("data: ")
      ? line.slice(6).trim()
      : line.slice(5).trim();
    if (data === "[DONE]") return;

    let chunk: Record<string, unknown>;
    try {
      chunk = JSON.parse(data);
    } catch {
      return;
    }

    // Emit a RAW event for every parsed SSE chunk, giving consumers
    // access to platform-specific data for debugging.
    const rawEvent: RawEvent = {
      type: EventType.RAW,
      event: chunk,
      source: "watsonx",
    };
    subscriber.next(rawEvent);

    const choices = chunk.choices as Array<Record<string, unknown>> | undefined;
    const choice = choices?.[0];
    if (!choice) return;

    const delta = choice.delta as Record<string, unknown> | undefined;
    if (!delta) return;

    if (delta.tool_calls) {
      const toolCalls = delta.tool_calls as Array<Record<string, unknown>>;
      for (const tc of toolCalls) {
        const idx = (tc.index as number) ?? 0;
        const fn = tc.function as Record<string, string> | undefined;

        if (tc.id && fn?.name) {
          const entry = {
            id: tc.id as string,
            name: fn.name,
            args: "",
            ended: false,
          };
          activeToolCalls.set(idx, entry);
          streamedToolCalls.push(entry);
          const toolStart: ToolCallStartEvent = {
            type: EventType.TOOL_CALL_START,
            toolCallId: tc.id as string,
            toolCallName: fn.name,
          };
          subscriber.next(toolStart);
        }

        if (fn?.arguments != null && fn.arguments !== "") {
          const active = activeToolCalls.get(idx);
          if (active) {
            active.args += fn.arguments;
            const toolArgs: ToolCallArgsEvent = {
              type: EventType.TOOL_CALL_ARGS,
              toolCallId: active.id,
              delta: fn.arguments,
            };
            subscriber.next(toolArgs);
          }
        }
      }
      // Don't return early — let the finish_reason check below run
      // in case the same chunk also carries finish_reason: "tool_calls"
    }

    if (delta.content != null && delta.content !== "") {
      if (!state.msgStarted) {
        state.msgId = crypto.randomUUID();
        const msgStart: TextMessageStartEvent = {
          type: EventType.TEXT_MESSAGE_START,
          messageId: state.msgId,
          role: "assistant",
        };
        subscriber.next(msgStart);
        state.msgStarted = true;
      }
      state.accumulatedContent += delta.content as string;
      const msgContent: TextMessageContentEvent = {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: state.msgId!,
        delta: delta.content as string,
      };
      subscriber.next(msgContent);
    }

    const finishReason = (choice as Record<string, unknown>).finish_reason;
    if (finishReason === "stop" || finishReason === "tool_calls") {
      // Close open tool calls for "tool_calls" finish reason
      if (finishReason === "tool_calls") {
        for (const [, tc] of activeToolCalls) {
          if (!tc.ended) {
            const toolEnd: ToolCallEndEvent = {
              type: EventType.TOOL_CALL_END,
              toolCallId: tc.id,
            };
            subscriber.next(toolEnd);
            tc.ended = true;
          }
        }
        activeToolCalls.clear();
      }
      // Close open text message for "stop" finish reason
      if (finishReason === "stop" && state.msgStarted && state.msgId) {
        const msgEnd: TextMessageEndEvent = {
          type: EventType.TEXT_MESSAGE_END,
          messageId: state.msgId,
        };
        subscriber.next(msgEnd);
        state.msgStarted = false;
      }
    }
  }

  override abortRun(): void {
    this.activeAbortController?.abort();
    this.activeAbortController = undefined;
  }

  clone(): WatsonxAgent {
    // Use AbstractAgent.clone() to copy base state (messages, state,
    // description, subscribers, middlewares, pendingInterrupts, etc.)
    const cloned = super.clone() as WatsonxAgent;
    // Overlay watsonx-specific fields
    cloned.region = this.region;
    cloned.instanceId = this.instanceId;
    cloned.watsonxAgentId = this.watsonxAgentId;
    cloned.apiKey = this.apiKey;
    cloned.baseUrlOverride = this.baseUrlOverride;
    cloned.fetchHonorsManualRedirect = this.fetchHonorsManualRedirect;
    cloned.cachedToken = this.cachedToken;
    cloned.tokenExpiresAt = this.tokenExpiresAt;
    cloned.stepInProgress = false;
    return cloned;
  }
}

export {
  WatsonxRunsAgent,
  InMemoryWatsonxThreadStore,
  type WatsonxRunsAgentConfig,
  type WatsonxThreadStore,
  type WatsonxToolResult,
  type WatsonxToolResultHandler,
} from "./runs-agent";
