import { Middleware } from "./middleware";
import { AbstractAgent } from "@/agent";
import {
  RunAgentInput,
  BaseEvent,
  EventType,
  Message,
  MessagesSnapshotEvent,
  RunStartedEvent,
  ToolCallStartEvent,
  ToolCallArgsEvent,
  ToolCallEndEvent,
  ToolCallResultEvent,
  ToolCall,
} from "@ag-ui/core";
import { defer, Observable } from "rxjs";
import { filter, map } from "rxjs/operators";

type FilterToolCallsConfig =
  | { allowedToolCalls: string[]; disallowedToolCalls?: never }
  | { disallowedToolCalls: string[]; allowedToolCalls?: never };

/**
 * One occurrence of a tool call ID. Providers may reuse an ID across turns
 * (e.g. `call_0` for every call), so the filter decision cannot be keyed by
 * ID alone: an earlier blocked `call_0` and a later allowed `call_0` are two
 * occurrences, and each keeps its own decision through completion and
 * through any snapshot that restates the history.
 */
interface ToolCallOccurrence {
  blocked: boolean;
  /** Assistant message that issued the call, when known. */
  parentMessageId?: string;
  /** Tool-result message that answered the call, when known. */
  resultMessageId?: string;
  resultSeen: boolean;
  /**
   * The call was seen streaming (its TOOL_CALL_START came through here),
   * rather than first appearing in a snapshot or echoed history. A live
   * TOOL_CALL_RESULT belongs to a streamed call in preference to an older
   * unanswered call that only a snapshot has mentioned.
   */
  streamed?: boolean;
}

/** Key for a tool result, by the call it answers and its own message ID. */
const resultKey = (toolCallId: string, messageId: string): string =>
  JSON.stringify([toolCallId, messageId]);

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
   * One middleware instance serves every run, so the occurrence ledger cannot live on it.
   *
   * A stalled run whose subscription is still open is the case that makes this concrete: with the
   * ledger on the instance, the next run starting wipes the occurrences that were still filtering
   * the stalled run's events, and its `TOOL_CALL_ARGS`, `TOOL_CALL_END` and `TOOL_CALL_RESULT`
   * start coming through for a tool the caller disallowed. Clearing at the end of a run has the
   * same problem from the other direction.
   *
   * `defer` gives each subscription its own ledger, and `RUN_STARTED` resets it, which is what
   * covers two runs arriving down one subscription: `run()` is called once there, so anything
   * keyed to the call rather than to the event never fires for the second run.
   */
  run(input: RunAgentInput, next: AbstractAgent): Observable<BaseEvent> {
    return defer(() => {
      const occurrencesById = new Map<string, ToolCallOccurrence[]>();
      // Decisions of tool-call streams currently open, by ID (a stack, in
      // case same-ID streams overlap). ARGS/END follow the decision made at
      // their START until END closes the stream: a snapshot can append an
      // older occurrence of the same ID to the ledger mid-stream, and that
      // older call's decision must not take over the open stream.
      const openStreamDecisions = new Map<string, boolean[]>();
      // Results omitted because their owner was ambiguous, whether a
      // snapshot omitted them (see filterMessages) or they arrived live
      // while conflicting calls were still unanswered. The omission has
      // to stick for the rest of the run, in both directions: a result a
      // snapshot omitted would otherwise be handed to the earliest
      // unanswered call when it arrives live — the allowed one, whenever
      // it came first — forwarded, and then kept by every later snapshot
      // through the exact message-ID match that forwarding recorded; and
      // a result omitted live would otherwise reappear in the next
      // snapshot that restates it. Remembering the result itself, rather
      // than assigning it to a blocked occurrence, leaves the calls' own
      // accounting (who is still awaiting a result) exactly as it was.
      const ambiguousResultIds = new Set<string>();
      const occurrencesFor = (toolCallId: string): ToolCallOccurrence[] => {
        let occurrences = occurrencesById.get(toolCallId);
        if (!occurrences) {
          occurrences = [];
          occurrencesById.set(toolCallId, occurrences);
        }
        return occurrences;
      };

      // Use runNext which already includes transformChunks
      return this.runNext(input, next).pipe(
        map((event): BaseEvent | null => {
          // A run boundary invalidates any occurrences left over from a run that was interrupted
          // before its TOOL_CALL_RESULT arrived, and stops a reused tool call ID being shadowed
          // by one.
          if (event.type === EventType.RUN_STARTED) {
            occurrencesById.clear();
            openStreamDecisions.clear();
            ambiguousResultIds.clear();
            // RUN_STARTED can echo the request history in `input.messages`;
            // a filtered call would reappear through it when the client
            // restores that history, so run the echoed messages through the
            // same filter (after the reset) and leave the rest of the
            // input untouched.
            const runStarted = event as RunStartedEvent;
            if (runStarted.input && Array.isArray(runStarted.input.messages)) {
              const messages = this.filterMessages(
                runStarted.input.messages,
                occurrencesById,
                ambiguousResultIds,
              );
              if (messages !== runStarted.input.messages) {
                return { ...runStarted, input: { ...runStarted.input, messages } };
              }
            }
            return event;
          }

          // A snapshot restates the whole history, so a tool call filtered out
          // of the event stream would come straight back through it — name,
          // arguments and tool-result message included — unless the snapshot
          // is rewritten the same way.
          if (event.type === EventType.MESSAGES_SNAPSHOT) {
            return this.filterSnapshot(
              event as MessagesSnapshotEvent,
              occurrencesById,
              ambiguousResultIds,
            );
          }

          // Handle TOOL_CALL_START events. A fresh START is a new occurrence
          // of the ID: an allowed call reusing an ID blocked earlier in the
          // run must not lose its ARGS/END/RESULT, and the earlier blocked
          // occurrence stays blocked for snapshots that restate it.
          if (event.type === EventType.TOOL_CALL_START) {
            const toolCallStartEvent = event as ToolCallStartEvent;
            const blocked = this.shouldFilterTool(toolCallStartEvent.toolCallName);
            occurrencesFor(toolCallStartEvent.toolCallId).push({
              blocked,
              parentMessageId: toolCallStartEvent.parentMessageId,
              resultSeen: false,
              streamed: true,
            });
            const open = openStreamDecisions.get(toolCallStartEvent.toolCallId) ?? [];
            open.push(blocked);
            openStreamDecisions.set(toolCallStartEvent.toolCallId, open);
            return blocked ? null : event;
          }

          // ARGS/END belong to the open stream for the ID, so they keep the
          // decision made at its START even if a snapshot has since appended
          // an older occurrence of the same ID to the ledger. Without an
          // open stream, fall back to the most recent occurrence.
          if (event.type === EventType.TOOL_CALL_ARGS) {
            const toolCallArgsEvent = event as ToolCallArgsEvent;
            const open = openStreamDecisions.get(toolCallArgsEvent.toolCallId);
            if (open && open.length > 0) {
              return open[open.length - 1] ? null : event;
            }
            const occurrences = occurrencesById.get(toolCallArgsEvent.toolCallId);
            const current = occurrences?.[occurrences.length - 1];
            return current?.blocked ? null : event;
          }

          if (event.type === EventType.TOOL_CALL_END) {
            const toolCallEndEvent = event as ToolCallEndEvent;
            const open = openStreamDecisions.get(toolCallEndEvent.toolCallId);
            if (open && open.length > 0) {
              return open.pop() ? null : event;
            }
            const occurrences = occurrencesById.get(toolCallEndEvent.toolCallId);
            const current = occurrences?.[occurrences.length - 1];
            return current?.blocked ? null : event;
          }

          // Handle TOOL_CALL_RESULT events. An exact result-message-ID
          // match wins first. Otherwise the result answers a streamed
          // occurrence still awaiting one: an older unanswered call —
          // whether it only a snapshot has mentioned, or it streamed in an
          // earlier turn and never returned — must not claim the new call's
          // result (which would expose a blocked result, or drop an allowed
          // one, depending on the tool order — and would make the filtered
          // history depend on whether the result or the next snapshot
          // arrives first). Among streamed calls awaiting a result, the
          // most recent call's parent batch goes first, but within one
          // known parent the calls are answered in call order: two calls
          // under one assistant message both end before their results
          // arrive in order, so newest-first would hand the first result
          // to the second call. Only when no streamed call is awaiting a
          // result does the earliest unanswered occurrence take it — and
          // not even then when several unanswered occurrences disagree on
          // filtering: with no streamed ordering to go by, the owner is
          // ambiguous in exactly the snapshot sense, so the result is
          // omitted (and remembered, so the next snapshot omits it too)
          // rather than handed to the allowed call whenever it came
          // first. The calls stay unanswered, so a further unmatched
          // result is omitted the same way, while an exact match still
          // passes. If every occurrence is already answered and their filter
          // decisions conflict, an unmatched result is a replay whose
          // owner cannot be told from insertion order (a snapshot may
          // have appended an older call after the streamed one), so it is
          // dropped rather than assigned; an exact match above still
          // passes. The occurrence is kept, not forgotten: a later
          // snapshot in the same run must still recognise the blocked
          // call even if it renames it.
          if (event.type === EventType.TOOL_CALL_RESULT) {
            const toolCallResultEvent = event as ToolCallResultEvent;
            // A result already omitted from a snapshot as ambiguous stays
            // filtered when it arrives live, and is not recorded against
            // any occurrence: recording it would let later snapshots keep
            // it through the exact message-ID match. It had no exact owner
            // when it was omitted, so this does not override one.
            if (
              ambiguousResultIds.has(
                resultKey(toolCallResultEvent.toolCallId, toolCallResultEvent.messageId),
              )
            ) {
              return null;
            }
            const occurrences = occurrencesById.get(toolCallResultEvent.toolCallId) ?? [];
            const exact = occurrences.find(
              (candidate) => candidate.resultMessageId === toolCallResultEvent.messageId,
            );
            const pendingStreamed = occurrences.filter(
              (candidate) => candidate.streamed && !candidate.resultSeen,
            );
            const newestStreamed = pendingStreamed[pendingStreamed.length - 1];
            const streamed =
              newestStreamed?.parentMessageId !== undefined
                ? pendingStreamed.find(
                    (candidate) => candidate.parentMessageId === newestStreamed.parentMessageId,
                  )
                : newestStreamed;
            const pending = occurrences.find((candidate) => !candidate.resultSeen);
            if (
              !exact &&
              !streamed &&
              occurrences.some((candidate) => !candidate.resultSeen && candidate.blocked) &&
              occurrences.some((candidate) => !candidate.resultSeen && !candidate.blocked)
            ) {
              ambiguousResultIds.add(
                resultKey(toolCallResultEvent.toolCallId, toolCallResultEvent.messageId),
              );
              return null;
            }
            if (
              !exact &&
              !streamed &&
              !pending &&
              occurrences.some((candidate) => candidate.blocked) &&
              occurrences.some((candidate) => !candidate.blocked)
            ) {
              return null;
            }
            const occurrence = exact ?? streamed ?? pending ?? occurrences[occurrences.length - 1];
            if (occurrence) {
              occurrence.resultSeen = true;
              occurrence.resultMessageId ??= toolCallResultEvent.messageId;
            }
            return occurrence?.blocked ? null : event;
          }

          // Allow all other events through
          return event;
        }),
        filter((event): event is BaseEvent => event !== null),
      );
    });
  }

  /**
   * Rewrite a snapshot without the tool calls this middleware filters.
   *
   * Each call in the snapshot is one occurrence of its ID, matched to the
   * occurrence ledger by, in order: the assistant message that issued it
   * (`parentMessageId` from its streamed START, or the message ID recorded
   * from an earlier snapshot), its position among same-ID calls when the
   * snapshot restates several of them, and finally its name — an allowed
   * name with only a blocked occurrence on record is that blocked call
   * renamed, while an allowed name with an allowed occurrence on record is
   * the allowed reuse. Calls first seen in a snapshot join the ledger, so
   * replaying the snapshot, or a TOOL_CALL_RESULT streamed after it, keeps
   * the same decision; a snapshot that renames an occurrence to a filtered
   * tool blocks that occurrence from then on. Tool-result messages are
   * matched by result message ID first, then to the current turn's
   * unanswered same-ID calls before the result (an earlier turn's
   * unanswered call must not claim a later turn's result), else in order
   * to the same-ID calls in the snapshot. When the current turn holds
   * several unanswered same-ID calls whose filter decisions conflict and
   * the unmatched results do not cover them one-for-one, a result's owner
   * is ambiguous: the allowed call is kept but the result is omitted,
   * since assigning it in order would expose it whenever the allowed
   * call happens to come first. An omitted result is remembered for the
   * rest of the run (`ambiguousResultIds`), so neither a live
   * TOOL_CALL_RESULT with the same message ID nor a later snapshot
   * restating it brings it back.
   * Stripping an earlier blocked occurrence never re-blocks a later allowed
   * occurrence of the same ID that is still streaming. A snapshot with
   * nothing to strip is returned as-is, by reference.
   */
  private filterSnapshot(
    event: MessagesSnapshotEvent,
    occurrencesById: Map<string, ToolCallOccurrence[]>,
    ambiguousResultIds: Set<string>,
  ): MessagesSnapshotEvent {
    if (!Array.isArray(event.messages)) {
      return event;
    }
    const messages = this.filterMessages(event.messages, occurrencesById, ambiguousResultIds);
    return messages === event.messages ? event : { ...event, messages };
  }

  private filterMessages(
    inputMessages: Message[],
    occurrencesById: Map<string, ToolCallOccurrence[]>,
    ambiguousResultIds: Set<string>,
  ): Message[] {
    const event = { messages: inputMessages };

    interface SnapshotCall {
      message: Message;
      messageIndex: number;
      toolCall: ToolCall;
      blocked: boolean;
      occurrence: ToolCallOccurrence;
      resultAssigned: boolean;
    }

    // Collect first, rewrite second: a tool-result message can precede the
    // assistant message that issued its call, and it must still be dropped.
    const callsById = new Map<string, SnapshotCall[]>();
    event.messages.forEach((message, messageIndex) => {
      if (message.role !== "assistant" || !Array.isArray(message.toolCalls)) {
        return;
      }
      for (const toolCall of message.toolCalls) {
        if (!toolCall) {
          continue;
        }
        const calls = callsById.get(toolCall.id) ?? [];
        calls.push({
          message,
          messageIndex,
          toolCall,
          blocked: false,
          // Placeholder, replaced by classification below.
          occurrence: { blocked: false, resultSeen: false },
          resultAssigned: false,
        });
        callsById.set(toolCall.id, calls);
      }
    });

    const strippedToolCalls = new Set<SnapshotCall["toolCall"]>();
    for (const [toolCallId, calls] of callsById) {
      const ledger = occurrencesById.get(toolCallId) ?? [];
      occurrencesById.set(toolCallId, ledger);
      const matched = new Set<ToolCallOccurrence>();
      const nameFiltered = (call: SnapshotCall) => {
        const name = call.toolCall.function?.name;
        return typeof name === "string" && this.shouldFilterTool(name);
      };
      const assign = (call: SnapshotCall, occurrence: ToolCallOccurrence) => {
        matched.add(occurrence);
        call.occurrence = occurrence;
        // Persist the decision on the occurrence itself: a snapshot that
        // renames this call to a filtered tool blocks it for later
        // snapshots and results too, not just for this rewrite. Other
        // occurrences of the same ID keep their own decision.
        occurrence.blocked = occurrence.blocked || nameFiltered(call);
        call.blocked = occurrence.blocked;
        occurrence.parentMessageId ??= call.message.id;
      };

      // 1. The assistant message that issued the call.
      for (const call of calls) {
        const occurrence = ledger.find(
          (candidate) => !matched.has(candidate) && candidate.parentMessageId === call.message.id,
        );
        if (occurrence) {
          assign(call, occurrence);
        }
      }
      // 2. Position among same-ID calls, when the snapshot restates several:
      //    history order is the only signal left if a blocked call was
      //    renamed to an allowed name.
      if (calls.length >= 2) {
        calls.forEach((call, index) => {
          const occurrence = ledger[index];
          if (!matched.has(call.occurrence) && occurrence && !matched.has(occurrence)) {
            assign(call, occurrence);
          }
        });
      }
      // 3. Name, against whatever occurrences remain unmatched.
      for (const call of calls) {
        if (matched.has(call.occurrence)) {
          continue;
        }
        const unmatched = ledger.filter((candidate) => !matched.has(candidate));
        const occurrence = nameFiltered(call)
          ? unmatched.find((candidate) => candidate.blocked)
          : (unmatched.find((candidate) => !candidate.blocked) ??
            unmatched.find((candidate) => candidate.blocked));
        if (occurrence) {
          assign(call, occurrence);
        } else {
          // First seen in this snapshot: record it so replays and a later
          // streamed result keep the same decision.
          const fresh: ToolCallOccurrence = {
            blocked: nameFiltered(call),
            parentMessageId: call.message.id,
            resultSeen: false,
          };
          ledger.push(fresh);
          assign(call, fresh);
        }
      }

      for (const call of calls) {
        if (call.blocked) {
          strippedToolCalls.add(call.toolCall);
        }
      }
    }

    const strippedResults = new Set<Message>();
    // Turns (by user-boundary index and tool call ID) where an unmatched
    // result was already omitted as ambiguous: later unmatched results in
    // the same turn stay omitted instead of becoming assignable once the
    // remaining count happens to line up.
    const ambiguousTurns = new Set<string>();
    event.messages.forEach((message, messageIndex) => {
      if (message.role !== "tool") {
        return;
      }
      // Omitted as ambiguous earlier in this run: stays omitted however
      // often the snapshot restates it.
      if (ambiguousResultIds.has(resultKey(message.toolCallId, message.id))) {
        strippedResults.add(message);
        return;
      }
      const ledger = occurrencesById.get(message.toolCallId) ?? [];
      const calls = callsById.get(message.toolCallId) ?? [];
      // Exact result-message-ID match first. Otherwise the result belongs
      // to the current turn's unanswered same-ID calls before it, in
      // order: an earlier turn's unanswered call must not claim it, which
      // would keep a blocked call's result or strip an allowed one. But
      // when those calls disagree on filtering and the unmatched results
      // in the snapshot do not cover them one-for-one, the owner is
      // ambiguous and the result is omitted (an allowed result can be
      // omitted too — the accepted trade-off). Anything else falls back
      // to in-order matching, then to the earliest occurrence still
      // awaiting a result.
      const byMessageId = ledger.find((candidate) => candidate.resultMessageId === message.id);
      let call: SnapshotCall | undefined;
      if (byMessageId) {
        call = calls.find((candidate) => candidate.occurrence === byMessageId);
      } else {
        let turnStart = -1;
        for (let index = messageIndex - 1; index >= 0; index--) {
          if (event.messages[index].role === "user") {
            turnStart = index;
            break;
          }
        }
        const unansweredInTurn = calls.filter(
          (candidate) =>
            !candidate.resultAssigned &&
            candidate.messageIndex > turnStart &&
            candidate.messageIndex < messageIndex,
        );
        // Calls already claimed by an exact result ID are not candidates
        // for an unmatched result, and exact-matched results do not count
        // towards covering the candidates one-for-one.
        const candidates = unansweredInTurn.filter(
          (candidate) => candidate.occurrence.resultMessageId === undefined,
        );
        const knownResultIds = new Set(
          ledger
            .map((candidate) => candidate.resultMessageId)
            .filter((resultId) => resultId !== undefined),
        );
        let turnEnd = event.messages.length;
        for (let index = messageIndex + 1; index < event.messages.length; index++) {
          if (event.messages[index].role === "user") {
            turnEnd = index;
            break;
          }
        }
        const unmatchedResults = event.messages.filter(
          (candidate, index) =>
            index >= messageIndex &&
            index < turnEnd &&
            candidate.role === "tool" &&
            candidate.toolCallId === message.toolCallId &&
            !knownResultIds.has(candidate.id),
        ).length;
        const decisionPool = candidates.length > 0 ? candidates : unansweredInTurn;
        const conflicting =
          decisionPool.some((candidate) => candidate.blocked) &&
          decisionPool.some((candidate) => !candidate.blocked);
        const turnKey = `${turnStart}:${message.toolCallId}`;
        if (
          unansweredInTurn.length > 0 &&
          conflicting &&
          (ambiguousTurns.has(turnKey) || unmatchedResults !== candidates.length)
        ) {
          ambiguousTurns.add(turnKey);
          ambiguousResultIds.add(resultKey(message.toolCallId, message.id));
          strippedResults.add(message);
          return;
        }
        call =
          candidates[0] ??
          unansweredInTurn[0] ??
          calls.find((candidate) => !candidate.resultAssigned);
      }
      const occurrence =
        byMessageId ??
        call?.occurrence ??
        ledger.find((candidate) => !candidate.resultSeen) ??
        ledger[ledger.length - 1];
      if (call) {
        call.resultAssigned = true;
      }
      if (occurrence) {
        occurrence.resultSeen = true;
        occurrence.resultMessageId ??= message.id;
        if (occurrence.blocked || call?.blocked) {
          strippedResults.add(message);
        }
      }
    });

    if (strippedToolCalls.size === 0 && strippedResults.size === 0) {
      return inputMessages;
    }

    const messages: Message[] = [];
    for (const message of event.messages) {
      if (strippedResults.has(message)) {
        continue;
      }
      if (message.role === "assistant" && Array.isArray(message.toolCalls)) {
        const toolCalls = message.toolCalls.filter((toolCall) => !strippedToolCalls.has(toolCall));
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

    return messages;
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
