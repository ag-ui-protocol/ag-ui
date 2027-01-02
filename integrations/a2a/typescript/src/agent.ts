import {
  AbstractAgent,
  AgentConfig,
  BaseEvent,
  EventType,
  PROTOCOL_VERSION,
  RunAgentInput,
  RunErrorEvent,
  RunFinishedEvent,
  RunStartedEvent,
  randomUUID,
  structuredClone_,
} from "@ag-ui/client";
import { Observable } from "rxjs";
import {
  Client,
  ClientFactory,
  ServiceParameters,
  withA2AExtensions,
  type RequestOptions,
} from "@a2a-js/sdk/client";
import { Extensions } from "@a2a-js/sdk";
import {
  UnsupportedOperationError,
  isJsonRpcError,
  isRestError,
} from "@a2a-js/sdk/errors";
import type {
  A2AClient,
  A2AAgentRunResultSummary,
  A2AMessage,
  A2APart,
  A2AStreamEvent,
  ConvertedA2AMessages,
  SendMessageConfiguration,
  SendMessageRequest,
  SurfaceTracker,
} from "./types";
import { createA2AClientFactory } from "./client";
import { convertAGUIMessagesToA2A, convertA2AEventToAGUIEvents } from "./utils";
import type { AgentCapabilities } from "@ag-ui/core";

export interface A2AAgentBaseConfig extends AgentConfig {
  /** Optional HTTP headers forwarded on every A2A request (also copied on `clone()`). */
  headers?: Record<string, string>;
  /**
   * Enable A2A v0.3 protocol compatibility when creating a client from `agentUrl`
   * using the default factory (ignored when a custom `clientFactory` is provided).
   * Defaults to `true` so v1.0 and v0.3 peers both work during migration.
   */
  legacyCompat?: boolean;
  /** Optional custom Agent Card path when creating a client from `agentUrl`. */
  cardPath?: string;
  /**
   * Optional custom `ClientFactory` used when creating a client from `agentUrl`.
   * When supplied, it takes precedence over `legacyCompat` and `fetchHonorsManualRedirect`.
   */
  clientFactory?: ClientFactory;
  /**
   * Opt in on React Native / `whatwg-fetch` runtimes once a custom `fetch` that
   * honors `redirect: "manual"` is configured.
   */
  fetchHonorsManualRedirect?: boolean;
}

export type A2AAgentConfig =
  | (A2AAgentBaseConfig & { a2aClient: A2AClient; agentUrl?: never })
  | (A2AAgentBaseConfig & { agentUrl: string; a2aClient?: never });

interface ResolvedClientEntry {
  client: A2AClient;
  supportsStreaming?: boolean;
}

interface ClientHolder {
  resolved?: ResolvedClientEntry;
  clientPromise?: Promise<ResolvedClientEntry>;
  agentUrl?: string;
  cardPath?: string;
  clientFactory?: ClientFactory;
  legacyCompat: boolean;
  fetchHonorsManualRedirect?: boolean;
}

const EXTENSION_URI = "https://a2ui.org/a2a-extension/a2ui/v0.8";
const A2A_UI_MIME_TYPE = "application/json+a2ui";
const DEFAULT_ACCEPTED_OUTPUT_MODES = ["text/plain", A2A_UI_MIME_TYPE];
const JSONRPC_METHOD_NOT_FOUND = -32601;
const JSONRPC_UNSUPPORTED_OPERATION = -32004;

function inferStreamingSupport(client: A2AClient): boolean | undefined {
  if (!(client instanceof Client)) {
    return undefined;
  }
  const card = (
    client as unknown as {
      agentCard?: { capabilities?: { streaming?: boolean } };
    }
  ).agentCard;
  if (!card || typeof card !== "object") {
    return undefined;
  }
  return Boolean(card.capabilities?.streaming);
}

function isStreamingUnsupportedError(
  error: unknown,
  seen = new Set<unknown>(),
): boolean {
  if (!error || seen.has(error)) {
    return false;
  }
  seen.add(error);

  if (error instanceof UnsupportedOperationError) {
    return true;
  }
  if (isJsonRpcError(error)) {
    if (
      error.envelopeCode === JSONRPC_UNSUPPORTED_OPERATION ||
      error.envelopeCode === JSONRPC_METHOD_NOT_FOUND
    ) {
      return true;
    }
  }
  if (isRestError(error)) {
    if (
      error.statusCode === 404 ||
      error.statusCode === 405 ||
      error.statusCode === 501
    ) {
      return true;
    }
  }
  if (error instanceof Error) {
    if (
      /^HTTP error for \/v1\/message:stream! Status: (?:404|405|501)\b/.test(
        error.message,
      ) ||
      /\b(streaming\b.*(unsupported|not supported|disabled)|operation is not supported|unsupported operation|method not found)\b/i.test(
        error.message,
      )
    ) {
      return true;
    }
    if (
      "cause" in error &&
      isStreamingUnsupportedError((error as { cause?: unknown }).cause, seen)
    ) {
      return true;
    }
  }
  return false;
}

export class A2AAgent extends AbstractAgent {
  /**
   * Declares this agent's framework. A host reads `identity.type` to tell
   * which framework an agent runs on; a bundler can rename the class, so the
   * class name cannot tell it. Other capabilities stay undeclared, which AG-UI
   * reads as unknown, not as unsupported.
   */
  override async getCapabilities(): Promise<AgentCapabilities> {
    return { identity: { type: "a2a" } };
  }

  public headers: Record<string, string>;
  private readonly clientHolder: ClientHolder;
  private readonly messageIdMap = new Map<string, string>();
  private readonly activeAbortControllers = new Set<AbortController>();

  constructor(config: A2AAgentConfig) {
    const {
      a2aClient,
      agentUrl,
      headers,
      legacyCompat = true,
      cardPath,
      clientFactory,
      fetchHonorsManualRedirect,
      ...rest
    } = config as A2AAgentBaseConfig & {
      a2aClient?: A2AClient;
      agentUrl?: string;
    };

    if (!a2aClient && !agentUrl) {
      throw new Error(
        "A2AAgent requires either a configured a2aClient instance or an agentUrl.",
      );
    }

    super(rest);

    this.headers = structuredClone_(headers ?? {});
    this.clientHolder = {
      resolved: a2aClient
        ? {
            client: a2aClient,
            supportsStreaming: inferStreamingSupport(a2aClient),
          }
        : undefined,
      agentUrl,
      cardPath,
      clientFactory,
      legacyCompat,
      fetchHonorsManualRedirect,
    };
  }

  /**
   * Aborts any in-flight A2A requests started by this agent instance.
   */
  public override abortRun(): void {
    for (const controller of [...this.activeAbortControllers]) {
      this.activeAbortControllers.delete(controller);
      controller.abort();
    }
    super.abortRun();
  }

  /**
   * Keeps the base agent's state (thread, messages, subscribers) and shares the
   * underlying A2A client holder, while isolating per-request headers,
   * abort controllers, and message ID mappings on the clone.
   */
  clone(): A2AAgent {
    const cloned = super.clone() as A2AAgent;
    const fields = cloned as unknown as {
      clientHolder: ClientHolder;
      headers: Record<string, string>;
      messageIdMap: Map<string, string>;
      activeAbortControllers: Set<AbortController>;
    };
    fields.clientHolder = this.clientHolder;
    fields.headers = structuredClone_(this.headers ?? {});
    fields.messageIdMap = new Map();
    fields.activeAbortControllers = new Set();
    return cloned;
  }

  run(input: RunAgentInput): Observable<BaseEvent> {
    return new Observable<BaseEvent>((subscriber) => {
      const abortController = new AbortController();
      this.activeAbortControllers.add(abortController);
      let settled = false;
      // Snapshot headers synchronously at subscription time so concurrent runs
      // on the same agent instance cannot leak mutated credentials across calls.
      const requestOptions = this.buildRequestOptions(
        this.headers,
        abortController.signal,
      );

      const handleAbort = () => {
        this.activeAbortControllers.delete(abortController);
        if (settled || subscriber.closed) {
          return;
        }
        settled = true;
        const reason = abortController.signal.reason;
        const abortError =
          reason instanceof Error
            ? reason
            : Object.assign(new Error("Request aborted"), {
                name: "AbortError",
              });
        subscriber.next({
          type: EventType.RUN_ERROR,
          message: abortError.message || "Request aborted",
          code: "abort",
          rawEvent: abortError,
        } as RunErrorEvent);
        subscriber.complete();
      };
      abortController.signal.addEventListener("abort", handleAbort, {
        once: true,
      });

      const run = async () => {
        const runStarted: RunStartedEvent = {
          type: EventType.RUN_STARTED,
          threadId: input.threadId,
          runId: input.runId,
          protocolVersion: PROTOCOL_VERSION,
        };
        subscriber.next(runStarted);

        if (abortController.signal.aborted || subscriber.closed) {
          return;
        }

        if (!input.messages?.length) {
          settled = true;
          const runFinished: RunFinishedEvent = {
            type: EventType.RUN_FINISHED,
            threadId: input.threadId,
            runId: input.runId,
          };
          subscriber.next(runFinished);
          subscriber.complete();
          return;
        }

        try {
          const converted = this.prepareConversation(input);

          if (!converted.latestUserMessage) {
            settled = true;
            const runFinished: RunFinishedEvent = {
              type: EventType.RUN_FINISHED,
              threadId: input.threadId,
              runId: input.runId,
            };
            subscriber.next(runFinished);
            subscriber.complete();
            return;
          }

          const { client, supportsStreaming } = await this.resolveClient();
          if (abortController.signal.aborted || subscriber.closed) {
            return;
          }

          const sendParams = await this.createSendParams(
            converted,
            input,
            client,
          );
          const surfaceTracker = this.createSurfaceTracker();

          if (
            supportsStreaming === false ||
            typeof client.sendMessageStream !== "function"
          ) {
            await this.blockingMessage(
              client,
              sendParams,
              requestOptions,
              subscriber,
              surfaceTracker,
            );
          } else {
            let receivedStreamEvents = false;
            try {
              await this.streamMessage(
                client,
                sendParams,
                requestOptions,
                subscriber,
                surfaceTracker,
                () => {
                  receivedStreamEvents = true;
                },
              );
            } catch (error) {
              if (
                abortController.signal.aborted ||
                subscriber.closed ||
                receivedStreamEvents ||
                !isStreamingUnsupportedError(error)
              ) {
                throw error;
              }
              await this.fallbackToBlocking(
                client,
                sendParams,
                requestOptions,
                subscriber,
                error as Error,
                surfaceTracker,
              );
            }
          }

          if (abortController.signal.aborted || subscriber.closed) {
            return;
          }

          settled = true;
          const runFinished: RunFinishedEvent = {
            type: EventType.RUN_FINISHED,
            threadId: input.threadId,
            runId: input.runId,
          };
          subscriber.next(runFinished);
          subscriber.complete();
        } catch (error) {
          if (abortController.signal.aborted || subscriber.closed) {
            return;
          }
          settled = true;
          const runError: RunErrorEvent = {
            type: EventType.RUN_ERROR,
            message: (error as Error).message ?? "Unknown A2A error",
          };
          subscriber.next(runError);
          subscriber.error(error);
        } finally {
          abortController.signal.removeEventListener("abort", handleAbort);
          this.activeAbortControllers.delete(abortController);
        }
      };

      run();

      return () => {
        abortController.signal.removeEventListener("abort", handleAbort);
        this.activeAbortControllers.delete(abortController);
        if (!settled) {
          settled = true;
          abortController.abort();
        }
      };
    });
  }

  private async resolveClient(): Promise<ResolvedClientEntry> {
    if (this.clientHolder.resolved) {
      return this.clientHolder.resolved;
    }

    if (!this.clientHolder.clientPromise) {
      const agentUrl = this.clientHolder.agentUrl!;
      const factory =
        this.clientHolder.clientFactory ??
        createA2AClientFactory({
          legacyCompat: this.clientHolder.legacyCompat,
          cardPath: this.clientHolder.cardPath,
          fetchHonorsManualRedirect: this.clientHolder.fetchHonorsManualRedirect,
        });

      // Use createFromUrl() so card normalization runs exactly once (avoiding
      // double-normalization of protobuf securitySchemes).
      const pending = factory
        .createFromUrl(agentUrl, this.clientHolder.cardPath)
        .then((client) => {
          const entry: ResolvedClientEntry = {
            client,
            supportsStreaming: inferStreamingSupport(client),
          };
          this.clientHolder.resolved = entry;
          return entry;
        })
        .catch((error) => {
          this.clientHolder.clientPromise = undefined;
          throw error;
        });

      this.clientHolder.clientPromise = pending;
    }

    return this.clientHolder.clientPromise;
  }

  private buildRequestOptions(
    headers: Record<string, string> | undefined,
    signal: AbortSignal,
  ): RequestOptions {
    const baseHeaders: Record<string, string> = {};
    const seenHeaderKeys = new Map<string, string>();
    let extensions: Extensions = [];

    for (const [key, value] of Object.entries(headers ?? {})) {
      if (value === undefined) {
        continue;
      }
      const lower = key.toLowerCase();
      if (lower === "a2a-extensions" || lower === "x-a2a-extensions") {
        for (const uri of Extensions.parseServiceParameter(value)) {
          extensions = Extensions.createFrom(extensions, uri);
        }
      } else {
        const previousKey = seenHeaderKeys.get(lower);
        if (previousKey !== undefined && previousKey !== key) {
          delete baseHeaders[previousKey];
        }
        seenHeaderKeys.set(lower, key);
        baseHeaders[key] = value;
      }
    }

    extensions = Extensions.createFrom(extensions, EXTENSION_URI);

    return {
      signal,
      serviceParameters: ServiceParameters.createFrom(
        baseHeaders,
        withA2AExtensions(...extensions),
      ),
    };
  }

  private prepareConversation(input: RunAgentInput): ConvertedA2AMessages {
    const converted = convertAGUIMessagesToA2A(input.messages ?? [], {
      contextId: input.threadId,
    });

    this.attachForwardedAction(converted, input.forwardedProps);

    return converted;
  }

  private async createSendParams(
    converted: ConvertedA2AMessages,
    input: RunAgentInput,
    client: A2AClient,
  ): Promise<SendMessageRequest> {
    const latest = converted.latestUserMessage as A2AMessage;

    const message: A2AMessage = {
      ...latest,
      messageId: latest.messageId || randomUUID(),
      contextId: converted.contextId || input.threadId || "",
      taskId: latest.taskId ?? "",
      extensions: latest.extensions ?? [],
      referenceTaskIds: latest.referenceTaskIds ?? [],
    };

    const configuredOutputModes = client.config?.acceptedOutputModes;
    const acceptedOutputModes =
      configuredOutputModes && configuredOutputModes.length > 0
        ? [...configuredOutputModes]
        : [...DEFAULT_ACCEPTED_OUTPUT_MODES];

    const configuration: SendMessageConfiguration = {
      acceptedOutputModes,
      taskPushNotificationConfig: undefined,
      returnImmediately: false,
    };

    return {
      tenant: "",
      message,
      configuration,
      metadata: undefined,
    };
  }

  private async streamMessage(
    client: A2AClient,
    params: SendMessageRequest,
    options: RequestOptions,
    subscriber: { next: (event: BaseEvent) => void; closed?: boolean },
    surfaceTracker?: SurfaceTracker,
    onChunkReceived?: () => void,
  ): Promise<A2AAgentRunResultSummary> {
    const aggregatedText = new Map<string, string>();
    const rawEvents: A2AStreamEvent[] = [];
    const tracker = surfaceTracker ?? this.createSurfaceTracker();

    const stream = client.sendMessageStream(params, options);
    for await (const chunk of stream) {
      if (subscriber.closed) {
        break;
      }
      onChunkReceived?.();
      rawEvents.push(chunk);
      const events = convertA2AEventToAGUIEvents(chunk, {
        role: "assistant",
        messageIdMap: this.messageIdMap,
        onTextDelta: ({ messageId, delta }) => {
          aggregatedText.set(
            messageId,
            (aggregatedText.get(messageId) ?? "") + delta,
          );
        },
        getCurrentText: (messageId) => aggregatedText.get(messageId),
        source: "a2a",
        surfaceTracker: tracker,
      });
      for (const event of events) {
        subscriber.next(event);
      }
    }

    return {
      messages: [],
      rawEvents,
    };
  }

  private async fallbackToBlocking(
    client: A2AClient,
    params: SendMessageRequest,
    options: RequestOptions,
    subscriber: { next: (event: BaseEvent) => void; closed?: boolean },
    _error: Error,
    surfaceTracker?: SurfaceTracker,
  ): Promise<A2AAgentRunResultSummary> {
    const configuration: SendMessageConfiguration = {
      acceptedOutputModes: params.configuration?.acceptedOutputModes ?? [
        ...DEFAULT_ACCEPTED_OUTPUT_MODES,
      ],
      taskPushNotificationConfig:
        params.configuration?.taskPushNotificationConfig,
      historyLength: params.configuration?.historyLength,
      returnImmediately: false,
    };

    return this.blockingMessage(
      client,
      {
        ...params,
        configuration,
      },
      options,
      subscriber,
      surfaceTracker,
    );
  }

  private async blockingMessage(
    client: A2AClient,
    params: SendMessageRequest,
    options: RequestOptions,
    subscriber: { next: (event: BaseEvent) => void; closed?: boolean },
    surfaceTracker?: SurfaceTracker,
  ): Promise<A2AAgentRunResultSummary> {
    const result = await client.sendMessage(params, options);

    if (subscriber.closed) {
      return {
        messages: [],
        rawEvents: [],
      };
    }

    const aggregatedText = new Map<string, string>();
    const rawEvents: A2AStreamEvent[] = [];
    const tracker = surfaceTracker ?? this.createSurfaceTracker();

    const streamEvent: A2AStreamEvent =
      "messageId" in result
        ? { payload: { $case: "message", value: result } }
        : { payload: { $case: "task", value: result } };
    rawEvents.push(streamEvent);

    const events = convertA2AEventToAGUIEvents(streamEvent, {
      role: "assistant",
      messageIdMap: this.messageIdMap,
      onTextDelta: ({ messageId, delta }) => {
        aggregatedText.set(
          messageId,
          (aggregatedText.get(messageId) ?? "") + delta,
        );
      },
      getCurrentText: (messageId) => aggregatedText.get(messageId),
      source: "a2a",
      surfaceTracker: tracker,
    });

    for (const event of events) {
      subscriber.next(event);
    }

    return {
      messages: [],
      rawEvents,
    };
  }

  private createSurfaceTracker(): SurfaceTracker {
    const seenSurfaceIds = new Set<string>();
    return {
      has: (surfaceId: string) => seenSurfaceIds.has(surfaceId),
      add: (surfaceId: string) => {
        seenSurfaceIds.add(surfaceId);
      },
    };
  }

  private attachForwardedAction(
    converted: ConvertedA2AMessages,
    forwardedProps: unknown,
  ) {
    if (
      !forwardedProps ||
      typeof forwardedProps !== "object" ||
      !converted.latestUserMessage
    ) {
      return;
    }

    const { a2uiAction } = forwardedProps as {
      a2uiAction?: unknown;
    };

    if (
      !a2uiAction ||
      typeof a2uiAction !== "object" ||
      !("userAction" in a2uiAction)
    ) {
      return;
    }

    const target = converted.latestUserMessage;
    const existingParts = Array.isArray(target.parts) ? [...target.parts] : [];

    const actionPart: A2APart = {
      content: { $case: "data", value: a2uiAction as Record<string, unknown> },
      filename: "",
      mediaType: A2A_UI_MIME_TYPE,
      metadata: { mimeType: A2A_UI_MIME_TYPE },
    };

    existingParts.push(actionPart);
    target.parts = existingParts;

    const historyIndex = converted.history.findIndex(
      (message) => message.messageId === target.messageId,
    );

    if (historyIndex >= 0) {
      converted.history[historyIndex] = target;
    }
  }
}
