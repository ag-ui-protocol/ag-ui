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

import {
  Message as StrandsMessage,
  TextBlock,
  type ContentBlock,
  type MessageData,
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

  /**
   * The prompt as a user message carrying the prompt's id, built the way
   * Strands would build it from `prompt`. Returns `prompt` itself when there is
   * no id, or when Strands would add no message for it.
   */
  addPromptIdTo<Prompt>(prompt: Prompt): Prompt | StrandsMessage[] {
    if (!this.promptId) return prompt;
    if (typeof prompt === "string") {
      return [this.promptMessage([new TextBlock(prompt)], undefined)];
    }
    if (!Array.isArray(prompt) || prompt.length === 0) return prompt;
    const [first, ...rest] = prompt as unknown[];
    if (first instanceof StrandsMessage) {
      return [
        this.promptMessage(first.content, first.metadata),
        ...(rest as StrandsMessage[]),
      ];
    }
    return [this.promptMessage(prompt as ContentBlock[], undefined)];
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

  private promptMessage(
    content: ContentBlock[],
    metadata: MessageData["metadata"],
  ): StrandsMessage {
    return new StrandsMessage({
      role: "user",
      content,
      metadata: withAguiMessageIds(metadata, [this.promptId!]),
    });
  }

  /** Writes the streamed ids onto the finished model message. */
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
