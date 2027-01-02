import type {
  BaseEvent,
  ContentPart,
  InputContent,
  Message,
  TextMessageChunkEvent,
  RawEvent,
  ToolCallArgsEvent,
  ToolCallEndEvent,
  ToolCallStartEvent,
  ToolCallResultEvent,
} from "@ag-ui/client";
import { EventType, randomUUID } from "@ag-ui/client";
import { Role, StreamResponse, TaskState } from "@a2a-js/sdk";
import type {
  A2AMessage,
  A2APart,
  A2AStreamEvent,
  ConvertAGUIMessagesOptions,
  ConvertedA2AMessages,
  ConvertA2AEventOptions,
} from "./types";

const ROLE_MAP: Record<string, Role | undefined> = {
  user: Role.ROLE_USER,
  assistant: Role.ROLE_AGENT,
  tool: Role.ROLE_AGENT,
  system: Role.ROLE_USER,
  developer: Role.ROLE_USER,
};

const TOOL_RESULT_PART_TYPE = "tool-result";
const TOOL_CALL_PART_TYPE = "tool-call";
const SURFACE_OPERATION_KEYS = [
  "beginRendering",
  "surfaceUpdate",
  "dataModelUpdate",
] as const;

type SurfaceOperationKey = (typeof SURFACE_OPERATION_KEYS)[number];

/**
 * The legacy binary content part, which left `@ag-ui/core` in 1.0. Old
 * producers still send it, so this boundary keeps reading it — typed locally,
 * because the protocol no longer knows the shape.
 */
interface LegacyBinaryInputContent {
  type: "binary";
  mimeType: string;
  id?: string;
  url?: string;
  data?: string;
  filename?: string;
}

const isBinaryContent = (
  content: InputContent | LegacyBinaryInputContent,
): content is LegacyBinaryInputContent => content.type === "binary";

const isTextContent = (
  content: InputContent,
): content is Extract<InputContent, { type: "text" }> =>
  content.type === "text";

type MediaContent = Extract<
  ContentPart,
  { type: "image" | "audio" | "video" | "document" }
>;

const isMediaContent = (content: ContentPart): content is MediaContent =>
  content.type === "image" ||
  content.type === "audio" ||
  content.type === "video" ||
  content.type === "document";

type A2ARawBytes = Extract<
  NonNullable<A2APart["content"]>,
  { $case: "raw" }
>["value"];

const base64ToBytes = (value: string): A2ARawBytes => {
  const nodeBuffer = (
    globalThis as {
      Buffer?: { from(input: string, encoding: string): Uint8Array };
    }
  ).Buffer;
  if (!nodeBuffer) {
    throw new Error(
      "Inline binary/media A2A parts require globalThis.Buffer (Node.js >=20.19 or a Buffer polyfill) because @a2a-js/sdk serializes raw Part bytes using Buffer.",
    );
  }
  return nodeBuffer.from(value, "base64") as A2ARawBytes;
};

/**
 * A 1.0 media part as an A2A v1.0 Part: inline data as raw bytes, a URL as a url.
 * A provider file handle only means something to that provider, so it has no
 * A2A form and is dropped with a warning.
 */
const createMediaFilePart = (content: MediaContent): A2APart | null => {
  const { source } = content;
  if (source.type === "data") {
    return {
      content: { $case: "raw", value: base64ToBytes(source.value) },
      filename: "",
      mediaType: source.mimeType ?? "",
      metadata: undefined,
    };
  }
  if (source.type === "url") {
    return {
      content: { $case: "url", value: source.value },
      filename: "",
      mediaType: source.mimeType ?? "",
      metadata: undefined,
    };
  }
  console.warn(
    `[convertAGUIMessagesToA2A] Dropping ${content.type} content: a provider file source${
      source.provider ? ` (${source.provider})` : ""
    } has no A2A equivalent`,
  );
  return null;
};

const createTextPart = (text: string): A2APart => ({
  content: { $case: "text", value: text },
  filename: "",
  mediaType: "text/plain",
  metadata: undefined,
});

const createDataPart = (
  data: unknown,
  mediaType = "",
  metadata?: Record<string, unknown>,
): A2APart => ({
  content: { $case: "data", value: data },
  filename: "",
  mediaType,
  metadata,
});

const createFilePart = (content: LegacyBinaryInputContent): A2APart | null => {
  if (content.url) {
    return {
      content: { $case: "url", value: content.url },
      filename: content.filename ?? "",
      mediaType: content.mimeType ?? "",
      metadata: undefined,
    };
  }

  if (content.data) {
    return {
      content: { $case: "raw", value: base64ToBytes(content.data) },
      filename: content.filename ?? "",
      mediaType: content.mimeType ?? "",
      metadata: undefined,
    };
  }

  return null;
};

const extractSurfaceOperation = (
  payload: unknown,
): { surfaceId: string; operation: Record<string, unknown> } | null => {
  if (!payload || typeof payload !== "object") {
    return null;
  }

  const record = payload as Record<string, unknown>;

  for (const key of SURFACE_OPERATION_KEYS) {
    const value = record[key as SurfaceOperationKey];
    if (
      value &&
      typeof value === "object" &&
      (value as { surfaceId?: unknown }).surfaceId
    ) {
      const surfaceId = (value as { surfaceId?: unknown }).surfaceId;
      if (typeof surfaceId === "string" && surfaceId.length > 0) {
        return { surfaceId, operation: record };
      }
    }
  }

  return null;
};

const safeJsonParse = (value: string): unknown => {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
};

const messageContentToParts = (message: Message): A2APart[] => {
  const parts: A2APart[] = [];
  const { content } = message as { content?: Message["content"] };

  if (typeof content === "string") {
    const trimmed = content.trim();
    if (trimmed.length > 0) {
      parts.push(createTextPart(trimmed));
    }
  } else if (Array.isArray(content)) {
    for (const chunk of content) {
      if (isTextContent(chunk)) {
        const value = chunk.text.trim();
        if (value.length > 0) {
          parts.push(createTextPart(value));
        }
      } else if (isMediaContent(chunk)) {
        const filePart = createMediaFilePart(chunk);
        if (filePart) {
          parts.push(filePart);
        }
      } else if (isBinaryContent(chunk)) {
        const filePart = createFilePart(chunk);
        if (filePart) {
          parts.push(filePart);
        } else {
          // An id-only legacy part carries no url and no data, so there is
          // nothing to put in an A2A file part. It was dropped silently before:
          // an attachment left the message and nothing anywhere recorded it.
          // The adapters that also drop it — mastra, aws-strands — log it;
          // langgraph does not drop it at all, forwarding the id as a
          // reference URL instead, which is why it has nothing to log.
          console.warn(
            `[convertAGUIMessagesToA2A] Dropping binary content: no url or data provided (id: ${
              chunk.id ?? "none"
            }, filename: ${chunk.filename ?? "none"})`,
          );
        }
      } else {
        parts.push(createDataPart(chunk));
      }
    }
  } else if (content && typeof content === "object") {
    parts.push(createDataPart(content as Record<string, unknown>));
  }

  if (
    message.role === "assistant" &&
    "toolCalls" in message &&
    message.toolCalls?.length
  ) {
    for (const toolCall of message.toolCalls) {
      parts.push(
        createDataPart({
          type: TOOL_CALL_PART_TYPE,
          id: toolCall.id,
          name: toolCall.function.name,
          arguments: safeJsonParse(toolCall.function.arguments),
          rawArguments: toolCall.function.arguments,
        }),
      );
    }
  }

  if (message.role === "tool") {
    const payload =
      typeof message.content === "string"
        ? safeJsonParse(message.content)
        : message.content;
    parts.push(
      createDataPart({
        type: TOOL_RESULT_PART_TYPE,
        toolCallId: message.toolCallId,
        payload,
      }),
    );
  }

  return parts;
};

export function convertAGUIMessagesToA2A(
  messages: Message[],
  options: ConvertAGUIMessagesOptions = {},
): ConvertedA2AMessages {
  const history: A2AMessage[] = [];
  const includeToolMessages = options.includeToolMessages ?? true;
  const contextId = options.contextId;

  for (const message of messages) {
    if (message.role === "activity") {
      continue;
    }

    if (message.role === "tool" && !includeToolMessages) {
      continue;
    }

    if (message.role === "system" || message.role === "developer") {
      continue;
    }

    const mappedRole =
      ROLE_MAP[message.role] ??
      (message.role === "tool" ? Role.ROLE_AGENT : undefined);

    if (mappedRole === undefined) {
      continue;
    }

    const parts = messageContentToParts(message);

    if (parts.length === 0 && mappedRole !== Role.ROLE_AGENT) {
      continue;
    }

    const messageId = message.id ?? randomUUID();

    history.push({
      messageId,
      contextId: contextId ?? "",
      taskId: "",
      role: mappedRole,
      parts,
      metadata: undefined,
      extensions: [],
      referenceTaskIds: [],
    });
  }

  const latestUserMessage = [...history]
    .reverse()
    .find((msg) => msg.role === Role.ROLE_USER);

  return {
    contextId,
    history,
    latestUserMessage,
  };
}

function resolveMappedMessageId(
  originalId: string,
  options: ConvertA2AEventOptions,
  aliasKey?: string,
): string {
  if (aliasKey) {
    const existingAliasId = options.messageIdMap.get(aliasKey);
    if (existingAliasId) {
      options.messageIdMap.set(originalId, existingAliasId);
      return existingAliasId;
    }
  }

  const existingId = options.messageIdMap.get(originalId);
  if (existingId) {
    if (aliasKey) {
      options.messageIdMap.set(aliasKey, existingId);
    }
    return existingId;
  }

  const newId = randomUUID();
  options.messageIdMap.set(originalId, newId);
  if (aliasKey) {
    options.messageIdMap.set(aliasKey, newId);
  }
  return newId;
}

function convertMessageToEvents(
  message: A2AMessage,
  options: ConvertA2AEventOptions,
  aliasKey?: string,
): BaseEvent[] {
  const role = options.role ?? "assistant";
  const events: BaseEvent[] = [];

  const originalId = message.messageId || randomUUID();
  const mappedId = resolveMappedMessageId(originalId, options, aliasKey);

  const openToolCalls = new Set<string>();

  for (const part of message.parts ?? []) {
    if (part.content?.$case === "text") {
      const partText = part.content.value ?? "";
      if (partText) {
        const previousText = options.getCurrentText?.(mappedId) ?? "";

        if (partText !== previousText) {
          const deltaText = partText.startsWith(previousText)
            ? partText.slice(previousText.length)
            : partText;

          if (deltaText.length > 0) {
            const chunkEvent: TextMessageChunkEvent = {
              type: EventType.TEXT_MESSAGE_CHUNK,
              messageId: mappedId,
              role,
              delta: deltaText,
            };
            options.onTextDelta?.({ messageId: mappedId, delta: deltaText });
            events.push(chunkEvent);
          }
        }
      }
      continue;
    }

    if (part.content?.$case === "data") {
      const payload = part.content.value;

      if (
        payload &&
        typeof payload === "object" &&
        (payload as Record<string, unknown>).type === TOOL_CALL_PART_TYPE
      ) {
        const record = payload as Record<string, unknown>;
        const toolCallId =
          typeof record.id === "string" && record.id.length > 0
            ? record.id
            : randomUUID();
        const toolCallName =
          typeof record.name === "string" && record.name.length > 0
            ? record.name
            : "unknown_tool";
        const args = record.arguments;

        const startEvent: ToolCallStartEvent = {
          type: EventType.TOOL_CALL_START,
          toolCallId,
          toolCallName,
          parentMessageId: mappedId,
        };
        events.push(startEvent);

        if (args !== undefined) {
          const argsEvent: ToolCallArgsEvent = {
            type: EventType.TOOL_CALL_ARGS,
            toolCallId,
            delta: JSON.stringify(args),
          };
          events.push(argsEvent);
        }

        openToolCalls.add(toolCallId);
        continue;
      }

      if (
        payload &&
        typeof payload === "object" &&
        (payload as Record<string, unknown>).type === TOOL_RESULT_PART_TYPE &&
        typeof (payload as Record<string, unknown>).toolCallId === "string" &&
        ((payload as Record<string, unknown>).toolCallId as string).length > 0
      ) {
        const record = payload as Record<string, unknown>;
        const toolCallId = record.toolCallId as string;
        const toolResultEvent: ToolCallResultEvent = {
          type: EventType.TOOL_CALL_RESULT,
          toolCallId,
          content: JSON.stringify(record.payload ?? payload),
          messageId: randomUUID(),
          role: "tool",
        };
        events.push(toolResultEvent);

        if (openToolCalls.has(toolCallId)) {
          const endEvent: ToolCallEndEvent = {
            type: EventType.TOOL_CALL_END,
            toolCallId,
          };
          events.push(endEvent);
          openToolCalls.delete(toolCallId);
        }

        continue;
      }

      const surfaceOperation = extractSurfaceOperation(payload);
      if (surfaceOperation && options.surfaceTracker) {
        const tracker = options.surfaceTracker;
        const { surfaceId, operation } = surfaceOperation;
        const hasSeenSurface = tracker.has(surfaceId);

        if (!hasSeenSurface) {
          tracker.add(surfaceId);
          events.push({
            type: EventType.ACTIVITY_SNAPSHOT,
            messageId: surfaceId,
            activityType: "a2ui-surface",
            content: { operations: [] },
            replace: false,
          } as BaseEvent);
        }

        events.push({
          type: EventType.ACTIVITY_DELTA,
          messageId: surfaceId,
          activityType: "a2ui-surface",
          patch: [
            {
              op: "add",
              path: "/operations/-",
              value: operation,
            },
          ],
        } as BaseEvent);

        continue;
      }

      continue;
    }

    // Ignore other part cases for now.
  }

  for (const toolCallId of openToolCalls) {
    const endEvent: ToolCallEndEvent = {
      type: EventType.TOOL_CALL_END,
      toolCallId,
    };
    events.push(endEvent);
  }

  return events;
}

export function convertA2AEventToAGUIEvents(
  event: A2AStreamEvent,
  options: ConvertA2AEventOptions,
): BaseEvent[] {
  const events: BaseEvent[] = [];
  const source = options.source ?? "a2a";

  switch (event.payload?.$case) {
    case "message":
      return convertMessageToEvents(event.payload.value, options);

    case "statusUpdate": {
      const statusUpdate = event.payload.value;
      const statusMessage = statusUpdate.status?.message;
      const statusState = statusUpdate.status?.state;
      const aliasKey =
        statusState !== undefined &&
        statusState !== TaskState.TASK_STATE_UNSPECIFIED &&
        statusState !== TaskState.TASK_STATE_INPUT_REQUIRED
          ? `${statusUpdate.taskId}:status`
          : undefined;

      if (statusMessage) {
        return convertMessageToEvents(statusMessage, options, aliasKey);
      }
      return events;
    }

    case "task": {
      const rawEvent: RawEvent = {
        type: EventType.RAW,
        event: StreamResponse.toJSON(event),
        source,
      };
      events.push(rawEvent);
      return events;
    }

    default: {
      const rawEvent: RawEvent = {
        type: EventType.RAW,
        event: event?.payload ? StreamResponse.toJSON(event) : event,
        source,
      };
      events.push(rawEvent);
      return events;
    }
  }
}

export const sendMessageToA2AAgentTool = {
  name: "send_message_to_a2a_agent",
  description:
    "Sends a task to the agent named `agentName`, including the full conversation context and goal",
  parameters: {
    type: "object",
    properties: {
      agentName: {
        type: "string",
        description: "The name of the A2A agent to send the message to.",
      },
      task: {
        type: "string",
        description:
          "The comprehensive conversation-context summary and goal to be achieved regarding the user inquiry.",
      },
    },
    required: ["task"],
  },
} as const;
