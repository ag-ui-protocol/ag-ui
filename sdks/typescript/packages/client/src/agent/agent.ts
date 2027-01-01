import {
  type ApplyEventsOptions,
  defaultApplyEvents,
  keepToolResultsWithCalls,
} from "@/apply/default";
import {
  Message,
  State,
  RunAgentInput,
  BaseEvent,
  AgentCapabilities,
  Interrupt,
  // The version this client declares and judges a producer's declaration
  // against, generated from the schema's $id rather than written beside it.
  PROTOCOL_VERSION,
} from "@ag-ui/core";

import {
  AgentConfig,
  AgentDebugConfig,
  RunAgentParameters,
  ResolvedAgentDebugConfig,
  resolveAgentDebugConfig,
} from "./types";
import { abortControllerOf } from "./abort-controller";
import { DebugLogger, createDebugLogger } from "@/debug-logger";
import { v4 as uuidv4 } from "uuid";
import { structuredClone_ } from "@/utils";
import { compareVersions, validate as validateVersion } from "compare-versions";
import { catchError, map, tap } from "rxjs/operators";
import { finalize } from "rxjs/operators";
import { takeUntil } from "rxjs/operators";
import { pipe, Observable, from, of, EMPTY, Subject, defer, concatWith, throwError } from "rxjs";
import { verifyEvents } from "@/verify";
import { convertToLegacyEvents } from "@/legacy/convert";
import { LegacyRuntimeProtocolEvent } from "@/legacy/types";
import { lastValueFrom } from "rxjs";
import { transformChunks } from "@/chunks";
import { enforceEvents } from "@/enforce";
import { resolveMaxEntries } from "@/enforce/limits";
import {
  CompatibilityBoundary,
  compatibilityBoundaryOperator,
} from "@/middleware/compatibility-boundary";
import { AgentStateMutation, AgentSubscriber, runSubscribersWithMutation } from "./subscriber";
import { AGUIConnectNotImplementedError, AGUIError } from "@ag-ui/core";
import { isInterruptExpired } from "@/interrupts";
import {
  Middleware,
  MiddlewareFunction,
  FunctionMiddleware,
  BackwardCompatibility_0_0_39,
  BackwardCompatibility_0_0_45,
  BackwardCompatibility_0_0_57,
} from "@/middleware";
import packageJson from "../../package.json";

/** The maxVersion deprecation warns once per process, not once per call. */
let warnedDeprecatedMaxVersion = false;

/**
 * Inputs that runAgent() is starting. onInitialize() checks resume answers
 * against pending interrupts only for these. Every other caller, such as
 * connectAgent(), only reads the thread's history and answers nothing, so an
 * interrupted thread must still connect. The check stays inside onInitialize()
 * because subclasses reconcile pending interrupts there before calling super.
 * A module WeakSet, not a field, because clone() skips field initializers.
 */
const runInputs = new WeakSet<RunAgentInput>();

/**
 * The producer's RUN_STARTED declaration, judged against what this client
 * speaks. Older or absent is the downgrade signal the versioning rules expect
 * a consumer to notice quietly; NEWER means material this client may be
 * stripping, and that deserves a voice.
 *
 * The grammar is exactly the published one — two numeric components — checked
 * BEFORE any comparison: compareVersions would happily read "1", "1.0.0" or
 * "1.x" as equal to "1.0", and the spec says a value outside the grammar is
 * handled like a newer one, not silently accepted.
 */
export const compareDeclaredProtocol = (
  declared: string,
  spoken: string,
): "newer" | "not-newer" | "uninterpretable" => {
  if (!/^\d+\.\d+$/.test(declared)) return "uninterpretable";
  return compareVersions(declared, spoken) > 0 ? "newer" : "not-newer";
};

const warnOnProducerDeclaration = (event: unknown): void => {
  const declared = (event as { protocolVersion?: string }).protocolVersion;
  if (declared === undefined || declared === PROTOCOL_VERSION) return;
  switch (compareDeclaredProtocol(declared, PROTOCOL_VERSION)) {
    case "uninterpretable":
      console.warn(
        `[ag-ui] The producer declared protocol version '${declared}', which this client cannot interpret.`,
      );
      return;
    case "newer":
      console.warn(
        `[ag-ui] The producer speaks protocol ${declared}; this client speaks ${PROTOCOL_VERSION}. Unrecognised material will be stripped with warnings.`,
      );
      return;
    case "not-newer":
      return;
  }
};

export interface RunAgentResult {
  // DEFERRED (PNI-272): tightening this to `unknown` is a breaking change for
  // consumers of a published package, not a lint repair. Left for a deliberate
  // API decision.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  result: any;
  /**
   * Messages added to the agent since this run began, read once its async
   * `onRunFinalized` mutation has been applied. Runs of one agent share
   * `messages`, so a run that overlaps another (started while this run's
   * finalizer was still pending) can also see that run's messages here;
   * per-run attribution is not provided.
   */
  newMessages: Message[];
}

export abstract class AbstractAgent {
  public agentId?: string;
  public description: string;
  private _threadId: string | undefined;
  public messages: Message[];
  public state: State;
  private _debug: ResolvedAgentDebugConfig;
  private _debugLogger: DebugLogger | undefined;
  private _maxEnforcedEntries: number;
  public subscribers: AgentSubscriber[] = [];
  public isRunning: boolean = false;
  /** Interrupts emitted by the most recent run that have not yet been resolved.
   *  Populated when RUN_FINISHED arrives with outcome.type === "interrupt".
   *  Cleared when a subsequent run completes successfully. */
  public pendingInterrupts: Interrupt[] = [];
  /**
   * Registered with use(). Protected so a subclass whose clone() builds a fresh
   * instance instead of copying through super.clone() can carry them over;
   * otherwise they run on the original and never on its clones.
   * See MastraAgent.clone().
   */
  protected middlewares: Middleware[] = [];
  // Emits to immediately detach from the active run (stop processing its stream)
  private activeRunDetach$?: Subject<void>;
  private activeRunCompletionPromise?: Promise<void>;
  // Finalizers (onRunFinalized + its mutation) still in flight. Tracked apart
  // from the active-stream handles, which are released as soon as the stream
  // ends, so detachActiveRun() can still wait for a finalizer that outlives it.
  private pendingFinalizations = new Set<Promise<void>>();
  // Depth of onRunFinalized callbacks currently executing synchronously. A
  // detachActiveRun() issued from inside one must not wait on its own finalizer.
  private finalizerCallbackDepth = 0;
  // Identifies the run that currently owns `isRunning`; a finishing run only
  // clears the flag while it is still the owner.
  private runOwner?: object;

  /** Stops a legacy override that forwards to this.maxProtocolVersion. */
  private resolvingPeerCeiling = false;

  private resolvePeerCeiling(name: "maxVersion" | "maxProtocolVersion"): string {
    if (this.resolvingPeerCeiling) {
      return packageJson.version;
    }

    // Inspect descriptors without executing either public getter.
    let legacyOverride = Object.getOwnPropertyDescriptor(this, "maxVersion");
    let modernOverride = Object.getOwnPropertyDescriptor(this, "maxProtocolVersion");
    let proto = Object.getPrototypeOf(this);
    while (proto && proto !== AbstractAgent.prototype) {
      legacyOverride ??= Object.getOwnPropertyDescriptor(proto, "maxVersion");
      modernOverride ??= Object.getOwnPropertyDescriptor(proto, "maxProtocolVersion");
      proto = Object.getPrototypeOf(proto);
    }

    // With a legacy override, this base getter is reached via super.maxVersion.
    // Return the base ceiling instead of entering that override a second time.
    if (name === "maxVersion" && legacyOverride) {
      return packageJson.version;
    }
    const override = name === "maxProtocolVersion" ? legacyOverride : modernOverride;
    if (!override) {
      return packageJson.version;
    }

    this.resolvingPeerCeiling = true;
    try {
      return override.get ? override.get.call(this) : override.value;
    } finally {
      this.resolvingPeerCeiling = false;
    }
  }

  get maxProtocolVersion(): string {
    return this.resolvePeerCeiling("maxProtocolVersion");
  }

  /**
   * @deprecated Use {@link maxProtocolVersion}. Same value, honest name: this
   * is the ceiling the PEER speaks, not which protocol this SDK implements —
   * that is the generated PROTOCOL_VERSION constant. Registered in the client
   * package's DEPRECATIONS.md; removal no earlier than 2.0.
   */
  get maxVersion(): string {
    if (!this.resolvingPeerCeiling && !warnedDeprecatedMaxVersion) {
      warnedDeprecatedMaxVersion = true;
      console.warn(
        "[ag-ui] AbstractAgent.maxVersion is deprecated — use maxProtocolVersion. Same value; the new name says whose version it is and that it is a ceiling.",
      );
    }
    return this.resolvePeerCeiling("maxVersion");
  }

  get debug(): ResolvedAgentDebugConfig {
    return this._debug;
  }

  set debug(value: AgentDebugConfig | ResolvedAgentDebugConfig) {
    this._debug = resolveAgentDebugConfig(value as AgentDebugConfig);
    this._debugLogger = createDebugLogger(this._debug);
  }

  /**
   * Generated on first read rather than in the constructor: Cloudflare workerd
   * forbids crypto randomness during global-scope evaluation, so an eager UUID
   * crashed any Worker that constructed an agent at module top level (#3197).
   */
  get threadId(): string {
    return (this._threadId ??= uuidv4());
  }

  set threadId(value: string) {
    this._threadId = value;
  }

  /** See AgentConfig.maxEnforcedEntries. */
  get maxEnforcedEntries(): number {
    return this._maxEnforcedEntries;
  }

  set maxEnforcedEntries(value: number) {
    this._maxEnforcedEntries = resolveMaxEntries(value);
  }

  get debugLogger(): DebugLogger | undefined {
    return this._debugLogger;
  }

  set debugLogger(value: DebugLogger | boolean | undefined) {
    if (typeof value === "boolean") {
      this._debugLogger = value ? createDebugLogger(resolveAgentDebugConfig(true)) : undefined;
    } else {
      this._debugLogger = value;
    }
  }

  /**
   * The peer ceiling as the constructor's version gates need it: a string
   * compareVersions can actually read. A subclass getter is the only writer,
   * and it can answer with something unusable — most often `undefined`,
   * because class fields initialise after `super()` returns — so the value is
   * judged here rather than deep inside the comparison.
   */
  private resolvedCeilingDuringConstruction(): string {
    const ceiling: unknown = this.maxProtocolVersion;
    if (typeof ceiling !== "string" || !validateVersion(ceiling)) {
      throw new AGUIError(
        `maxProtocolVersion resolved to ${JSON.stringify(ceiling)} during construction, which is not a version this client can compare. A ceiling read from an instance field is not available yet — return a literal from the getter.`,
      );
    }
    return ceiling;
  }

  constructor({
    agentId,
    description,
    threadId,
    initialMessages,
    initialState,
    debug,
    maxEnforcedEntries,
  }: AgentConfig = {}) {
    this.agentId = agentId;
    this.description = description ?? "";
    this._threadId = threadId;
    this.messages = structuredClone_(initialMessages ?? []);
    this.state = structuredClone_(initialState ?? {});
    this._debug = resolveAgentDebugConfig(debug);
    this._debugLogger = createDebugLogger(this._debug);
    this._maxEnforcedEntries = resolveMaxEntries(maxEnforcedEntries);

    // Resolved ONCE, and checked before it is compared. A subclass ceiling is
    // read through a getter, and this constructor runs before the subclass's
    // instance fields exist — so `get maxProtocolVersion() { return this.pin }`
    // hands back `undefined` here and compareVersions threw "Invalid argument
    // expected string", which named neither the getter nor the field.
    const peerCeiling = this.resolvedCeilingDuringConstruction();

    if (compareVersions(peerCeiling, "0.0.39") <= 0) {
      this.middlewares.unshift(new BackwardCompatibility_0_0_39());
    }

    // Auto-insert BackwardCompatibility_0_0_45 for backward compatibility with
    // the retired THINKING_* events. Registered in the repo-root
    // DEPRECATIONS.md (not this package's own, which tracks a different set
    // under a different schema) with an expiry of 2027-09-17, not removed in
    // 1.0 — see also the note on
    // CompatibilityBoundary, which translates the same shapes innermost and so
    // usually gets to them first.
    if (compareVersions(peerCeiling, "0.0.45") <= 0) {
      this.middlewares.unshift(new BackwardCompatibility_0_0_45());
    }

    // Auto-insert BackwardCompatibility_0_0_57 for backward compatibility with
    // pre-subagent agents: strips subagentRunId and drops SUBAGENT_* lifecycle events.
    if (compareVersions(peerCeiling, "0.0.57") <= 0) {
      this.middlewares.unshift(new BackwardCompatibility_0_0_57());
    }
  }

  public subscribe(subscriber: AgentSubscriber) {
    this.subscribers.push(subscriber);
    return {
      unsubscribe: () => {
        this.subscribers = this.subscribers.filter((s) => s !== subscriber);
      },
    };
  }

  abstract run(input: RunAgentInput): Observable<BaseEvent>;

  /**
   * Returns the agent's current capabilities.
   * Optional — subclasses implement this to advertise what they support.
   */
  getCapabilities?(): Promise<AgentCapabilities>;

  public use(...middlewares: (Middleware | MiddlewareFunction)[]): this {
    const normalizedMiddlewares = middlewares.map((middleware) =>
      typeof middleware === "function" ? new FunctionMiddleware(middleware) : middleware,
    );
    this.middlewares.push(...normalizedMiddlewares);
    return this;
  }

  /**
   * Settles once the run has finished and its `onRunFinalized` finalizer has been applied.
   *
   * An `onRunFinalized` subscriber must not `await detachActiveRun()` after an
   * async boundary: the run waits for the finalizer, which would be waiting on
   * the run, so this method never settles. See {@link detachActiveRun}.
   */
  public async runAgent(
    parameters?: RunAgentParameters,
    subscriber?: AgentSubscriber,
  ): Promise<RunAgentResult> {
    const owner = this.claimRun();
    try {
      this.agentId = this.agentId ?? uuidv4();
      const input = this.prepareRunAgentInput(parameters);

      this.debugLogger?.lifecycle("LIFECYCLE", "Run started:", {
        agentId: this.agentId,
        threadId: this.threadId,
      });

      let result: unknown = undefined;
      const currentMessageIds = new Set(this.messages.map((message) => message.id));

      const subscribers: AgentSubscriber[] = [
        {
          onRunStartedEvent: ({ event }) => warnOnProducerDeclaration(event),
          onRunFinishedEvent: (params) => {
            if (params.outcome === "success") {
              result = params.result;
            }
          },
        },
        ...this.subscribers,
        subscriber ?? {},
      ];

      runInputs.add(input);
      await this.onInitialize(input, subscribers);

      // Per-run detachment signal + completion promise
      this.activeRunDetach$ = new Subject<void>();
      let resolveActiveRunCompletion: (() => void) | undefined;
      this.activeRunCompletionPromise = new Promise<void>((resolve) => {
        resolveActiveRunCompletion = resolve;
      });

      let finalization: Promise<void> | undefined;

      const pipeline = pipe(
        () => {
          // Build middleware chain using reduceRight so middlewares can intercept runs.
          // The always-on inbound compatibility boundary runs innermost —
          // closest to the wire — so every other middleware and the
          // enforcement stage see 1.0-shaped events. Appended per run and
          // never stored, so it is installed exactly once regardless of
          // use() or clone().
          const chainedAgent = [...this.middlewares, new CompatibilityBoundary()].reduceRight(
            (nextAgent: AbstractAgent, middleware) =>
              ({
                run: (i: RunAgentInput) => middleware.run(i, nextAgent),
                get messages() {
                  return nextAgent.messages;
                },
                get state() {
                  return nextAgent.state;
                },
                // Forward HttpAgent.abortController so RetryMiddleware can bind
                // backoff cancellation to the originating run's abort signal.
                get abortController() {
                  return abortControllerOf(nextAgent);
                },
              }) as AbstractAgent & { abortController?: AbortController },
            this, // Original agent is the final 'next'
          );

          return chainedAgent.run(input);
        },
        // Enforcement BEFORE expansion: a chunk is an event of its own, so it
        // is validated as one like any other, and expansion then only ever
        // reshapes values already known good. Expanding first handed this stage
        // repaired input — a malformed role arrived as "assistant" — so the
        // same defect was fatal when a producer sent it plainly and invisible
        // when it sent it as a chunk. Verification stays after expansion,
        // because what it checks (messages opening and closing, pairing) only
        // exists once the chunk has become a start and a content event.
        enforceEvents(this.debugLogger, { maxEntries: this.maxEnforcedEntries }),
        transformChunks(this.debugLogger),
        verifyEvents(this.debugLogger),
        // Stop processing immediately when this run is detached
        (source$) => source$.pipe(takeUntil(this.activeRunDetach$!)),
        (source$) => this.applyBeforeSourceError(input, source$, subscribers),
        catchError((error) => {
          this.debugLogger?.lifecycle("LIFECYCLE", "Run errored:", {
            agentId: this.agentId,
            error: error instanceof Error ? error.message : String(error),
          });
          this.releaseRun(owner);
          return this.onError(input, error, subscribers);
        }),
        finalize(() => {
          this.debugLogger?.lifecycle("LIFECYCLE", "Run finished:", {
            agentId: this.agentId,
            threadId: this.threadId,
          });
          this.releaseRun(owner);
          // rxjs `finalize` cannot await, so the finalizer's promise is kept:
          // the run (and a pending detachActiveRun) settles only after every
          // onRunFinalized subscriber has returned and its mutation is applied.
          // The handles are released before the subclass hook runs: an
          // onFinalize override may call detachActiveRun() synchronously and
          // must not find (and wait on) this run's own completion promise.
          // The local resolver stays intact for callers already detaching.
          this.activeRunCompletionPromise = undefined;
          this.activeRunDetach$ = undefined;
          finalization = this.trackFinalization(input, subscribers);
          const settleCompletion = resolveActiveRunCompletion;
          resolveActiveRunCompletion = undefined;
          void finalization.then(settleCompletion, settleCompletion);
        }),
      );

      try {
        await lastValueFrom(pipeline(of(null)));
      } catch (error) {
        // The run's own failure wins; a finalizer failure must not mask it.
        await finalization?.catch(() => undefined);
        throw error;
      }
      await finalization;
      const newMessages = structuredClone_(this.messages).filter(
        (message: Message) => !currentMessageIds.has(message.id),
      );
      return { result, newMessages };
    } finally {
      this.releaseRun(owner);
    }
  }

  // `input` is part of the published signature: renaming it to `_input` changes
  // the emitted .d.ts that consumers see, so the directive goes here instead.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  protected connect(input: RunAgentInput): Observable<BaseEvent> {
    throw new AGUIConnectNotImplementedError();
  }
  /**
   * Settles once the run has finished and its `onRunFinalized` finalizer has been applied.
   *
   * An `onRunFinalized` subscriber must not `await detachActiveRun()` after an
   * async boundary: the run waits for the finalizer, which would be waiting on
   * the run, so this method never settles. See {@link detachActiveRun}.
   */
  public async connectAgent(
    parameters?: RunAgentParameters,
    subscriber?: AgentSubscriber,
  ): Promise<RunAgentResult> {
    const owner = this.claimRun();
    try {
      this.agentId = this.agentId ?? uuidv4();
      const input = this.prepareRunAgentInput(parameters);
      let result: unknown = undefined;
      const currentMessageIds = new Set(this.messages.map((message) => message.id));

      const subscribers: AgentSubscriber[] = [
        {
          onRunStartedEvent: ({ event }) => warnOnProducerDeclaration(event),
          onRunFinishedEvent: (params) => {
            if (params.outcome === "success") {
              result = params.result;
            }
          },
        },
        ...this.subscribers,
        subscriber ?? {},
      ];

      await this.onInitialize(input, subscribers);

      // Per-run detachment signal + completion promise
      this.activeRunDetach$ = new Subject<void>();
      let resolveActiveRunCompletion: (() => void) | undefined;
      this.activeRunCompletionPromise = new Promise<void>((resolve) => {
        resolveActiveRunCompletion = resolve;
      });

      let finalization: Promise<void> | undefined;

      const pipeline = pipe(
        () => defer(() => this.connect(input)),
        // The connect flow has no middleware chain, so the always-on inbound
        // boundary applies as a plain operator here (composed with enforcement:
        // rxjs pipe() runs out of typed arities beyond nine stages).
        (source$: Observable<BaseEvent>) =>
          enforceEvents(this.debugLogger, { maxEntries: this.maxEnforcedEntries })(
            compatibilityBoundaryOperator()(source$),
          ),
        transformChunks(this.debugLogger),
        verifyEvents(this.debugLogger),
        // Stop processing immediately when this run is detached
        (source$) => source$.pipe(takeUntil(this.activeRunDetach$!)),
        (source$) => this.applyBeforeSourceError(input, source$, subscribers),
        catchError((error) => {
          this.releaseRun(owner);
          if (!(error instanceof AGUIConnectNotImplementedError)) {
            return this.onError(input, error, subscribers);
          }
          return EMPTY;
        }),
        finalize(() => {
          this.releaseRun(owner);
          // rxjs `finalize` cannot await, so the finalizer's promise is kept:
          // the run (and a pending detachActiveRun) settles only after every
          // onRunFinalized subscriber has returned and its mutation is applied.
          // The handles are released before the subclass hook runs: an
          // onFinalize override may call detachActiveRun() synchronously and
          // must not find (and wait on) this run's own completion promise.
          // The local resolver stays intact for callers already detaching.
          this.activeRunCompletionPromise = undefined;
          this.activeRunDetach$ = undefined;
          finalization = this.trackFinalization(input, subscribers);
          const settleCompletion = resolveActiveRunCompletion;
          resolveActiveRunCompletion = undefined;
          void finalization.then(settleCompletion, settleCompletion);
        }),
      );

      // defaultValue prevents EmptyError when catchError returns EMPTY
      // (e.g. ConnectNotImplementedError path)
      try {
        await lastValueFrom(pipeline(of(null)), { defaultValue: undefined });
      } catch (error) {
        await finalization?.catch(() => undefined);
        throw error;
      }
      await finalization;
      const newMessages = structuredClone_(this.messages).filter(
        (message: Message) => !currentMessageIds.has(message.id),
      );
      return { result, newMessages };
    } finally {
      this.releaseRun(owner);
    }
  }

  public abortRun() {}

  /**
   * Detaches from the active run and resolves once its finalizer
   * (`onRunFinalized` and the mutation it returned) has been applied. It also
   * waits for a finalizer still pending after the stream has already ended.
   *
   * Contract: an `onRunFinalized` subscriber must not `await detachActiveRun()`
   * — the finalizer would be waiting on itself. A call made synchronously from
   * inside the callback is detected and returns without waiting; awaiting it
   * after an async boundary inside the callback deadlocks and is unsupported.
   */
  public async detachActiveRun(): Promise<void> {
    // finalizerCallbackDepth is read before the first await: afterwards the
    // callback frame is gone and it no longer says whether this call re-entered one.
    // Snapshot the finalizers pending *now*, before signalling the active run:
    // a run started after this request can have a finalizer that awaits this
    // very promise, so waiting on the live set would be a cycle. The active
    // run's own completion already covers its finalizer.
    const pending = this.finalizerCallbackDepth > 0 ? [] : [...this.pendingFinalizations];
    const detach$ = this.activeRunDetach$;
    if (detach$) {
      const completion = this.activeRunCompletionPromise ?? Promise.resolve();
      detach$.next();
      detach$.complete();
      await completion;
    }
    // A finalizer of an earlier run can outlive the stream that is being detached.
    if (pending.length > 0) {
      await Promise.all(pending);
    }
  }

  /**
   * Runs apply and processApplyEvents so that every event received before the
   * source errors is fully applied first. The error is held back as a
   * completion, then rethrown unchanged once both stages have drained.
   */
  private applyBeforeSourceError(
    input: RunAgentInput,
    source$: Observable<BaseEvent>,
    subscribers: AgentSubscriber[],
  ): Observable<AgentStateMutation> {
    return defer(() => {
      let sourceError: { error: unknown } | undefined;
      const events$ = source$.pipe(
        catchError((error: unknown) => {
          sourceError = { error };
          return EMPTY;
        }),
      );
      const applied$ = this.processApplyEvents(
        input,
        this.apply(input, events$, subscribers),
        subscribers,
      );
      return applied$.pipe(
        concatWith(
          defer(() => {
            const pending = sourceError;
            return pending ? throwError(() => pending.error) : EMPTY;
          }),
        ),
      );
    });
  }

  /**
   * Applies events to this agent's messages and state. `options` is passed to
   * {@link defaultApplyEvents}; `coalesce` merges the updates of events that
   * arrive together, such as a replayed thread history.
   */
  protected apply(
    input: RunAgentInput,
    events$: Observable<BaseEvent>,
    subscribers: AgentSubscriber[],
    options?: ApplyEventsOptions,
  ): Observable<AgentStateMutation> {
    return defaultApplyEvents(input, events$, this, subscribers, this.debugLogger, options);
  }

  protected processApplyEvents(
    input: RunAgentInput,
    events$: Observable<AgentStateMutation>,
    subscribers: AgentSubscriber[],
  ): Observable<AgentStateMutation> {
    return events$.pipe(
      tap((event) => {
        if (event.messages) {
          this.messages = event.messages;
          subscribers.forEach((subscriber) => {
            subscriber.onMessagesChanged?.({
              messages: this.messages,
              state: this.state,
              agent: this,
              input,
            });
          });
        }
        // `!== undefined`, not truthiness: State is any JSON value, so a
        // snapshot of `null`, `0`, `""` or `false` is a replacement like any
        // other. The mutation channel only carries `state` when a stage
        // actually set it, so presence is the signal — a truthiness check
        // silently discarded every falsy replacement.
        if (event.state !== undefined) {
          this.state = event.state;
          subscribers.forEach((subscriber) => {
            subscriber.onStateChanged?.({
              state: this.state,
              messages: this.messages,
              agent: this,
              input,
            });
          });
        }
      }),
    );
  }

  protected prepareRunAgentInput(parameters?: RunAgentParameters): RunAgentInput {
    const clonedMessages = structuredClone_(this.messages) as Message[];
    // Egress chokepoint for the no-null rule on attribution (PNI-199 alignment):
    // the verifier and reducer keep event-derived state clean, but messages also
    // enter through the constructor's initialMessages and subscriber mutations,
    // neither of which is schema-checked. A null tag must never be serialized
    // onto the wire — the schemas forbid it, so a receiving agent would reject
    // the whole run. Absent is the only spelling.
    for (const message of clonedMessages) {
      if ((message as { subagentRunId?: string | null }).subagentRunId === null) {
        delete (message as { subagentRunId?: string | null }).subagentRunId;
      }
    }
    // The stored history can hold a tool result away from its call: a thread
    // stored before the MESSAGES_SNAPSHOT merge kept them together, or one
    // seeded through initialMessages. Providers reject that order, so the
    // input copy is re-paired; the agent keeps what it holds.
    const messagesWithoutActivity = keepToolResultsWithCalls(
      clonedMessages.filter((message) => message.role !== "activity"),
    );

    return {
      threadId: this.threadId,
      runId: parameters?.runId || uuidv4(),
      // Declared only when the peer's ceiling is not pinned below this
      // client: a downgraded peer predates the field, and an unknown input
      // member is exactly what a strict old parser could reject.
      ...(compareVersions(this.maxProtocolVersion, packageJson.version) >= 0 && {
        protocolVersion: PROTOCOL_VERSION,
      }),
      tools: structuredClone_(parameters?.tools ?? []),
      context: structuredClone_(parameters?.context ?? []),
      forwardedProps: structuredClone_(parameters?.forwardedProps ?? {}),
      state: structuredClone_(this.state),
      messages: messagesWithoutActivity,
      ...(parameters?.resume !== undefined ? { resume: structuredClone_(parameters.resume) } : {}),
    };
  }

  protected async onInitialize(input: RunAgentInput, subscribers: AgentSubscriber[]) {
    if (runInputs.has(input) && this.pendingInterrupts.length > 0) {
      const resumeIds = new Set((input.resume ?? []).map((r) => r.interruptId));
      const uncovered = this.pendingInterrupts.map((i) => i.id).filter((id) => !resumeIds.has(id));
      if (uncovered.length > 0) {
        throw new AGUIError(
          `Thread has ${uncovered.length} pending interrupt(s) not addressed by resume: ${uncovered.join(", ")}`,
        );
      }
      for (const i of this.pendingInterrupts) {
        if (!isInterruptExpired(i)) continue;
        // Expiry forecloses ANSWERING, not resolving the thread: a cancelled
        // entry is the conforming way past an interrupt nobody answered in
        // time. Throwing on mere presence — which this once did — made an
        // expired interrupt block its thread forever, since coverage is
        // mandatory and no entry could ever satisfy this check.
        const entry = (input.resume ?? []).find((r) => r.interruptId === i.id);
        if (entry?.status !== "cancelled") {
          throw new AGUIError(
            `Interrupt ${i.id} expired at ${i.expiresAt} and can no longer be answered. Cancel it to continue the thread.`,
          );
        }
      }
    }

    const onRunInitializedMutation = await runSubscribersWithMutation(
      subscribers,
      this.messages,
      this.state,
      (subscriber, messages, state) =>
        subscriber.onRunInitialized?.({ messages, state, agent: this, input }),
    );
    if (
      onRunInitializedMutation.messages !== undefined ||
      onRunInitializedMutation.state !== undefined
    ) {
      if (onRunInitializedMutation.messages) {
        this.messages = onRunInitializedMutation.messages;
        // This assignment lands AFTER prepareRunAgentInput sanitized the input,
        // so the no-null rule must be re-applied here — a subscriber mutation is
        // the one writer that can still put a null tag on the wire.
        for (const message of onRunInitializedMutation.messages) {
          if ((message as { subagentRunId?: string | null }).subagentRunId === null) {
            delete (message as { subagentRunId?: string | null }).subagentRunId;
          }
        }
        // The activity filter from prepareRunAgentInput has to be re-applied
        // for the same reason the null-tag sanitisation above does: this
        // assignment lands AFTER that filter ran, and a subscriber replacing
        // the message list is the one writer that can still put an activity
        // message — the consumer's own display state, which no producer owns —
        // onto the wire. The AGENT keeps it; only the input copy is filtered.
        // Tool results are re-paired with their calls for the same reason.
        input.messages = keepToolResultsWithCalls(
          onRunInitializedMutation.messages.filter((message) => message.role !== "activity"),
        );
        subscribers.forEach((subscriber) => {
          subscriber.onMessagesChanged?.({
            messages: this.messages,
            state: this.state,
            agent: this,
            input,
          });
        });
      }
      // `!== undefined`, as in apply(): a subscriber may legitimately set a
      // falsy state, and the mutation only carries the key when it did.
      if (onRunInitializedMutation.state !== undefined) {
        this.state = onRunInitializedMutation.state;
        input.state = onRunInitializedMutation.state;
        subscribers.forEach((subscriber) => {
          subscriber.onStateChanged?.({
            state: this.state,
            messages: this.messages,
            agent: this,
            input,
          });
        });
      }
    }
  }

  protected onError(input: RunAgentInput, error: Error, subscribers: AgentSubscriber[]) {
    return from(
      runSubscribersWithMutation(
        subscribers,
        this.messages,
        this.state,
        (subscriber, messages, state) =>
          subscriber.onRunFailed?.({ error, messages, state, agent: this, input }),
      ),
    ).pipe(
      map((onRunFailedMutation) => {
        const mutation = onRunFailedMutation as AgentStateMutation;
        if (mutation.messages !== undefined || mutation.state !== undefined) {
          if (mutation.messages !== undefined) {
            this.messages = mutation.messages;
            subscribers.forEach((subscriber) => {
              subscriber.onMessagesChanged?.({
                messages: this.messages,
                state: this.state,
                agent: this,
                input,
              });
            });
          }
          if (mutation.state !== undefined) {
            this.state = mutation.state;
            subscribers.forEach((subscriber) => {
              subscriber.onStateChanged?.({
                state: this.state,
                messages: this.messages,
                agent: this,
                input,
              });
            });
          }
        }

        if (mutation.stopPropagation !== true) {
          // Silently ignore abort errors (e.g. from navigation during active requests).
          // AbortController.abort(reason) can produce:
          //   - A DOMException with name "AbortError"
          //   - The reason value itself as a plain string (e.g. "component unmounted")
          const errStr = String(error);
          const isAbort =
            error.name === "AbortError" ||
            error.message === "Fetch is aborted" ||
            error.message === "signal is aborted without reason" ||
            error.message === "component unmounted" ||
            errStr === "component unmounted";
          if (!isAbort) {
            console.error("Agent execution failed:", error);
            throw error;
          }
        }

        // Return an empty mutation instead of null to prevent EmptyError
        return {} as AgentStateMutation;
      }),
    );
  }

  private claimRun(): object {
    const owner = {};
    this.runOwner = owner;
    this.isRunning = true;
    return owner;
  }

  private releaseRun(owner: object) {
    if (this.runOwner === owner) {
      this.runOwner = undefined;
      this.isRunning = false;
    }
  }

  // Runs the finalizer, registers it for detachActiveRun(), and contains its
  // failure: a finalizer error (e.g. a throwing onStateChanged) is reported but
  // never rejects an otherwise successful run or masks the run's own error.
  private trackFinalization(input: RunAgentInput, subscribers: AgentSubscriber[]): Promise<void> {
    // onFinalize is a documented override point returning void: normalize through
    // a promise boundary so a synchronous return or throw is handled like an async one.
    const finalization: Promise<void> = new Promise<void>((resolve) =>
      resolve(this.onFinalize(input, subscribers)),
    )
      .catch((error) => {
        console.error("Subscriber onRunFinalized finalization failed:", error);
      })
      .finally(() => {
        this.pendingFinalizations.delete(finalization);
      });
    this.pendingFinalizations.add(finalization);
    return finalization;
  }

  protected async onFinalize(input: RunAgentInput, subscribers: AgentSubscriber[]) {
    const onRunFinalizedMutation = await runSubscribersWithMutation(
      subscribers,
      this.messages,
      this.state,
      (subscriber, messages, state) => {
        this.finalizerCallbackDepth++;
        try {
          return subscriber.onRunFinalized?.({ messages, state, agent: this, input });
        } finally {
          this.finalizerCallbackDepth--;
        }
      },
    );

    if (
      onRunFinalizedMutation.messages !== undefined ||
      onRunFinalizedMutation.state !== undefined
    ) {
      // Apply the whole mutation before telling anyone: detaching callers are told
      // it has been applied, so a throwing observer must not leave messages and state
      // half-written. Each observer is isolated so the others still run.
      const messagesChanged = onRunFinalizedMutation.messages !== undefined;
      const stateChanged = onRunFinalizedMutation.state !== undefined;
      if (messagesChanged) this.messages = onRunFinalizedMutation.messages!;
      if (stateChanged) this.state = onRunFinalizedMutation.state!;
      const notify = (call: (subscriber: AgentSubscriber) => unknown) =>
        subscribers.forEach((subscriber) => {
          try {
            void Promise.resolve(call(subscriber)).catch((error) =>
              console.error("Subscriber notification after onRunFinalized failed:", error),
            );
          } catch (error) {
            console.error("Subscriber notification after onRunFinalized failed:", error);
          }
        });
      if (messagesChanged) {
        notify((subscriber) =>
          subscriber.onMessagesChanged?.({
            messages: this.messages,
            state: this.state,
            agent: this,
            input,
          }),
        );
      }
      if (stateChanged) {
        notify((subscriber) =>
          subscriber.onStateChanged?.({
            state: this.state,
            messages: this.messages,
            agent: this,
            input,
          }),
        );
      }
    }
  }

  public clone() {
    const cloned = Object.create(Object.getPrototypeOf(this));

    cloned.agentId = this.agentId;
    cloned.description = this.description;
    cloned.threadId = this.threadId;
    cloned.messages = structuredClone_(this.messages);
    cloned.state = structuredClone_(this.state);
    cloned._debug = this._debug;
    cloned._debugLogger = this._debugLogger;
    cloned._maxEnforcedEntries = this._maxEnforcedEntries;
    // Not the source's: a run in flight belongs to the source (see runOwner below),
    // and nothing on the clone could ever clear the flag.
    cloned.isRunning = false;
    cloned.subscribers = [...this.subscribers];
    cloned.middlewares = [...this.middlewares];
    cloned.pendingInterrupts = structuredClone_(this.pendingInterrupts);
    // A fresh guard, not the source's: the clone is not mid-resolution.
    cloned.resolvingPeerCeiling = false;
    // Likewise fresh: in-flight finalizers and run ownership belong to the source.
    cloned.pendingFinalizations = new Set();
    cloned.finalizerCallbackDepth = 0;
    cloned.runOwner = undefined;

    return cloned;
  }

  public addMessage(message: Message) {
    // Add message to the messages array
    this.messages.push(message);

    // Notify subscribers sequentially in the background
    (async () => {
      // Fire onNewMessage sequentially
      for (const subscriber of this.subscribers) {
        await subscriber.onNewMessage?.({
          message,
          messages: this.messages,
          state: this.state,
          agent: this,
        });
      }

      // Fire onNewToolCall if the message is from assistant and contains tool calls
      if (message.role === "assistant" && message.toolCalls) {
        for (const toolCall of message.toolCalls) {
          for (const subscriber of this.subscribers) {
            await subscriber.onNewToolCall?.({
              toolCall,
              messages: this.messages,
              state: this.state,
              agent: this,
            });
          }
        }
      }

      // Fire onMessagesChanged sequentially
      for (const subscriber of this.subscribers) {
        await subscriber.onMessagesChanged?.({
          messages: this.messages,
          state: this.state,
          agent: this,
        });
      }
    })();
  }

  public addMessages(messages: Message[]) {
    // Add all messages to the messages array
    this.messages.push(...messages);

    // Notify subscribers sequentially in the background
    (async () => {
      // Fire onNewMessage and onNewToolCall for each message sequentially
      for (const message of messages) {
        // Fire onNewMessage sequentially
        for (const subscriber of this.subscribers) {
          await subscriber.onNewMessage?.({
            message,
            messages: this.messages,
            state: this.state,
            agent: this,
          });
        }

        // Fire onNewToolCall if the message is from assistant and contains tool calls
        if (message.role === "assistant" && message.toolCalls) {
          for (const toolCall of message.toolCalls) {
            for (const subscriber of this.subscribers) {
              await subscriber.onNewToolCall?.({
                toolCall,
                messages: this.messages,
                state: this.state,
                agent: this,
              });
            }
          }
        }
      }

      // Fire onMessagesChanged once at the end sequentially
      for (const subscriber of this.subscribers) {
        await subscriber.onMessagesChanged?.({
          messages: this.messages,
          state: this.state,
          agent: this,
        });
      }
    })();
  }

  public setMessages(messages: Message[]) {
    // Replace the entire messages array
    this.messages = structuredClone_(messages);

    // Notify subscribers sequentially in the background
    (async () => {
      // Fire onMessagesChanged sequentially
      for (const subscriber of this.subscribers) {
        await subscriber.onMessagesChanged?.({
          messages: this.messages,
          state: this.state,
          agent: this,
        });
      }
    })();
  }

  public setState(state: State) {
    // Replace the entire state
    this.state = structuredClone_(state);

    // Notify subscribers sequentially in the background
    (async () => {
      // Fire onStateChanged sequentially
      for (const subscriber of this.subscribers) {
        await subscriber.onStateChanged?.({
          messages: this.messages,
          state: this.state,
          agent: this,
        });
      }
    })();
  }

  public legacy_to_be_removed_runAgentBridged(
    config?: RunAgentParameters,
  ): Observable<LegacyRuntimeProtocolEvent> {
    this.agentId = this.agentId ?? uuidv4();
    const input = this.prepareRunAgentInput(config);

    // Build middleware chain for legacy bridge
    const runObservable = (() => {
      const chainedAgent = [...this.middlewares, new CompatibilityBoundary()].reduceRight(
        (nextAgent: AbstractAgent, middleware) =>
          ({
            run: (i: RunAgentInput) => middleware.run(i, nextAgent),
            get messages() {
              return nextAgent.messages;
            },
            get state() {
              return nextAgent.state;
            },
            // Same forwarding as runAgent(), so an aborted bridged run does
            // not leave a RetryMiddleware backoff pending.
            get abortController() {
              return abortControllerOf(nextAgent);
            },
          }) as AbstractAgent & { abortController?: AbortController },
        this,
      );

      return chainedAgent.run(input);
    })();

    return runObservable.pipe(
      enforceEvents(this.debugLogger, { maxEntries: this.maxEnforcedEntries }),
      transformChunks(this.debugLogger),
      verifyEvents(this.debugLogger),
      convertToLegacyEvents(this.threadId, input.runId, this.agentId),
      (events$: Observable<LegacyRuntimeProtocolEvent>) => {
        return events$.pipe(
          map((event) => {
            this.debugLogger?.event("LEGACY", "Event:", event, { type: event.type });
            return event;
          }),
        );
      },
    );
  }
}
