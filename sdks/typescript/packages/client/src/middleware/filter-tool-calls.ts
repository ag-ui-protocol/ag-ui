import { Middleware } from "./middleware";
import { AbstractAgent } from "@/agent";
import {
  RunAgentInput,
  BaseEvent,
  EventType,
  Message,
  MessagesSnapshotEvent,
  ToolCallStartEvent,
  ToolCallArgsEvent,
  ToolCallEndEvent,
  ToolCallResultEvent,
} from "@ag-ui/core";
import { defer, Observable } from "rxjs";
import { filter, map } from "rxjs/operators";

type FilterToolCallsConfig =
  | { allowedToolCalls: string[]; disallowedToolCalls?: never }
  | { disallowedToolCalls: string[]; allowedToolCalls?: never };

export class FilterToolCallsMiddleware extends Middleware {
  private readonly allowedTools?: Set<string>;
  private readonly disallowedTools?: Set<string>;

  constructor(config: FilterToolCallsConfig) {
    super();

    // Runtime validation (belt and suspenders approach)
    if (config.allowedToolCalls && config.disallowedToolCalls) {
      throw new Error("Cannot specify both allowedToolCalls and disallowedToolCalls");
    }

    if (!config.allowedToolCalls && !config.disallowedToolCalls) {
      throw new Error("Must specify either allowedToolCalls or disallowedToolCalls");
    }

    if (config.allowedToolCalls) {
      this.allowedTools = new Set(config.allowedToolCalls);
    } else if (config.disallowedToolCalls) {
      this.disallowedTools = new Set(config.disallowedToolCalls);
    }
  }

  /**
   * One middleware instance serves every run, so the set of blocked IDs cannot live on it.
   *
   * A stalled run whose subscription is still open is the case that makes this concrete: with the
   * set on the instance, the next run starting wipes the IDs that were still filtering the stalled
   * run's events, and its `TOOL_CALL_ARGS`, `TOOL_CALL_END` and `TOOL_CALL_RESULT` start coming
   * through for a tool the caller disallowed. Clearing at the end of a run has the same problem
   * from the other direction.
   *
   * `defer` gives each subscription its own set, and `RUN_STARTED` resets it, which is what covers
   * two runs arriving down one subscription: `run()` is called once there, so anything keyed to the
   * call rather than to the event never fires for the second run.
   */
  run(input: RunAgentInput, next: AbstractAgent): Observable<BaseEvent> {
    return defer(() => {
      const blockedToolCallIds = new Set<string>();

      // Use runNext which already includes transformChunks
      return this.runNext(input, next).pipe(
        map((event): BaseEvent | null => {
          // A run boundary invalidates any IDs left over from a run that was interrupted before
          // its TOOL_CALL_RESULT arrived, and stops a reused tool call ID being shadowed by one.
          if (event.type === EventType.RUN_STARTED) {
            blockedToolCallIds.clear();
            return event;
          }

          // A snapshot restates the whole history, so a tool call filtered out
          // of the event stream would come straight back through it — name,
          // arguments and tool-result message included — unless the snapshot
          // is rewritten the same way.
          if (event.type === EventType.MESSAGES_SNAPSHOT) {
            return this.filterSnapshot(event as MessagesSnapshotEvent, blockedToolCallIds);
          }

          // Handle TOOL_CALL_START events
          if (event.type === EventType.TOOL_CALL_START) {
            const toolCallStartEvent = event as ToolCallStartEvent;
            const shouldFilter = this.shouldFilterTool(toolCallStartEvent.toolCallName);

            if (shouldFilter) {
              // Track this tool call ID as blocked
              blockedToolCallIds.add(toolCallStartEvent.toolCallId);
              return null; // Filter out this event
            }

            // A fresh START redefines the ID: an allowed call reusing an ID
            // blocked earlier in the run must not lose its ARGS/END/RESULT.
            blockedToolCallIds.delete(toolCallStartEvent.toolCallId);
            return event; // Allow this event
          }

          // Handle TOOL_CALL_ARGS events
          if (event.type === EventType.TOOL_CALL_ARGS) {
            const toolCallArgsEvent = event as ToolCallArgsEvent;
            return blockedToolCallIds.has(toolCallArgsEvent.toolCallId) ? null : event;
          }

          // Handle TOOL_CALL_END events
          if (event.type === EventType.TOOL_CALL_END) {
            const toolCallEndEvent = event as ToolCallEndEvent;
            return blockedToolCallIds.has(toolCallEndEvent.toolCallId) ? null : event;
          }

          // Handle TOOL_CALL_RESULT events
          if (event.type === EventType.TOOL_CALL_RESULT) {
            const toolCallResultEvent = event as ToolCallResultEvent;
            const isBlocked = blockedToolCallIds.has(toolCallResultEvent.toolCallId);

            if (isBlocked) {
              // Clean up the blocked ID after the last event
              blockedToolCallIds.delete(toolCallResultEvent.toolCallId);
              return null;
            }

            return event;
          }

          // Allow all other events through
          return event;
        }),
        filter((event): event is BaseEvent => event !== null),
      );
    });
  }

  /**
   * Rewrite a snapshot without the tool calls this middleware filters: calls
   * whose name is filtered, calls already blocked earlier in the run (by ID,
   * whatever name the snapshot spells), and the tool-result messages that
   * answer them. Stripped IDs join the blocked set, so a TOOL_CALL_RESULT
   * streamed after the snapshot stays filtered. A snapshot with nothing to
   * strip is returned as-is, by reference.
   */
  private filterSnapshot(
    event: MessagesSnapshotEvent,
    blockedToolCallIds: Set<string>,
  ): MessagesSnapshotEvent {
    if (!Array.isArray(event.messages)) {
      return event;
    }

    // Collect first, rewrite second: a tool-result message can precede the
    // assistant message that issued its call, and it must still be dropped.
    const strippedIds = new Set<string>();
    for (const message of event.messages) {
      if (message.role !== "assistant" || !Array.isArray(message.toolCalls)) {
        continue;
      }
      for (const toolCall of message.toolCalls) {
        const name = toolCall?.function?.name;
        if (
          toolCall &&
          (blockedToolCallIds.has(toolCall.id) ||
            (typeof name === "string" && this.shouldFilterTool(name)))
        ) {
          strippedIds.add(toolCall.id);
        }
      }
    }

    const isStrippedResult = (message: Message) =>
      message.role === "tool" &&
      (blockedToolCallIds.has(message.toolCallId) || strippedIds.has(message.toolCallId));

    if (strippedIds.size === 0 && !event.messages.some(isStrippedResult)) {
      return event;
    }

    for (const id of strippedIds) {
      blockedToolCallIds.add(id);
    }

    const messages: Message[] = [];
    for (const message of event.messages) {
      if (isStrippedResult(message)) {
        continue;
      }
      if (message.role === "assistant" && Array.isArray(message.toolCalls)) {
        const toolCalls = message.toolCalls.filter((toolCall) => !strippedIds.has(toolCall?.id));
        if (toolCalls.length !== message.toolCalls.length) {
          // An assistant message that only carried filtered calls (and no
          // content of its own) would render as an empty shell; the streamed
          // path never creates it, so drop it here too.
          const hasOwnContent =
            (typeof message.content === "string" && message.content.length > 0) ||
            message.encryptedValue !== undefined;
          if (toolCalls.length === 0 && !hasOwnContent) {
            continue;
          }
          messages.push({ ...message, toolCalls });
          continue;
        }
      }
      messages.push(message);
    }

    return { ...event, messages };
  }

  private shouldFilterTool(toolName: string): boolean {
    if (this.allowedTools) {
      // If using allowed list, filter out tools NOT in the list
      return !this.allowedTools.has(toolName);
    } else if (this.disallowedTools) {
      // If using disallowed list, filter out tools IN the list
      return this.disallowedTools.has(toolName);
    }

    return false;
  }
}
