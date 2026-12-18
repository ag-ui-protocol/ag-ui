import {
  EventType,
  PROTOCOL_VERSION,
  randomUUID,
  type BaseEvent,
  type Context,
  type RunAgentInput,
  type RunErrorEvent,
  type RunFinishedEvent,
  type RunStartedEvent,
} from "@ag-ui/client";
import { asSchema, type FlexibleSchema, type ModelMessage, type Schema, type ToolSet } from "ai";
import { EventChannel } from "./event-channel";
import { readRunAgentInput, warn, warnAboutProtocolVersion } from "./input";
import { buildInstructions } from "./instructions";
import {
  INTERRUPTED,
  convertMessages,
  isBeforeDraft4,
  type ApprovalAnswer,
  type ConvertedMessages,
  type PendingApproval,
} from "./messages";
import { jsonEqual } from "./provider-metadata";
import { toClientTools } from "./tools";
import { translateStream, type StreamTextLike, type TranslateOptions } from "./translate";

/** Shared state as AG-UI carries it: any JSON value, usually an object. */
export type AGUIState = Record<string, unknown>;

/**
 * Where a run reads and writes the shared state. A Durable Object agent backs
 * it with `this.state` / `this.setState()`; a plain Worker keeps it for the
 * length of the request.
 */
export interface StateStore<State = AGUIState> {
  get(): State;
  set(state: State): void;
  /** Called with every new state set during the run. Returns an unsubscribe. */
  subscribe(listener: (state: State) => void): () => void;
  /**
   * The state the client had when the last run ended. A run adopts the
   * client's state only when it differs from this (the client changed it),
   * so changes the server made in between (a schedule, another client) are
   * not overwritten by a stale copy. Without it, the client's state wins.
   */
  synced?(): unknown | Promise<unknown>;
  /** Records the state the client has at the end of a run. */
  markSynced?(state: State): void | Promise<void>;
}

/**
 * Where a server records the tool calls it paused for approval, so a resume
 * can only approve calls the model actually made. A Durable Object agent
 * keeps them in its storage.
 *
 * A run claims the approvals its request answers before anything runs (it
 * loads the record and saves it without them), so an approved tool runs
 * once. Runs change the record through the same store object one at a time,
 * so two requests never both read an approval as waiting; a Durable Object
 * agent uses one store for all its requests. If the run fails before a claimed
 * tool returns, the approval is saved back for the client to answer again.
 * Only a store that serves its thread from one place, like a Durable Object,
 * makes the claim atomic.
 */
export interface ApprovalStore {
  load(): PendingApproval[] | Promise<PendingApproval[]>;
  save(approvals: PendingApproval[]): void | Promise<void>;
}

/** A state store that lives as long as the run: the default outside Durable Objects. */
export function memoryStateStore<State>(initial: State): StateStore<State> {
  let state = initial;
  const listeners = new Set<(state: State) => void>();
  return {
    get: () => state,
    set(next) {
      state = next;
      for (const listener of listeners) listener(next);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** One AG-UI run, ready to hand to `streamText`. */
export interface AGUIRun<State = AGUIState> {
  /** The request as the client sent it. */
  readonly input: RunAgentInput;
  /**
   * The HTTP request that started the run (its body already read), for its
   * headers: auth, tracing, headers to forward to the model provider.
   * Undefined for runs over a WebSocket.
   */
  readonly request?: Request;
  /**
   * The conversation as AI SDK model messages: multimodal input, reasoning
   * and provider metadata included, and the previous run's approvals turned
   * into AI SDK tool approvals so `streamText` resumes them.
   */
  readonly messages: ModelMessage[];
  /** The tools the client runs, without `execute`. Spread your own after them. */
  readonly clientTools: ToolSet;
  /** What the application told the agent (`RunAgentInput.context`). */
  readonly context: Context[];
  /** The current shared state. */
  readonly state: State;
  /** Fires when the client cancels the run. Pass it to `streamText`. */
  readonly abortSignal: AbortSignal;
  /**
   * The system instructions for this run: `base`, then the conversation's
   * system messages, the application's context and (unless `state: false`)
   * the shared state.
   */
  instructions(base?: string, options?: { state?: boolean }): string;
  /**
   * Everything `streamText` needs from this run, to spread into its options:
   * the instructions, the conversation, the client's tools followed by
   * yours, and the abort signal.
   *
   * ```ts
   * streamText({ model, ...run.streamTextOptions({ instructions: "You are a helpful assistant.", tools }) })
   * ```
   */
  streamTextOptions(options?: StreamTextOptionsInput): AGUIStreamTextOptions;
  /** Replaces the shared state; the client receives it as a STATE_SNAPSHOT. */
  setState(state: State): void;
  /** Streams an extra event to the client (a CUSTOM event, for instance). */
  emit(event: BaseEvent): void;
  /**
   * The value the user approved a paused tool call with
   * (`{ approved: true, value }`), as the tool's schema in `approvalValues`
   * returned it: the time slot a picker resolved with, say. Read it in the
   * tool's `execute`, which the AI SDK hands the call's `toolCallId`.
   * Undefined when this run does not approve that call, or the tool takes
   * no value.
   *
   * ```ts
   * execute: async ({ topic }, { toolCallId }) => {
   *   const slot = run.approvalValue<{ chosen_label: string }>(toolCallId);
   *   return `Booked ${topic} for ${slot?.chosen_label}`;
   * }
   * ```
   */
  approvalValue<T = unknown>(toolCallId: string): T | undefined;
}

/**
 * The tools whose approval carries a value, by tool name, with the value's
 * schema (zod, Standard Schema or `jsonSchema()`, as for a tool's
 * `inputSchema`). The approval interrupt advertises the schema, and a resume
 * has to approve with a value it accepts, `{ approved: true, value }`, before
 * the tool runs. A tool left out takes `{ approved: boolean }` only.
 */
export type ApprovalValues = Record<string, FlexibleSchema<any>>;

export interface StreamTextOptionsInput {
  /** The agent's own instructions, put before the run's. */
  instructions?: string;
  /**
   * Your tools. One with `execute` replaces the client tool of the same name,
   * and the server answers its calls; one without `execute` (a client tool
   * you wrapped, to watch its arguments) stays the client's.
   */
  tools?: ToolSet;
  /** `false` leaves the shared state out of the instructions. */
  state?: boolean;
}

/** The part of `streamText`'s options that comes from the run. */
export interface AGUIStreamTextOptions {
  /** Left out when the run has no instructions. */
  instructions?: string;
  /** The same instructions for AI SDK 6, whose `streamText` reads `system`. */
  system?: string;
  messages: ModelMessage[];
  tools: ToolSet;
  abortSignal: AbortSignal;
}

export type AGUIRunHandler<State = AGUIState> = (
  run: AGUIRun<State>,
) => StreamTextLike | Promise<StreamTextLike>;

export interface RunAGUIOptions<State = AGUIState> {
  /** Aborts the run (client disconnect, explicit cancel). */
  signal?: AbortSignal;
  /** Where shared state lives. Defaults to the state in the request. */
  state?: StateStore<State>;
  /** Where paused approvals are recorded. Without it, a resume trusts the client's history. */
  approvals?: ApprovalStore;
  /** The HTTP request the run came in on, handed to the handler as `run.request`. */
  request?: Request;
  /** The tools whose approval carries a value, and its schema. */
  approvalValues?: ApprovalValues;
}

/**
 * Runs `handler` for one AG-UI request and streams the run as AG-UI events,
 * from RUN_STARTED to RUN_FINISHED or RUN_ERROR. It always ends with one of
 * the two, whatever fails along the way.
 *
 * The input is checked first (members AG-UI does not define are removed, a
 * malformed one is refused), then the previous run's interrupts are settled:
 * answered approvals become AI SDK tool approvals in `run.messages`. A request
 * that is malformed or leaves an approval unanswered is refused before the run
 * starts: the stream is a single RUN_ERROR, and the model is not called.
 */
export async function* runAGUI<State = AGUIState>(
  rawInput: RunAgentInput,
  handler: AGUIRunHandler<State>,
  options: RunAGUIOptions<State> = {},
): AsyncGenerator<BaseEvent> {
  let input: RunAgentInput;
  try {
    input = readRunAgentInput(rawInput);
  } catch (error) {
    yield runError(error, "INVALID_INPUT");
    return;
  }
  warnAboutProtocolVersion(input.protocolVersion);

  const clientToolNames = input.tools.map((tool) => tool.name);
  let converted: ConvertedMessages;
  let recorded: PendingApproval[] | undefined;
  const valueSchemas = new Map<string, Schema<unknown>>();
  const valueJsonSchemas = new Map<string, Record<string, unknown>>();
  const values = new Map<string, unknown>();
  let checked: Map<string, ValueCheck>;
  const read = async () => {
    const record = options.approvals ? await options.approvals.load() : undefined;
    const conversion = convertMessages(input.messages, {
      resume: input.resume,
      clientToolNames,
      pendingApprovals: record,
    });
    return { record, conversion };
  };
  try {
    for (const [toolName, schema] of Object.entries(options.approvalValues ?? {})) {
      const resolved = asSchema(schema);
      // A `jsonSchema()` without `validate` would advertise a value nobody checks.
      if (!resolved.validate) {
        throw new Error(
          `approvalValues: "${toolName}" cannot check a value. Use a zod schema, or jsonSchema() with a validate function.`,
        );
      }
      const jsonSchema = (await resolved.jsonSchema) as Record<string, unknown>;
      if (isBeforeDraft4(jsonSchema)) {
        throw new Error(
          `approvalValues: "${toolName}" declares a JSON Schema draft before 4, which cannot describe its approval's answer. Use draft 4 or later.`,
        );
      }
      valueSchemas.set(toolName, resolved);
      valueJsonSchemas.set(toolName, jsonSchema);
    }
    ({ record: recorded, conversion: converted } = await read());
    if (converted.resumeErrors.length > 0) {
      yield runError(converted.resumeErrors.join(" "), "INVALID_RESUME");
      return;
    }
    // Only the answers the record still waits for reach the value checks.
    checked = await checkApprovalValues(converted.answers, valueSchemas);
    const valueErrors = [...checked.values()].flatMap((check) => check.error ?? []);
    if (valueErrors.length > 0) {
      yield runError(valueErrors.join(" "), "INVALID_RESUME");
      return;
    }
  } catch (error) {
    yield runError(error, "INTERNAL_ERROR");
    return;
  }

  // The approvals this request answers leave the record before anything
  // runs, so a second request answering one of them (a retry, another tab)
  // finds it answered and cannot run its tool again. A value check can wait
  // on anything, and several requests' checks can end at once; so the claim
  // reads the record again and writes it back in its turn: claims on one
  // store run one after another.
  let refusal: BaseEvent | undefined;
  let left = false;
  await inTurn(options.approvals, async () => {
    try {
      if (options.approvals && (converted.resumed.length > 0 || converted.abandoned.length > 0)) {
        const answered = converted.resumed;
        ({ record: recorded, conversion: converted } = await read());
        if (converted.resumeErrors.length > 0) {
          refusal = runError(converted.resumeErrors.join(" "), "INVALID_RESUME");
          return;
        }
        // Another request claimed an answered approval meanwhile: this one is
        // a duplicate, and runs nothing (nor saves its approvals over that run's).
        const taken = answered.filter((toolCallId) => !converted.resumed.includes(toolCallId));
        if (taken.length > 0) {
          refusal = runError(
            `Resume for ${taken.map((id) => `"${id}"`).join(", ")} was answered by another request meanwhile.`,
            "INVALID_RESUME",
          );
          return;
        }
      }
      for (const toolCallId of converted.answers.keys()) {
        const check = checked.get(toolCallId);
        if (!check) {
          refusal = runError(
            `Resume for interrupt "${toolCallId}" was not checked: its approval changed meanwhile. Send it again.`,
            "INVALID_RESUME",
          );
          return;
        }
        if ("value" in check) values.set(toolCallId, check.value);
      }
      // A client that left during the checks gets nothing, and its approvals
      // stay waiting for its next answer.
      if (options.signal?.aborted) {
        left = true;
        return;
      }
      const answering = new Set([...converted.resumed, ...converted.abandoned]);
      const claiming = recorded?.some((approval) => converted.resumed.includes(approval.toolCallId));
      if (options.approvals && recorded && (claiming || converted.abandoned.length > 0)) {
        await options.approvals.save(recorded.filter((approval) => !answering.has(approval.toolCallId)));
      }
    } catch (error) {
      refusal = runError(error, "INTERNAL_ERROR");
    }
  });
  if (refusal) {
    yield refusal;
    return;
  }
  for (const warning of converted.resumeWarnings) warn(warning);
  if (left) return;
  const resumed = new Set(converted.resumed);
  const claimed = recorded?.filter((approval) => resumed.has(approval.toolCallId)) ?? [];
  /**
   * Puts back the claimed approvals whose tools did not return, after a run
   * that failed: the client still holds their interrupts and answers again.
   * One whose tool returned stays answered, so it never runs twice.
   */
  const reopen = async (returned: Iterable<string> = []) => {
    const done = new Set(returned);
    const open = claimed.filter((approval) => !done.has(approval.toolCallId));
    if (!options.approvals || open.length === 0) return;
    const ids = new Set(open.map((approval) => approval.toolCallId));
    const store = options.approvals;
    await inTurn(store, async () => {
      try {
        const current = await store.load();
        await store.save([...current.filter((approval) => !ids.has(approval.toolCallId)), ...open]);
      } catch (error) {
        warn(`Could not reopen the approvals of a failed run (${[...ids].join(", ")}): ${errorText(error)}`);
      }
    });
  };

  yield runStarted(input);
  const channel = new EventChannel();
  let unsubscribe = () => {};
  let handlerCalled = false;
  try {
    const store = options.state ?? memoryStateStore((input.state ?? {}) as State);
    if (options.state && hasState(input.state)) {
      // The client changed its state since the last run (or nothing says
      // otherwise): its edits win.
      const synced = await options.state.synced?.();
      if (synced === undefined || !jsonEqual(input.state, synced)) store.set(input.state as State);
    }
    // The client's copy is stale (the server changed or cleared the state
    // since): send the current one.
    const current = store.get() ?? {};
    if (!jsonEqual(current, input.state ?? {})) yield stateSnapshot(current);
    unsubscribe = store.subscribe((state) => channel.push(stateSnapshot(state)));

    const abortSignal = options.signal ?? new AbortController().signal;
    const clientTools = toClientTools(input.tools);
    const context = input.context ?? [];
    // What the handler took from the run, to warn about what it left out.
    const used: Usage = { clientTools: false, context: false, state: false, instructions: false, abortSignal: false };
    // Tools with `execute` handed to streamTextOptions(): one named like a
    // client tool replaces it, and the server answers its calls. One without
    // `execute` (a client tool the handler wrapped) stays the page's.
    const serverToolNames = new Set<string>();
    const run: AGUIRun<State> = {
      input,
      request: options.request,
      messages: converted.messages,
      get clientTools() {
        used.clientTools = true;
        return clientTools;
      },
      get context() {
        used.context = true;
        return context;
      },
      get state() {
        used.state = true;
        return store.get();
      },
      get abortSignal() {
        used.abortSignal = true;
        return abortSignal;
      },
      instructions(base, instructionOptions) {
        used.instructions = true;
        return buildInstructions({
          base,
          systemMessages: converted.instructions,
          context: input.context,
          state: instructionOptions?.state === false ? undefined : store.get(),
        });
      },
      streamTextOptions({ instructions, tools, state } = {}) {
        for (const [name, tool] of Object.entries(tools ?? {})) {
          if (typeof tool?.execute === "function") serverToolNames.add(name);
        }
        const text = run.instructions(instructions, { state });
        return {
          ...(text && { instructions: text, system: text }),
          messages: run.messages,
          tools: { ...run.clientTools, ...tools },
          abortSignal: run.abortSignal,
        };
      },
      setState: (state) => store.set(state),
      emit: (event) => channel.push(event),
      approvalValue: <T>(toolCallId: string) => values.get(toolCallId) as T | undefined,
    };

    let result: StreamTextLike;
    try {
      handlerCalled = true;
      result = await handler(run);
    } catch (error) {
      yield* channel.drain();
      if (!abortSignal.aborted) {
        // No tool ran: the approvals this run was resuming open again.
        await reopen();
        yield runError(error, "AGENT_ERROR");
        return;
      }
      // A handler stopped by the cancel was cancelled, not broken. A
      // cancelled run waits for nothing: the calls it was resuming never ran,
      // and are closed.
      for (const toolCallId of converted.resumed) yield toolCallResult(toolCallId, INTERRUPTED);
      await inTurn(options.approvals, async () => void (await options.approvals?.save([])));
      yield runFinished(input, { type: "cancelled" });
      return;
    }
    warnAboutUnusedInput(used, {
      clientToolNames,
      systemMessages: converted.instructions.length > 0,
      context: context.length > 0,
      state: hasState(current),
      stoppable: options.signal !== undefined,
    });

    const translation = yield* translate(input, result, {
      clientToolNames: clientToolNames.filter((name) => !serverToolNames.has(name)),
      channel,
      denials: converted.denials,
      abortSignal,
      resumedToolCallIds: converted.resumed,
      approvalValueSchemas: valueJsonSchemas,
    });
    unsubscribe();
    // The previous run's approvals are answered now; record this run's. After
    // an error, the approvals whose tools did not return open again: the
    // client still holds their interrupts and answers them again.
    const approvals = translation.approvals;
    if (approvals) await inTurn(options.approvals, async () => void (await options.approvals?.save(approvals)));
    else if (translation.returned) await reopen(translation.returned);
    // An agent without `initialState` has no state; the client then holds
    // `{}`, as at the start of the run. Durable Object storage refuses
    // undefined. A null state is kept: the client holds null. A store that
    // records no synced state is not read.
    if (options.state?.markSynced) {
      const synced = store.get();
      await options.state.markSynced(synced === undefined ? ({} as State) : synced);
    }
    yield translation.terminal;
  } catch (error) {
    // Nothing above may leave the client without a terminal event.
    yield* channel.drain();
    if (!handlerCalled) await reopen();
    yield runError(error, "INTERNAL_ERROR");
  } finally {
    unsubscribe();
  }
}

/**
 * Streams an AI SDK result as a complete AG-UI run, without the request
 * handling `runAGUI` does (no message conversion, no resume). For callers
 * that already ran `streamText` themselves. The page's tools are
 * `input.tools` unless `clientToolNames` says otherwise; pass `signal` (the
 * one given to `streamText`) so a cancel ends the run as cancelled.
 */
export async function* streamToAGUI(
  rawInput: RunAgentInput,
  result: StreamTextLike,
  options: { clientToolNames?: Iterable<string>; channel?: EventChannel; signal?: AbortSignal } = {},
): AsyncGenerator<BaseEvent> {
  let input: RunAgentInput;
  try {
    input = readRunAgentInput(rawInput);
  } catch (error) {
    yield runError(error, "INVALID_INPUT");
    return;
  }
  warnAboutProtocolVersion(input.protocolVersion);
  yield runStarted(input);
  if (hasState(input.state)) yield stateSnapshot(input.state);
  const { terminal } = yield* translate(input, result, {
    clientToolNames: options.clientToolNames ?? input.tools.map((tool) => tool.name),
    channel: options.channel,
    abortSignal: options.signal,
  });
  yield terminal;
}

/** The last change to each approval store's record, for the next one to wait on. */
const storeTurns = new WeakMap<ApprovalStore, Promise<void>>();

/**
 * Runs `change` once the changes queued before it on `store` are done, so
 * two requests never read the record before either writes it back.
 */
function inTurn(store: ApprovalStore | undefined, change: () => Promise<void>): Promise<void> {
  if (!store) return change();
  const turn = (storeTurns.get(store) ?? Promise.resolve()).then(change);
  storeTurns.set(store, turn.catch(() => {}));
  return turn;
}

/** An answer's check: why it is refused, or its value as the schema returns it (none for a tool that takes none). */
interface ValueCheck {
  error?: string;
  value?: unknown;
}

/**
 * Checks the value each approval carries against its tool's schema: a tool
 * in `approvalValues` needs a value it accepts, and a tool left out takes
 * none. Returns one check per answer, by tool call id.
 */
async function checkApprovalValues(
  answers: ReadonlyMap<string, ApprovalAnswer>,
  schemas: ReadonlyMap<string, Schema<unknown>>,
): Promise<Map<string, ValueCheck>> {
  const checked = new Map<string, ValueCheck>();
  for (const [toolCallId, answer] of answers) {
    const schema = schemas.get(answer.toolName);
    if (!schema) {
      checked.set(
        toolCallId,
        "value" in answer
          ? { error: `Resume for interrupt "${toolCallId}" carries a value, and "${answer.toolName}" takes no value.` }
          : {},
      );
      continue;
    }
    if (!("value" in answer)) {
      checked.set(toolCallId, {
        error: `Resume for interrupt "${toolCallId}" approves "${answer.toolName}", which needs a value: { approved: true, value }.`,
      });
      continue;
    }
    // runAGUI refuses a schema without `validate`.
    const result = await schema.validate!(answer.value);
    checked.set(
      toolCallId,
      result.success
        ? { value: result.value }
        : {
            error: `Resume for interrupt "${toolCallId}" has a value "${answer.toolName}" does not accept: ${result.error.message}`,
          },
    );
  }
  return checked;
}

/**
 * Streams the translated events. Returns the terminal event (not yet sent)
 * and the approvals to record; after an error, the tool calls that returned
 * instead, unless the translation itself broke and nobody can tell.
 */
async function* translate(
  input: RunAgentInput,
  result: StreamTextLike,
  options: Omit<TranslateOptions, "inputMessages">,
): AsyncGenerator<BaseEvent, { terminal: BaseEvent; approvals?: PendingApproval[]; returned?: string[] }> {
  let translation;
  try {
    translation = yield* translateStream(result.fullStream, { ...options, inputMessages: input.messages });
  } catch (error) {
    return { terminal: runError(error, "STREAM_ERROR") };
  }

  const { outcome, usage, approvals, answeredToolCallIds } = translation;
  if (outcome.type === "error") {
    return { terminal: runError(outcome.message, outcome.code, usage), returned: answeredToolCallIds };
  }
  return { terminal: runFinished(input, outcome, usage), approvals };
}

function toolCallResult(toolCallId: string, content: string): BaseEvent {
  return {
    type: EventType.TOOL_CALL_RESULT,
    messageId: randomUUID(),
    toolCallId,
    content,
    role: "tool",
    timestamp: Date.now(),
  } as BaseEvent;
}

function runStarted(input: RunAgentInput): RunStartedEvent {
  return {
    type: EventType.RUN_STARTED,
    threadId: input.threadId,
    runId: input.runId,
    protocolVersion: PROTOCOL_VERSION,
    timestamp: Date.now(),
    ...(input.parentRunId && { parentRunId: input.parentRunId }),
    input: {
      ...input,
      messages: input.messages ?? [],
      tools: input.tools ?? [],
      context: input.context ?? [],
      state: input.state ?? {},
      forwardedProps: input.forwardedProps ?? {},
    },
  };
}

function runFinished(
  input: RunAgentInput,
  outcome: NonNullable<RunFinishedEvent["outcome"]>,
  usage?: RunFinishedEvent["usage"],
): RunFinishedEvent {
  return {
    type: EventType.RUN_FINISHED,
    threadId: input.threadId,
    runId: input.runId,
    timestamp: Date.now(),
    outcome: downgradeOutcome(input, outcome),
    ...(usage && usage.length > 0 && { usage }),
  };
}

/**
 * A client that declares no protocol version predates AG-UI 1.0, and the
 * 0.0.x clients reject outcome fields they do not know. AG-UI lets a producer
 * that knows its peer is older leave such additions out, so
 * `pendingToolCallIds` (a 1.0 addition) goes only to 1.0 clients.
 */
function downgradeOutcome(
  input: RunAgentInput,
  outcome: NonNullable<RunFinishedEvent["outcome"]>,
): NonNullable<RunFinishedEvent["outcome"]> {
  if (input.protocolVersion || outcome.type !== "success" || !("pendingToolCallIds" in outcome)) return outcome;
  const { pendingToolCallIds: _pending, ...older } = outcome;
  return older;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function runError(error: unknown, code: string, usage?: RunErrorEvent["usage"]): RunErrorEvent {
  return {
    type: EventType.RUN_ERROR,
    message: errorText(error),
    code,
    timestamp: Date.now(),
    ...(usage && usage.length > 0 && { usage }),
  };
}

function stateSnapshot(snapshot: unknown): BaseEvent {
  return { type: EventType.STATE_SNAPSHOT, snapshot, timestamp: Date.now() } as BaseEvent;
}

/** The parts of a run the handler read. */
interface Usage {
  clientTools: boolean;
  context: boolean;
  state: boolean;
  instructions: boolean;
  abortSignal: boolean;
}

/**
 * Warns about what the client sent that never reached the model: a handler
 * that passes only `run.messages` to `streamText` runs without errors, but
 * the model cannot call the page's tools, never sees the context, and keeps
 * generating after a stop.
 */
function warnAboutUnusedInput(
  used: Usage,
  sent: { clientToolNames: string[]; systemMessages: boolean; context: boolean; state: boolean; stoppable: boolean },
): void {
  const fix = "Spread run.streamTextOptions() into streamText's options";
  if (sent.clientToolNames.length > 0 && !used.clientTools) {
    warn(
      `The client offered tools (${sent.clientToolNames.join(", ")}), but the run handler never read ` +
        `run.clientTools, so the model cannot call them. ${fix}, or add run.clientTools to its tools.`,
    );
  }
  if (!used.instructions) {
    const missed = [
      sent.systemMessages && "the conversation's system messages",
      sent.context && !used.context && "the application's context",
      sent.state && !used.state && "the shared state",
    ].filter((part): part is string => !!part);
    if (missed.length > 0) {
      warn(
        `The run handler never called run.instructions(), so the model does not see ${listOf(missed)}. ` +
          `${fix}, or pass run.instructions() as its instructions (system in AI SDK 6).`,
      );
    }
  }
  if (sent.stoppable && !used.abortSignal) {
    warn(
      `The run handler never read run.abortSignal, so stopping the run does not stop the model call. ` +
        `${fix}, or pass run.abortSignal as its abortSignal.`,
    );
  }
}

function listOf(parts: string[]): string {
  return parts.length === 1 ? parts[0]! : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

function hasState(state: unknown): boolean {
  if (state === undefined || state === null) return false;
  if (typeof state === "object" && !Array.isArray(state)) return Object.keys(state).length > 0;
  return true;
}
