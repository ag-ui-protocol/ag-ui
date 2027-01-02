import type {
  AgentCard as A2AAgentCard,
  Artifact as A2AArtifact,
  Message as A2AMessage,
  Part as A2APart,
  Role as A2ARole,
  SendMessageConfiguration,
  SendMessageRequest,
  SendMessageResult,
  StreamResponse as A2AStreamResponse,
  Task as A2ATask,
  TaskArtifactUpdateEvent as A2ATaskArtifactUpdateEvent,
  TaskState as A2ATaskState,
  TaskStatusUpdateEvent as A2ATaskStatusUpdateEvent,
} from "@a2a-js/sdk";
import type { Client as A2AClient } from "@a2a-js/sdk/client";
import type { Message as AGUIMessage } from "@ag-ui/client";

export type {
  A2AClient,
  A2AAgentCard,
  A2AArtifact,
  A2AMessage,
  A2APart,
  A2ARole,
  A2ATask,
  A2ATaskState,
  A2ATaskStatusUpdateEvent,
  A2ATaskArtifactUpdateEvent,
  A2AStreamResponse,
  SendMessageRequest,
  SendMessageConfiguration,
  SendMessageResult,
  AGUIMessage as AGUIConversationMessage,
};

export interface SurfaceTracker {
  has(surfaceId: string): boolean;
  add(surfaceId: string): void;
}

export type A2AStreamEvent = A2AStreamResponse;

export interface ConvertAGUIMessagesOptions {
  contextId?: string;
  includeToolMessages?: boolean;
}

export interface ConvertedA2AMessages {
  contextId?: string;
  history: A2AMessage[];
  latestUserMessage?: A2AMessage;
}

export interface ConvertA2AEventOptions {
  role?: "assistant" | "user";
  messageIdMap: Map<string, string>;
  onTextDelta?: (payload: { messageId: string; delta: string }) => void;
  source?: string;
  getCurrentText?: (messageId: string) => string | undefined;
  surfaceTracker?: SurfaceTracker;
}

export interface A2AAgentRunResultSummary {
  messages: Array<{ messageId: string; text: string }>;
  rawEvents: A2AStreamEvent[];
}
