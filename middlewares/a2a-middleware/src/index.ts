import {
  AbstractAgent,
  AgentConfig,
  AssistantMessage,
  BaseEvent,
  EventType,
  RunAgentInput,
  ToolCallResultEvent,
  ToolCall,
  Metadata,
  Message,
  ToolCallStartEvent,
  ToolCallArgsEvent,
  ToolCallEndEvent,
  ReasoningEncryptedValueEvent,
  mergeMetadata,
  structuredClone_,
  transformChunks,
  RunFinishedEvent,
  RunErrorEvent,
  TextMessageContentEvent,
  TextMessageStartEvent,
  TextMessageEndEvent,
  fetchWithoutRedirects,
} from "@ag-ui/client";

import {
  Client,
  ClientFactory,
  ClientFactoryOptions,
  DefaultAgentCardResolver,
  JsonRpcTransportFactory,
  RestTransportFactory,
  type AgentCardResolver,
} from "@a2a-js/sdk/client";
import {
  A2A_PROTOCOL_VERSION,
  A2A_VERSION_HEADER,
  AGENT_CARD_PATH,
  AgentCard,
  Message as A2AMessage,
  Role,
  Task,
  type SendMessageResult,
} from "@a2a-js/sdk";
import { Observable, Subscriber, takeUntil, tap } from "rxjs";
import { createSystemPrompt, sendMessageToA2AAgentTool } from "./utils";
import { randomUUID } from "@ag-ui/client";

const LEGACY_AGENT_CARD_PATH = ".well-known/agent.json";

const isV1ProtocolVersion = (version: unknown): boolean =>
  typeof version === "string" && /^1(?:\.|$)/.test(version.trim());

function buildAgentCardUrl(baseUrl: string, cardPath: string): URL {
  if (cardPath === "") {
    return new URL(baseUrl);
  }
  if (/^https?:\/\//i.test(cardPath)) {
    return new URL(cardPath);
  }
  const base = new URL(baseUrl);
  if (cardPath.startsWith("/")) {
    return new URL(cardPath, base);
  }
  if (!base.pathname.endsWith("/")) {
    base.pathname = `${base.pathname}/`;
  }
  base.search = "";
  base.hash = "";
  return new URL(cardPath, base);
}

function createRedirectSafeFetch(
  fetchHonorsManualRedirect?: boolean,
): typeof fetch {
  const baseFetch = (
    input: string | URL | Request,
    init: RequestInit,
  ): Promise<Response> => fetch(input, init);
  const options =
    fetchHonorsManualRedirect === true
      ? { fetchHonorsManualRedirect: true }
      : undefined;
  return (input, init) =>
    fetchWithoutRedirects(baseFetch, input, init, options);
}

function getCachedPublicAgentCard(client: Client): AgentCard | undefined {
  const candidate = (client as unknown as { agentCard?: unknown }).agentCard;
  if (candidate && typeof candidate === "object" && "name" in candidate) {
    return candidate as AgentCard;
  }
  return undefined;
}

class LegacyFallbackAgentCardResolver implements AgentCardResolver {
  private readonly inner: DefaultAgentCardResolver;
  private readonly legacyCompat: boolean;
  private readonly allowLegacyPathFallback: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly normalizedCards = new WeakSet<object>();

  constructor(legacyCompat: boolean, fetchImpl: typeof fetch) {
    this.inner = new DefaultAgentCardResolver({
      fetchImpl,
      ...(legacyCompat ? { legacyCompat: { enabled: true } } : {}),
    });
    this.legacyCompat = legacyCompat;
    this.allowLegacyPathFallback = legacyCompat;
    this.fetchImpl = fetchImpl;
  }

  private enforceStrictInterfaces(card: AgentCard): AgentCard {
    if (this.legacyCompat) {
      return card;
    }
    const supportedInterfaces = Array.isArray(card.supportedInterfaces)
      ? card.supportedInterfaces.filter((iface) =>
          isV1ProtocolVersion(iface?.protocolVersion),
        )
      : [];
    return {
      ...card,
      supportedInterfaces,
    };
  }

  async resolve(baseUrl: string, path?: string): Promise<AgentCard> {
    const requestedPath = path ?? AGENT_CARD_PATH;
    const primaryUrl = buildAgentCardUrl(baseUrl, requestedPath);
    const headers = { [A2A_VERSION_HEADER]: A2A_PROTOCOL_VERSION };

    let response = await this.fetchImpl(primaryUrl, { headers });
    let finalUrl = primaryUrl;

    if (
      response.status === 404 &&
      this.allowLegacyPathFallback &&
      path === undefined
    ) {
      void response.body?.cancel().catch(() => {});
      finalUrl = buildAgentCardUrl(baseUrl, LEGACY_AGENT_CARD_PATH);
      response = await this.fetchImpl(finalUrl, { headers });
    }

    if (!response.ok) {
      throw new Error(
        `Failed to fetch Agent Card from ${finalUrl}: ${response.status}`,
      );
    }

    const rawCard = await response.json();
    return this.normalizeAgentCard(rawCard);
  }

  normalizeAgentCard(card: unknown): AgentCard {
    if (card && typeof card === "object" && this.normalizedCards.has(card)) {
      return card as AgentCard;
    }
    const normalized = this.enforceStrictInterfaces(
      this.inner.normalizeAgentCard(card),
    );
    if (normalized && typeof normalized === "object") {
      this.normalizedCards.add(normalized);
    }
    return normalized;
  }
}

function createDefaultClientFactory(
  legacyCompat: boolean,
  fetchHonorsManualRedirect?: boolean,
): ClientFactory {
  const compatOption = legacyCompat ? { enabled: true } : undefined;
  const safeFetch = createRedirectSafeFetch(fetchHonorsManualRedirect);
  return new ClientFactory(
    ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
      cardResolver: new LegacyFallbackAgentCardResolver(
        legacyCompat,
        safeFetch,
      ),
      transports: [
        new JsonRpcTransportFactory({
          fetchImpl: safeFetch,
          ...(compatOption ? { legacyCompat: compatOption } : {}),
        }),
        new RestTransportFactory({
          fetchImpl: safeFetch,
          ...(compatOption ? { legacyCompat: compatOption } : {}),
        }),
      ],
    }),
  );
}

interface DiscoveryHolder {
  agentUrls: string[];
  clientFactory: ClientFactory;
  failed: boolean;
  generation: number;
  clientsPromise: Promise<Client[]>;
  cardsPromise: Promise<AgentCard[]>;
}

function startDiscovery(holder: DiscoveryHolder): void {
  const generation = ++holder.generation;
  holder.failed = false;
  // Resolve via createFromUrl() so card normalization runs once (preserving
  // securitySchemes) and reuse the cached public card instead of calling
  // client.getAgentCard(), which fetches a protected extended card when
  // capabilities.extendedAgentCard is true.
  const resolved = Promise.all(
    holder.agentUrls.map(async (url) => {
      const client = await holder.clientFactory.createFromUrl(url);
      const card =
        getCachedPublicAgentCard(client) ?? (await client.getAgentCard());
      return { client, card };
    }),
  );
  resolved.catch(() => {
    if (holder.generation === generation) {
      holder.failed = true;
    }
  });
  holder.clientsPromise = resolved.then((entries) =>
    entries.map((entry) => entry.client),
  );
  holder.cardsPromise = resolved.then((entries) =>
    entries.map((entry) => entry.card),
  );
  // Avoid unhandledRejection if an agent URL is unreachable before run()
  // awaits agentCards/agentClients; run() surfaces the rejection as RUN_ERROR.
  holder.clientsPromise.catch(() => {});
  holder.cardsPromise.catch(() => {});
}

export interface A2AAgentConfig extends AgentConfig {
  agentUrls: string[];
  instructions?: string;
  orchestrationAgent: AbstractAgent;
  /**
   * Enable A2A v0.3 wire compatibility (Agent Card normalization, legacy
   * JSON-RPC / REST transports, and `/.well-known/agent.json` 404 fallback).
   * Ignored when a custom `clientFactory` is provided. Defaults to `true`.
   */
  legacyCompat?: boolean;
  /**
   * Optional custom `ClientFactory` used to connect to each URL in `agentUrls`.
   * Takes precedence over `legacyCompat` and `fetchHonorsManualRedirect`.
   */
  clientFactory?: ClientFactory;
  /**
   * Opt in on React Native / `whatwg-fetch` runtimes once a fetch that honors
   * `redirect: "manual"` is configured.
   */
  fetchHonorsManualRedirect?: boolean;
}

export class A2AMiddlewareAgent extends AbstractAgent {
  private discoveryHolder: DiscoveryHolder;
  private activeAbortControllers = new Set<AbortController>();
  instructions?: string;
  orchestrationAgent: AbstractAgent;

  get agentClients(): Promise<Client[]> {
    return this.discoveryHolder.clientsPromise;
  }

  set agentClients(value: Promise<Client[]>) {
    this.discoveryHolder.generation += 1;
    this.discoveryHolder.failed = false;
    this.discoveryHolder.clientsPromise = value;
  }

  get agentCards(): Promise<AgentCard[]> {
    return this.discoveryHolder.cardsPromise;
  }

  set agentCards(value: Promise<AgentCard[]>) {
    this.discoveryHolder.generation += 1;
    this.discoveryHolder.failed = false;
    this.discoveryHolder.cardsPromise = value;
  }

  constructor(config: A2AAgentConfig) {
    super(config);
    this.instructions = config.instructions;
    const clientFactory =
      config.clientFactory ??
      createDefaultClientFactory(
        config.legacyCompat ?? true,
        config.fetchHonorsManualRedirect,
      );
    this.discoveryHolder = {
      agentUrls: [...config.agentUrls],
      clientFactory,
      failed: false,
      generation: 0,
      clientsPromise: Promise.resolve([]),
      cardsPromise: Promise.resolve([]),
    };
    startDiscovery(this.discoveryHolder);
    this.orchestrationAgent = config.orchestrationAgent;
  }

  /**
   * Aborts any in-flight runs and delegated A2A calls on this middleware
   * instance without poisoning the reusable orchestration agent for future
   * runs or clones.
   */
  public override abortRun(): void {
    for (const controller of [...this.activeAbortControllers]) {
      this.activeAbortControllers.delete(controller);
      controller.abort();
    }
    super.abortRun();
  }

  /**
   * AbstractAgent.clone() copies only the base agent's fields, and runtimes
   * such as CopilotKit run a clone per request, so without this the clone has
   * no agent cards or orchestrator and its first run fails. The A2A clients and
   * the fetched cards are shared; the orchestrator is cloned because the run
   * adds the A2A replies to its messages.
   */
  public clone(): A2AMiddlewareAgent {
    const cloned = super.clone() as A2AMiddlewareAgent;
    cloned.instructions = this.instructions;
    cloned.discoveryHolder = this.discoveryHolder;
    cloned.activeAbortControllers = new Set();
    cloned.orchestrationAgent = this.orchestrationAgent.clone();
    return cloned;
  }

  finishTextMessages(
    observer: Subscriber<{
      type: EventType;
      timestamp?: number | undefined;
      rawEvent?: any;
    }>,
    pendingTextMessages: Set<string>,
  ): void {
    pendingTextMessages.forEach((messageId) => {
      observer.next({
        type: EventType.TEXT_MESSAGE_END,
        messageId: messageId,
      } as TextMessageEndEvent);
      pendingTextMessages.delete(messageId);
    });
  }

  wrapStream(
    stream: Observable<BaseEvent>,
    pendingA2ACalls: Set<string>,
    pendingTextMessages: Set<string>,
    observer: Subscriber<{
      type: EventType;
      timestamp?: number | undefined;
      rawEvent?: any;
    }>,
    input: RunAgentInput,
    signal?: AbortSignal,
    onSettled?: (outcome: "complete" | "error") => void,
  ): any {
    // The arguments and metadata of each delegated call, collected from this
    // stream's own events. Reading them back from `this.messages` instead needed a
    // second subscription to apply the events, which re-ran the orchestrator
    // and raced the RUN_FINISHED below (PNI-549).
    const streamedCalls = new Map<
      string,
      { parentId: string; name: string; args: string; metadata?: Metadata }
    >();
    const encryptedValues = new Map<string, string>();
    const streamedAssistantMetadata = new Map<string, Metadata | undefined>();
    const assistantsById = new Map<string, AssistantMessage>();
    const usedMessageIds = new Set<string>();
    const nonAssistantIds = new Set<string>();
    const fallbackParents = new Map<string, string>();
    const callsById = new Map<
      string,
      { assistantId: string; call: ToolCall }
    >();
    const completedCallIds = new Set<string>();
    for (const message of input.messages) {
      usedMessageIds.add(message.id);
      if (message.role === "assistant") {
        assistantsById.set(message.id, message);
        for (const call of message.toolCalls ?? []) {
          callsById.set(call.id, { assistantId: message.id, call });
        }
      } else {
        nonAssistantIds.add(message.id);
        if (message.role === "tool") {
          completedCallIds.add(message.toolCallId);
        }
      }
    }

    // A failed delegation must emit a terminal event and close the stream.
    const failRun = (error: unknown) => {
      if (observer.closed || signal?.aborted) return;
      pendingA2ACalls.clear();
      this.finishTextMessages(observer, pendingTextMessages);
      onSettled?.("error");
      observer.next({
        type: EventType.RUN_ERROR,
        message: error instanceof Error ? error.message : String(error),
      } as RunErrorEvent);
      observer.error(error);
    };

    const trackTextMessage = (event: BaseEvent) => {
      if (
        event.type !== EventType.TEXT_MESSAGE_START &&
        event.type !== EventType.TEXT_MESSAGE_CONTENT &&
        event.type !== EventType.TEXT_MESSAGE_END
      ) {
        return;
      }
      const textEvent = event as
        | TextMessageStartEvent
        | TextMessageContentEvent
        | TextMessageEndEvent;
      const { messageId, metadata } = textEvent;
      if (textEvent.type === EventType.TEXT_MESSAGE_START) {
        const { role = "assistant" } = textEvent;
        pendingTextMessages.add(messageId);
        if (role !== "assistant" && !usedMessageIds.has(messageId)) {
          nonAssistantIds.add(messageId);
        }
        usedMessageIds.add(messageId);
      } else if (textEvent.type === EventType.TEXT_MESSAGE_END) {
        pendingTextMessages.delete(messageId);
      }
      if (metadata !== undefined && !nonAssistantIds.has(messageId)) {
        streamedAssistantMetadata.set(
          messageId,
          mergeMetadata(
            streamedAssistantMetadata.get(messageId),
            structuredClone_(metadata),
          ),
        );
      }
    };

    // takeUntil attaches this teardown before subscribing to orchestration,
    // which can emit an invalid start synchronously.
    const cancelled = new Observable<void>((subscriber) => {
      const cancel = () => subscriber.next();
      observer.add(cancel);
      return () => observer.remove(cancel);
    });
    return stream
      .pipe(
        transformChunks(this.debugLogger),
        tap(trackTextMessage),
        takeUntil(cancelled),
      )
      .subscribe({
        next: (event: BaseEvent) => {
          if (observer.closed || signal?.aborted) return;

          // Handle tool call start events for send_message_to_a2a_agent
          if (
            event.type === EventType.TOOL_CALL_START &&
            "toolCallName" in event &&
            "toolCallId" in event &&
            (event as ToolCallStartEvent).toolCallName.startsWith(
              "send_message_to_a2a_agent",
            )
          ) {
            const start = event as ToolCallStartEvent;
            const { toolCallId, toolCallName, parentMessageId } = start;
            if (completedCallIds.has(toolCallId)) {
              failRun(
                new Error(`Tool call "${toolCallId}" is already completed`),
              );
              return;
            }
            const existingParent =
              callsById.get(toolCallId)?.assistantId ??
              streamedCalls.get(toolCallId)?.parentId;
            // A parentless replay of an unfinished call retains its owner.
            // New calls use the same fallback as the AG-UI client.
            let parentId = parentMessageId || existingParent;
            if (!parentId || nonAssistantIds.has(parentId)) {
              parentId = fallbackParents.get(toolCallId) ?? toolCallId;
              while (
                parentId !== existingParent &&
                usedMessageIds.has(parentId)
              ) {
                parentId = randomUUID();
              }
              fallbackParents.set(toolCallId, parentId);
            }
            if (existingParent !== undefined && existingParent !== parentId) {
              failRun(
                new Error(
                  `Tool call "${toolCallId}" already belongs to assistant message "${existingParent}"`,
                ),
              );
              return;
            }
            usedMessageIds.add(parentId);
            pendingA2ACalls.add(toolCallId);
            streamedCalls.set(toolCallId, {
              parentId,
              name: toolCallName,
              args: "",
              ...(event.metadata !== undefined && {
                metadata: structuredClone_(event.metadata),
              }),
            });
            // Keep the implicit parent when the call ID is available.
            const forwardedStart: ToolCallStartEvent =
              parentId !== parentMessageId &&
              (parentMessageId || parentId !== toolCallId)
                ? { ...start, parentMessageId: parentId }
                : start;
            observer.next(forwardedStart);
            return;
          }

          if (
            event.type === EventType.TOOL_CALL_ARGS ||
            event.type === EventType.TOOL_CALL_END
          ) {
            const callEvent = event as ToolCallArgsEvent | ToolCallEndEvent;
            const call = streamedCalls.get(callEvent.toolCallId);
            if (call) {
              if (callEvent.type === EventType.TOOL_CALL_ARGS) {
                call.args += callEvent.delta;
              }
              if (callEvent.metadata !== undefined) {
                call.metadata = mergeMetadata(
                  call.metadata,
                  structuredClone_(callEvent.metadata),
                );
              }
            }
          }

          if (event.type === EventType.REASONING_ENCRYPTED_VALUE) {
            const { subtype, entityId, encryptedValue } =
              event as ReasoningEncryptedValueEvent;
            if (subtype === "tool-call") {
              encryptedValues.set(entityId, encryptedValue);
            }
          }

          if (
            event.type === EventType.TOOL_CALL_RESULT &&
            "toolCallId" in event
          ) {
            const { toolCallId, messageId } = event as ToolCallResultEvent;
            usedMessageIds.add(messageId);
            nonAssistantIds.add(messageId);
            completedCallIds.add(toolCallId);
            pendingA2ACalls.delete(toolCallId);
          }

          // Handle run completion events
          if (event.type === EventType.RUN_FINISHED) {
            this.finishTextMessages(observer, pendingTextMessages);

            if (pendingA2ACalls.size > 0) {
              /*
               * `async` so the whole body is inside the promise boundary.
               *
               * A synchronous callback lets a throw escape before `Promise.all(callProms)` exists,
               * so `.catch(failRun)` is not attached yet and there is nothing to turn it into a
               * RUN_ERROR: the stream hangs and the caller sees an unhandled rejection instead of
               * a failed run. Everything below is somebody else's JSON, so it has to fail inward.
               */
              const callProms = [...pendingA2ACalls].map(async (toolCallId) => {
                // Messages a caller seeded before the run can carry the call
                // too, when the stream itself sent no arguments.
                const streamedCall = streamedCalls.get(toolCallId)!;
                const encryptedValue = encryptedValues.get(toolCallId);
                const toolArgs =
                  streamedCall.args ||
                  callsById.get(toolCallId)?.call.function.arguments ||
                  this.messages
                    .filter((message) => message.role === "assistant")
                    .flatMap((message) => message.toolCalls || [])
                    .find((toolCall) => toolCall.id === toolCallId)?.function
                    .arguments;
                if (!toolArgs) {
                  throw new Error(
                    `Tool arguments not found for tool call id ${toolCallId}`,
                  );
                }
                let parsed: unknown;
                try {
                  parsed = JSON.parse(toolArgs);
                } catch (error) {
                  throw new Error(
                    `Failed to parse tool arguments for tool call id ${toolCallId}: ` +
                      `${(error as Error).message}`,
                  );
                }
                /*
                 * Parsing succeeding does not mean the arguments are usable. `null`, a number, a
                 * string and an array are all valid JSON, and reading a field off any of them is
                 * either a TypeError or a silent `undefined` handed to the agent lookup. Checked
                 * here so the shape failure reads like the syntax failure above it.
                 */
                if (
                  parsed === null ||
                  typeof parsed !== "object" ||
                  Array.isArray(parsed)
                ) {
                  throw new Error(
                    `Tool arguments for tool call id ${toolCallId} are not a JSON object: ` +
                      `got ${Array.isArray(parsed) ? "array" : parsed === null ? "null" : typeof parsed}`,
                  );
                }
                const { agentName, task } = parsed as {
                  agentName?: unknown;
                  task?: unknown;
                };
                if (typeof agentName !== "string" || agentName.length === 0) {
                  throw new Error(
                    `Tool arguments for tool call id ${toolCallId} are missing a valid "agentName"`,
                  );
                }
                // The task is the message body sent to the agent, and `sendMessageToA2AAgent` takes
                // a string. This was reachable before only because the parsed value was `any`: a
                // number or an object went out as the message and the agent had to make sense of it.
                if (typeof task !== "string") {
                  throw new Error(
                    `Tool arguments for tool call id ${toolCallId} are missing a valid "task"`,
                  );
                }

                if (this.debug.enabled) {
                  console.debug("sending message to a2a agent", {
                    agentName,
                    message: task,
                  });
                }
                return this.sendMessageToA2AAgent(agentName, task, signal)
                  .then((a2aResponse) => {
                    const newMessage: Message = {
                      id: randomUUID(),
                      role: "tool",
                      toolCallId: toolCallId,
                      content: a2aResponse,
                    };
                    if (this.debug.enabled) {
                      console.debug("newMessage From a2a agent", newMessage);
                    }
                    if (!observer.closed && !signal?.aborted) {
                      this.addMessage(newMessage);
                      this.orchestrationAgent.addMessage(newMessage);
                      const result: ToolCallResultEvent = {
                        type: EventType.TOOL_CALL_RESULT,
                        toolCallId: toolCallId,
                        messageId: newMessage.id,
                        content: a2aResponse,
                      };
                      observer.next(result);
                    }

                    pendingA2ACalls.delete(toolCallId);
                    return {
                      parentId: streamedCall.parentId,
                      call: {
                        id: toolCallId,
                        type: "function",
                        function: {
                          name: streamedCall.name,
                          arguments: toolArgs,
                        },
                        ...(encryptedValue !== undefined && { encryptedValue }),
                        ...(streamedCall.metadata !== undefined && {
                          metadata: streamedCall.metadata,
                        }),
                      } satisfies ToolCall,
                      result: newMessage,
                    };
                  })
                  .finally(() => {
                    pendingA2ACalls.delete(toolCallId as string);
                  });
              });

              Promise.all(callProms)
                .then((delegations) => {
                  if (observer.closed || signal?.aborted) return;
                  this.finishTextMessages(observer, pendingTextMessages);
                  observer.next({
                    type: EventType.RUN_FINISHED,
                    threadId: input.threadId,
                    runId: input.runId,
                  } as RunFinishedEvent);
                  if (observer.closed || signal?.aborted) return;

                  // Keep calls with their results for orchestrators that
                  // resolve function names from the input, such as ADK 0.9.0.
                  const continuation = new Map<string, Message[]>();
                  for (const {
                    parentId: assistantId,
                    call,
                    result,
                  } of delegations) {
                    const existing = callsById.get(call.id);
                    const group = continuation.get(assistantId) ?? [];
                    if (!existing) {
                      let assistant = assistantsById.get(assistantId);
                      if (!assistant) {
                        assistant = {
                          id: assistantId,
                          role: "assistant",
                          toolCalls: [],
                        } satisfies AssistantMessage;
                        assistantsById.set(assistantId, assistant);
                        group.push(assistant);
                      }
                      assistant.toolCalls = [
                        ...(assistant.toolCalls ?? []),
                        call,
                      ];
                      callsById.set(call.id, { assistantId, call });
                    } else {
                      existing.call.function = call.function;
                      if (call.encryptedValue !== undefined) {
                        existing.call.encryptedValue = call.encryptedValue;
                      }
                      if (call.metadata !== undefined) {
                        existing.call.metadata = mergeMetadata(
                          existing.call.metadata,
                          call.metadata,
                        );
                      }
                    }
                    group.push(result);
                    continuation.set(assistantId, group);
                  }
                  for (const [assistantId, group] of continuation) {
                    const assistant = assistantsById.get(assistantId);
                    const metadata = streamedAssistantMetadata.get(assistantId);
                    if (assistant && metadata !== undefined) {
                      assistant.metadata = mergeMetadata(
                        assistant.metadata,
                        metadata,
                      );
                    }
                    input.messages.push(...group);
                  }

                  this.triggerNewRun(
                    observer,
                    input,
                    pendingA2ACalls,
                    pendingTextMessages,
                    signal,
                    onSettled,
                  );
                })
                .catch(failRun);
            } else {
              onSettled?.("complete");
              observer.next(event);
              observer.complete();
              return;
            }
            return;
          }

          // Handle run error events - emit immediately and exit
          if (event.type === EventType.RUN_ERROR) {
            onSettled?.("error");
            observer.next(event);
            observer.error(event);
            return;
          }

          // Proxy all other events
          observer.next(event);
        },
        error: (error) => {
          onSettled?.("error");
          observer.error(error);
        },
        complete: () => {
          // Only complete if run is actually finished and no pending calls
          if (pendingA2ACalls.size === 0) {
            onSettled?.("complete");
            observer.complete();
          }
        },
      });
  }

  run(input: RunAgentInput): Observable<BaseEvent> {
    return new Observable<BaseEvent>((observer) => {
      const abortController = new AbortController();
      this.activeAbortControllers.add(abortController);
      let settled = false;
      let completed = false;

      const handleAbort = () => {
        this.activeAbortControllers.delete(abortController);
        if (settled || observer.closed) {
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
        observer.next({
          type: EventType.RUN_ERROR,
          message: abortError.message || "Request aborted",
          code: "abort",
          rawEvent: abortError,
        } as RunErrorEvent);
        observer.complete();
      };
      abortController.signal.addEventListener("abort", handleAbort, {
        once: true,
      });

      const run = async () => {
        try {
          const pendingA2ACalls = new Set<string>();
          const pendingTextMessages = new Set<string>();
          if (this.discoveryHolder.failed) {
            startDiscovery(this.discoveryHolder);
          }
          const agentCards = await this.agentCards;
          if (observer.closed || abortController.signal.aborted) return;
          const newSystemPrompt = createSystemPrompt(
            agentCards,
            this.instructions,
          );

          const messages = input.messages;
          if (messages.length && messages[0].role === "system") {
            // remove the first message if it is a system message
            messages.shift();
          }

          messages.unshift({
            role: "system",
            content: newSystemPrompt,
            id: randomUUID(),
          });

          input.tools = [...(input.tools || []), sendMessageToA2AAgentTool];

          // Start the orchestration agent run
          this.triggerNewRun(
            observer,
            input,
            pendingA2ACalls,
            pendingTextMessages,
            abortController.signal,
            (outcome) => {
              settled = true;
              if (outcome === "complete") {
                completed = true;
              } else if (!abortController.signal.aborted) {
                abortController.abort();
              }
            },
          );
        } catch (error) {
          if (observer.closed || abortController.signal.aborted) return;
          settled = true;
          abortController.abort();
          observer.next({
            type: EventType.RUN_ERROR,
            message: error instanceof Error ? error.message : String(error),
          } as RunErrorEvent);
          observer.error(error);
        }
      };
      run();

      return () => {
        abortController.signal.removeEventListener("abort", handleAbort);
        this.activeAbortControllers.delete(abortController);
        if (!completed) {
          settled = true;
          if (!abortController.signal.aborted) {
            abortController.abort();
          }
        }
      };
    });
  }

  private async sendMessageToA2AAgent(
    agentName: string,
    args: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const [agentClients, agentCards] = await Promise.all([
      this.agentClients,
      this.agentCards,
    ]);

    const agents = agentCards.map((card, index) => {
      return { client: agentClients[index], card };
    });

    const agent = agents.find((agent) => agent.card.name === agentName);

    if (!agent) {
      throw new Error(`Agent "${agentName}" not found`);
    }

    const { client } = agent;

    let result: SendMessageResult;
    try {
      result = await client.sendMessage(
        {
          tenant: "",
          message: {
            messageId: randomUUID(),
            contextId: "",
            taskId: "",
            role: Role.ROLE_USER,
            parts: [
              {
                content: { $case: "text", value: args },
                filename: "",
                mediaType: "text/plain",
                metadata: undefined,
              },
            ],
            metadata: undefined,
            extensions: [],
            referenceTaskIds: [],
          },
          configuration: undefined,
          metadata: undefined,
        },
        signal ? { signal } : undefined,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Error sending message to agent "${agentName}": ${message}`,
      );
    }

    if ("messageId" in result) {
      const firstPart = result.parts[0];
      if (firstPart?.content?.$case === "text") {
        return firstPart.content.value;
      }
      return JSON.stringify(A2AMessage.toJSON(result));
    }

    return JSON.stringify(Task.toJSON(result));
  }

  private triggerNewRun(
    observer: any,
    input: RunAgentInput,
    pendingA2ACalls: Set<string>,
    pendingTextMessages: Set<string>,
    signal?: AbortSignal,
    onSettled?: (outcome: "complete" | "error") => void,
  ): void {
    // Isolate per-run cancellation when orchestrating via HttpAgent so
    // aborting one middleware run cancels its in-flight HTTP request without
    // leaving orchestrationAgent.abortController aborted for later runs/clones.
    const httpOrchestrator =
      "abortController" in this.orchestrationAgent &&
      (this.orchestrationAgent as { abortController?: unknown })
        .abortController instanceof AbortController
        ? (this.orchestrationAgent as AbstractAgent & {
            abortController: AbortController;
          })
        : undefined;

    let prevController: AbortController | undefined;
    let perRunController: AbortController | undefined;
    let forwardSignalAbort: (() => void) | undefined;
    let forwardPrevAbort: (() => void) | undefined;

    if (httpOrchestrator && signal) {
      prevController = httpOrchestrator.abortController;
      perRunController = new AbortController();
      if (prevController.signal.aborted) {
        perRunController.abort(prevController.signal.reason);
      } else if (signal.aborted) {
        perRunController.abort(signal.reason);
      } else {
        forwardSignalAbort = () => {
          if (!perRunController!.signal.aborted) {
            perRunController!.abort(signal.reason);
          }
        };
        forwardPrevAbort = () => {
          if (!perRunController!.signal.aborted) {
            perRunController!.abort(prevController!.signal.reason);
          }
        };
        signal.addEventListener("abort", forwardSignalAbort, { once: true });
        prevController.signal.addEventListener("abort", forwardPrevAbort, {
          once: true,
        });
      }
      httpOrchestrator.abortController = perRunController;
    }

    let subscription: { add?: (teardown: () => void) => void } | undefined;
    try {
      const newRunStream = this.orchestrationAgent.run(input);
      subscription = this.wrapStream(
        newRunStream,
        pendingA2ACalls,
        pendingTextMessages,
        observer,
        input,
        signal,
        onSettled,
      );
    } finally {
      if (httpOrchestrator && prevController) {
        httpOrchestrator.abortController = prevController;
      }
    }

    if (perRunController && signal) {
      const teardownOrchestration = () => {
        if (forwardSignalAbort) {
          signal.removeEventListener("abort", forwardSignalAbort);
        }
        if (forwardPrevAbort && prevController) {
          prevController.signal.removeEventListener("abort", forwardPrevAbort);
        }
        if (signal.aborted && !perRunController!.signal.aborted) {
          perRunController!.abort(signal.reason);
        } else if (
          prevController?.signal.aborted &&
          !perRunController!.signal.aborted
        ) {
          perRunController!.abort(prevController.signal.reason);
        }
      };
      if (subscription && typeof subscription.add === "function") {
        subscription.add(teardownOrchestration);
      } else {
        observer.add(teardownOrchestration);
      }
    }
  }
}
