/**
 * The AG-UI messages a native Strands message corresponds to, recorded on it.
 *
 * The adapter builds the user message of a turn from a client message and
 * streams each assistant message as text messages under ids it generates. A
 * `MessageAddedEvent` hook that persists either one cannot otherwise tell the
 * client which of its messages it stored. The ids go under
 * `metadata.custom["ag-ui"].messageIds`: on the user message the client's id,
 * on each assistant message the text messages it streamed as, in stream order.
 */

import type {
  Message as StrandsMessage,
  MessageData,
} from "@strands-agents/sdk";

import { AG_UI_MESSAGE_METADATA_KEY } from "./utils";

/**
 * The ids of one run's native messages, collected as the run goes and written
 * onto each message before Strands appends it.
 *
 * @internal
 */
export class AguiMessageIds {
  private promptId: string | undefined;
  private streamedIds: string[] = [];

  /** Stores the id of the client's user message the prompt is built from. */
  setPromptId(messageId: string): void {
    this.promptId = messageId;
  }

  /** `metadata` with the prompt's id, or `metadata` itself when it has none. */
  addPromptIdTo(metadata: MessageData["metadata"]): MessageData["metadata"] {
    return this.promptId
      ? withAguiMessageIds(metadata, [this.promptId])
      : metadata;
  }

  /** Empties the streamed ids, so the next model message starts its own. */
  clearStreamedIds(): void {
    this.streamedIds = [];
  }

  /**
   * Adds `messageId` unless it is already the last one. A text message can
   * stay open into the next model message, so its id is recorded on each
   * message it streams text into.
   */
  addStreamedId(messageId: string): void {
    if (this.streamedIds.at(-1) !== messageId) this.streamedIds.push(messageId);
  }

  /** Writes the streamed ids onto the message a model call ends with. */
  writeStreamedIdsTo(message: StrandsMessage): void {
    // `metadata` is readonly in the SDK's types, not at runtime.
    (message as { metadata?: StrandsMessage["metadata"] }).metadata =
      withAguiMessageIds(message.metadata, this.streamedIds);
  }
}

/**
 * `metadata` with `messageIds` under `metadata.custom["ag-ui"]`, next to
 * whatever the adapter or Strands already put there. Returns a new object and
 * leaves `metadata` untouched.
 *
 * @internal
 */
export function withAguiMessageIds(
  metadata: MessageData["metadata"],
  messageIds: readonly string[],
): NonNullable<MessageData["metadata"]> {
  const custom = metadata?.custom ?? {};
  const agUi = custom[AG_UI_MESSAGE_METADATA_KEY];
  const ownFields =
    agUi && typeof agUi === "object" && !Array.isArray(agUi) ? agUi : {};
  return {
    ...metadata,
    custom: {
      ...custom,
      [AG_UI_MESSAGE_METADATA_KEY]: {
        ...ownFields,
        messageIds: [...messageIds],
      },
    },
  };
}
