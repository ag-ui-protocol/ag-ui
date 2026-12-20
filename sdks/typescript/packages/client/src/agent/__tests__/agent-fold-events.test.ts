import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EMPTY, Observable, from, throwError } from "rxjs";
import { AbstractAgent, HttpAgent, type EventStreamInput, type FoldEventsOptions } from "@/index";
import {
  AGUIError,
  type AssistantMessage,
  type BaseEvent,
  EventType,
  type RunAgentInput,
  type RunErrorEvent,
  type RunFinishedEvent,
  type RunStartedEvent,
  type StateDeltaEvent,
  type StateSnapshotEvent,
  type TextMessageChunkEvent,
  type TextMessageContentEvent,
  type TextMessageEndEvent,
  type TextMessageStartEvent,
  type ToolCallArgsEvent,
  type ToolCallChunkEvent,
  type ToolCallEndEvent,
  type ToolCallResultEvent,
  type ToolCallStartEvent,
} from "@ag-ui/core";

class EmptyRunAgent extends AbstractAgent {
  run(_input: RunAgentInput): Observable<BaseEvent> {
    return EMPTY;
  }
}

class StubRunAgent extends AbstractAgent {
  constructor(private readonly events: BaseEvent[]) {
    super();
    this.debug = false;
  }

  run(_input: RunAgentInput): Observable<BaseEvent> {
    return from(this.events);
  }

  protected connect(_input: RunAgentInput): Observable<BaseEvent> {
    return from(this.events);
  }
}

const runStarted = (runId: string, extra?: Partial<RunStartedEvent>): RunStartedEvent => ({
  type: EventType.RUN_STARTED,
  threadId: "thread-1",
  runId,
  ...extra,
});

const runFinished = (runId: string, extra?: Partial<RunFinishedEvent>): RunFinishedEvent => ({
  type: EventType.RUN_FINISHED,
  threadId: "thread-1",
  runId,
  ...extra,
});

describe("AbstractAgent.foldEvents", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let priorSuppress: string | undefined;

  beforeEach(() => {
    priorSuppress = process.env.SUPPRESS_TRANSFORMATION_WARNINGS;
    delete process.env.SUPPRESS_TRANSFORMATION_WARNINGS;
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
    errorSpy.mockRestore();
    if (priorSuppress === undefined) {
      delete process.env.SUPPRESS_TRANSFORMATION_WARNINGS;
    } else {
      process.env.SUPPRESS_TRANSFORMATION_WARNINGS = priorSuppress;
    }
  });

  it("folds multiple RUN_STARTED -> RUN_FINISHED turns and mid-attempt retries on one stream", async () => {
    const agent = new EmptyRunAgent({
      threadId: "thread-1",
      initialMessages: [{ id: "u-1", role: "user", content: "Run tools" }],
      initialState: { attempt: 0 },
      debug: false,
    });

    const startedRuns: string[] = [];
    const finishedRuns: Array<{ runId: string; outcome: string; pendingToolCallIds?: string[] }> =
      [];

    const events$ = from<BaseEvent[]>([
      runStarted("run-1"),
      { type: EventType.STATE_SNAPSHOT, snapshot: { attempt: 1 } } as StateSnapshotEvent,
      {
        type: EventType.TOOL_CALL_START,
        toolCallId: "tc-retry",
        toolCallName: "search",
        parentMessageId: "a-1",
      } as ToolCallStartEvent,
      {
        type: EventType.TOOL_CALL_ARGS,
        toolCallId: "tc-retry",
        delta: '{"q":"stale',
      } as ToolCallArgsEvent,
      // Attempt 1 restarts with a new RUN_STARTED before emitting RUN_FINISHED.
      runStarted("run-2"),
      {
        type: EventType.STATE_DELTA,
        delta: [{ op: "replace", path: "/attempt", value: 2 }],
      } as StateDeltaEvent,
      // Retried tool call reuses tc-retry; args must replace stale partial args, not append.
      {
        type: EventType.TOOL_CALL_START,
        toolCallId: "tc-retry",
        toolCallName: "search",
        parentMessageId: "a-1",
      } as ToolCallStartEvent,
      {
        type: EventType.TOOL_CALL_ARGS,
        toolCallId: "tc-retry",
        delta: '{"q":"fresh"}',
      } as ToolCallArgsEvent,
      { type: EventType.TOOL_CALL_END, toolCallId: "tc-retry" } as ToolCallEndEvent,
      {
        type: EventType.TOOL_CALL_RESULT,
        messageId: "tr-1",
        toolCallId: "tc-retry",
        content: "done",
      } as ToolCallResultEvent,
      {
        type: EventType.TEXT_MESSAGE_START,
        messageId: "a-1",
        role: "assistant",
      } as TextMessageStartEvent,
      {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: "a-1",
        delta: "Answer after retry",
      } as TextMessageContentEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "a-1" } as TextMessageEndEvent,
      runFinished("run-2", { result: { ok: true } }),
      // Turn 2 starts and leaves a new tool call unanswered.
      runStarted("run-3"),
      {
        type: EventType.TOOL_CALL_START,
        toolCallId: "tc-next",
        toolCallName: "follow_up",
        parentMessageId: "a-2",
      } as ToolCallStartEvent,
      { type: EventType.TOOL_CALL_END, toolCallId: "tc-next" } as ToolCallEndEvent,
      runFinished("run-3", { result: "final" }),
    ]);

    const folded = await agent.foldEvents(events$, {
      onRunStartedEvent: ({ event }) => {
        startedRuns.push(event.runId);
      },
      onRunFinishedEvent: (params) => {
        finishedRuns.push({
          runId: params.event.runId,
          outcome: params.outcome,
          pendingToolCallIds: params.outcome === "success" ? params.pendingToolCallIds : undefined,
        });
      },
    });

    expect(startedRuns).toEqual(["run-1", "run-2", "run-3"]);
    expect(finishedRuns).toEqual([
      { runId: "run-2", outcome: "success", pendingToolCallIds: [] },
      { runId: "run-3", outcome: "success", pendingToolCallIds: ["tc-next"] },
    ]);
    expect(folded.result).toBe("final");
    expect(agent.state).toEqual({ attempt: 2 });
    const a1 = agent.messages.find((m) => m.id === "a-1") as AssistantMessage;
    expect(a1.content).toBe("Answer after retry");
    expect(a1.toolCalls?.[0]?.function.arguments).toBe('{"q":"fresh"}');
    expect(folded.newMessages.map((m) => m.id)).toEqual(["a-1", "tr-1", "a-2"]);
    expect(agent.isRunning).toBe(false);
  });

  it("resets stale result when a retried RUN_STARTED arrives after RUN_FINISHED and then errors", async () => {
    const agent = new EmptyRunAgent({ threadId: "thread-1", debug: false });
    const runErrors: string[] = [];

    const events$ = from<BaseEvent[]>([
      runStarted("run-1"),
      runFinished("run-1", { result: "stale-result" }),
      runStarted("run-2"),
      { type: EventType.RUN_ERROR, message: "retry failed" } as RunErrorEvent,
    ]);

    const folded = await agent.foldEvents(events$, {
      onRunErrorEvent: ({ event }) => {
        runErrors.push(event.message);
      },
    });

    expect(runErrors).toEqual(["retry failed"]);
    expect(folded.result).toBeUndefined();
    expect(agent.isRunning).toBe(false);
  });

  it("folds events arriving after RUN_FINISHED, after RUN_ERROR, and without a leading RUN_STARTED (reconnect)", async () => {
    const agent = new EmptyRunAgent({
      threadId: "thread-1",
      initialMessages: [{ id: "m-0", role: "assistant", content: "Before " }],
      initialState: { step: 1 },
      debug: false,
    });

    const events$ = from<BaseEvent[]>([
      // Reconnect starts mid-stream without RUN_STARTED, continuing an existing message.
      {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: "m-0",
        delta: "reconnect",
      } as TextMessageContentEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "m-0" } as TextMessageEndEvent,
      runFinished("run-1", { result: "step-1" }),
      // Additional server-side step publishes events after RUN_FINISHED without another RUN_STARTED.
      {
        type: EventType.STATE_DELTA,
        delta: [{ op: "replace", path: "/step", value: 2 }],
      } as StateDeltaEvent,
      {
        type: EventType.TEXT_MESSAGE_START,
        messageId: "m-1",
        role: "assistant",
      } as TextMessageStartEvent,
      {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: "m-1",
        delta: "After finished",
      } as TextMessageContentEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "m-1" } as TextMessageEndEvent,
      // Late RUN_ERROR followed by recovery events without RUN_STARTED.
      { type: EventType.RUN_ERROR, message: "transient pubsub warning" } as RunErrorEvent,
      {
        type: EventType.STATE_DELTA,
        delta: [{ op: "replace", path: "/step", value: 3 }],
      } as StateDeltaEvent,
    ]);

    const folded = await agent.foldEvents(events$);

    expect(folded.result).toBe("step-1");
    expect(agent.state).toEqual({ step: 3 });
    expect(agent.messages.map((m) => [m.id, m.content])).toEqual([
      ["m-0", "Before reconnect"],
      ["m-1", "After finished"],
    ]);
    // Only m-1 is new; m-0 existed before foldEvents started.
    expect(folded.newMessages.map((m) => m.id)).toEqual(["m-1"]);
  });

  it("expands TEXT_MESSAGE_CHUNK and TOOL_CALL_CHUNK via transformChunks and closes open lanes on retry RUN_STARTED", async () => {
    const agent = new EmptyRunAgent({ threadId: "thread-1", debug: false });
    const endedMessages: string[] = [];
    const endedToolCalls: string[] = [];

    const events$ = from<BaseEvent[]>([
      runStarted("run-1"),
      {
        type: EventType.TEXT_MESSAGE_CHUNK,
        messageId: "chunk-m1",
        delta: "Part 1",
      } as TextMessageChunkEvent,
      // Retry RUN_STARTED arrives without explicit END or RUN_FINISHED; transformChunks must close lane.
      runStarted("run-2"),
      {
        type: EventType.TOOL_CALL_CHUNK,
        toolCallId: "chunk-tc1",
        toolCallName: "lookup",
        parentMessageId: "chunk-m2",
        delta: '{"id":',
      } as ToolCallChunkEvent,
      {
        type: EventType.TOOL_CALL_CHUNK,
        delta: '"42"}',
      } as ToolCallChunkEvent,
      {
        type: EventType.TEXT_MESSAGE_CHUNK,
        messageId: "chunk-m2",
        delta: "Found 42",
      } as TextMessageChunkEvent,
      runFinished("run-2"),
    ]);

    const folded = await agent.foldEvents(events$, {
      onTextMessageEndEvent: ({ event, textMessageBuffer }) => {
        endedMessages.push(`${event.messageId}:${textMessageBuffer}`);
      },
      onToolCallEndEvent: ({ event, toolCallArgs }) => {
        endedToolCalls.push(`${event.toolCallId}:${JSON.stringify(toolCallArgs)}`);
      },
    });

    expect(endedMessages).toEqual(["chunk-m1:Part 1", "chunk-m2:Found 42"]);
    expect(endedToolCalls).toEqual(['chunk-tc1:{"id":"42"}']);
    expect(folded.newMessages).toHaveLength(2);
    const m2 = agent.messages.find((m) => m.id === "chunk-m2") as AssistantMessage;
    expect(m2.content).toBe("Found 42");
    expect(m2.toolCalls?.[0]?.function.arguments).toBe('{"id":"42"}');
  });

  it("delivers all subscriber notifications including persistent and per-fold subscribers", async () => {
    const agent = new EmptyRunAgent({ threadId: "thread-1", debug: false });
    const persistentChanges: string[] = [];
    const contentBuffers: string[] = [];
    const lifecycle: string[] = [];

    agent.subscribe({
      onRunInitialized: () => {
        lifecycle.push("init");
      },
      onMessagesChanged: ({ messages }) => {
        persistentChanges.push(`msgs:${messages.length}`);
      },
      onStateChanged: ({ state }) => {
        persistentChanges.push(`state:${JSON.stringify(state)}`);
      },
      onRunFinalized: () => {
        lifecycle.push("finalized");
      },
    });

    const events$ = from<BaseEvent[]>([
      runStarted("run-1"),
      { type: EventType.STATE_SNAPSHOT, snapshot: { count: 1 } } as StateSnapshotEvent,
      {
        type: EventType.TEXT_MESSAGE_START,
        messageId: "m-1",
        role: "assistant",
      } as TextMessageStartEvent,
      {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: "m-1",
        delta: "Hi",
      } as TextMessageContentEvent,
      {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: "m-1",
        delta: "!",
      } as TextMessageContentEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "m-1" } as TextMessageEndEvent,
      runFinished("run-1", { result: "ok" }),
    ]);

    await agent.foldEvents(events$, {
      onTextMessageContentEvent: ({ event, textMessageBuffer }) => {
        contentBuffers.push(`${textMessageBuffer}+${event.delta}`);
      },
    });

    expect(lifecycle).toEqual(["init", "finalized"]);
    expect(contentBuffers).toEqual(["+Hi", "Hi+!"]);
    expect(persistentChanges).toEqual(['state:{"count":1}', "msgs:1", "msgs:1", "msgs:1"]);
  });

  it("supports options.coalesce to batch burst updates while running per-event hooks", async () => {
    const agent = new EmptyRunAgent({ threadId: "thread-1", debug: false });
    const onMessagesChanged = vi.fn();
    const onStateChanged = vi.fn();
    const onTextMessageContentEvent = vi.fn();

    await agent.foldEvents(
      from<BaseEvent[]>([
        runStarted("run-1"),
        { type: EventType.STATE_SNAPSHOT, snapshot: { ready: true } } as StateSnapshotEvent,
        {
          type: EventType.TEXT_MESSAGE_START,
          messageId: "m-1",
          role: "assistant",
        } as TextMessageStartEvent,
        {
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: "m-1",
          delta: "Hello ",
        } as TextMessageContentEvent,
        {
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: "m-1",
          delta: "world",
        } as TextMessageContentEvent,
        { type: EventType.TEXT_MESSAGE_END, messageId: "m-1" } as TextMessageEndEvent,
        runFinished("run-1"),
      ]),
      { onMessagesChanged, onStateChanged, onTextMessageContentEvent },
      { coalesce: true },
    );

    expect(onTextMessageContentEvent).toHaveBeenCalledTimes(2);
    expect(onMessagesChanged).toHaveBeenCalledTimes(1);
    expect(onStateChanged).toHaveBeenCalledTimes(1);
    expect(agent.messages[0]?.content).toBe("Hello world");
    expect(agent.state).toEqual({ ready: true });
  });

  it("keeps enforceEvents and compatibilityBoundaryOperator active (drops unknown events, strips extra props, rejects malformed fields)", async () => {
    const agent = new EmptyRunAgent({ threadId: "thread-1", debug: false });
    const seenTypes: string[] = [];
    const seenEvents: BaseEvent[] = [];

    await agent.foldEvents(
      from([
        runStarted("run-1", { parentRunId: null as unknown as undefined }),
        { type: "FUTURE_UNKNOWN_EVENT", payload: 1 } as unknown as BaseEvent,
        {
          type: EventType.STEP_STARTED,
          stepName: "step-1",
          extraField: "strip-me",
        } as unknown as BaseEvent,
        runFinished("run-1"),
      ]),
      {
        onEvent: ({ event }) => {
          seenTypes.push(event.type);
          seenEvents.push(event);
        },
      },
    );

    expect(seenTypes).toEqual([
      EventType.RUN_STARTED,
      EventType.STEP_STARTED,
      EventType.RUN_FINISHED,
    ]);
    expect("extraField" in seenEvents[1]!).toBe(false);
    expect(warnSpy).toHaveBeenCalled();

    // Malformed known field must remain fatal via enforceEvents.
    await expect(
      agent.foldEvents(
        from([{ type: EventType.STEP_STARTED, stepName: 42 } as unknown as BaseEvent]),
      ),
    ).rejects.toThrow();
    expect(agent.isRunning).toBe(false);
  });

  it("manages isRunning lifecycle, detachActiveRun, and unsubscribe cleanup", async () => {
    const agent = new EmptyRunAgent({ threadId: "thread-1", debug: false });
    let subscribed = false;
    let unsubscribed = false;
    let releaseInit: (() => void) | undefined;

    const events$ = new Observable<BaseEvent>((subscriber) => {
      subscribed = true;
      subscriber.next(runStarted("run-1"));
      subscriber.next({
        type: EventType.TEXT_MESSAGE_START,
        messageId: "m-1",
        role: "assistant",
      } as TextMessageStartEvent);
      subscriber.next({
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: "m-1",
        delta: "partial",
      } as TextMessageContentEvent);
      return () => {
        unsubscribed = true;
      };
    });

    const onRunFinalized = vi.fn();
    const foldPromise = agent.foldEvents(events$, {
      onRunInitialized: async () => {
        await new Promise<void>((resolve) => {
          releaseInit = resolve;
        });
      },
      onRunFinalized,
    });

    expect(agent.isRunning).toBe(true);
    expect(subscribed).toBe(false);

    await vi.waitFor(() => expect(releaseInit).toBeDefined());
    releaseInit?.();
    await vi.waitFor(() => expect(subscribed).toBe(true));
    expect(agent.isRunning).toBe(true);

    await agent.detachActiveRun();
    const result = await foldPromise;

    expect(unsubscribed).toBe(true);
    expect(agent.isRunning).toBe(false);
    expect(onRunFinalized).toHaveBeenCalledTimes(1);
    expect(result.newMessages).toHaveLength(1);
    expect(result.newMessages[0]?.content).toBe("partial");
  });

  it("supports AsyncIterable<BaseEvent> streams and aborts cleanly via options.signal", async () => {
    const agent = new EmptyRunAgent({ threadId: "thread-1", debug: false });
    let iteratorClosed = false;
    let pushSecondReady: (() => void) | undefined;
    const ac = new AbortController();

    async function* pubsubGenerator(): AsyncGenerator<BaseEvent> {
      try {
        yield runStarted("run-1");
        yield {
          type: EventType.TEXT_MESSAGE_START,
          messageId: "m-1",
          role: "assistant",
        } as TextMessageStartEvent;
        yield {
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: "m-1",
          delta: "chunk-1",
        } as TextMessageContentEvent;
        await new Promise<void>((resolve) => {
          pushSecondReady = resolve;
        });
        yield {
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: "m-1",
          delta: "chunk-2",
        } as TextMessageContentEvent;
      } finally {
        iteratorClosed = true;
      }
    }

    const foldPromise = agent.foldEvents(pubsubGenerator(), undefined, { signal: ac.signal });

    await vi.waitFor(() => expect(pushSecondReady).toBeDefined());
    expect(agent.isRunning).toBe(true);

    ac.abort();
    pushSecondReady?.();
    const result = await foldPromise;

    await vi.waitFor(() => expect(iteratorClosed).toBe(true));
    expect(agent.isRunning).toBe(false);
    expect(result.newMessages[0]?.content).toBe("chunk-1");

    // Custom AsyncIterable.return() is invoked immediately on abort even while next() is pending.
    const onReturn = vi.fn(async () => ({ value: undefined, done: true as const }));
    let iteratorStarted = false;
    const hangingIterable: AsyncIterable<BaseEvent> = {
      [Symbol.asyncIterator]: () => ({
        next: () => {
          iteratorStarted = true;
          return new Promise(() => {});
        },
        return: onReturn,
      }),
    };
    const hangAc = new AbortController();
    const hangPromise = agent.foldEvents(hangingIterable, undefined, { signal: hangAc.signal });
    await vi.waitFor(() => expect(iteratorStarted).toBe(true));
    hangAc.abort();
    await hangPromise;
    expect(onReturn).toHaveBeenCalledTimes(1);
    expect(agent.isRunning).toBe(false);

    // Pre-aborted signal must never subscribe or throw.
    const preAborted = new AbortController();
    preAborted.abort();
    const coldSubscribed = vi.fn();
    const cold$ = new Observable<BaseEvent>(() => {
      coldSubscribed();
    });
    const emptyResult = await agent.foldEvents(cold$, undefined, {
      signal: preAborted.signal,
    });
    expect(coldSubscribed).not.toHaveBeenCalled();
    expect(emptyResult).toEqual({ result: undefined, newMessages: [] });
    expect(agent.isRunning).toBe(false);
  });

  it("handles empty streams and non-empty pendingInterrupts without throwing", async () => {
    const agent = new EmptyRunAgent({ threadId: "thread-1", debug: false });
    agent.pendingInterrupts = [{ id: "int-1", reason: "approval" }];

    const empty = await agent.foldEvents(EMPTY);
    expect(empty).toEqual({ result: undefined, newMessages: [] });
    expect(agent.pendingInterrupts).toHaveLength(1);
    expect(agent.isRunning).toBe(false);

    // Folding a successful RUN_FINISHED clears pendingInterrupts, matching reducer contract.
    await agent.foldEvents(from([runStarted("run-1"), runFinished("run-1", { result: "ok" })]));
    expect(agent.pendingInterrupts).toEqual([]);
  });

  it("applies events received before a source error and notifies onRunFailed", async () => {
    const agent = new EmptyRunAgent({ threadId: "thread-1", debug: false });
    const streamError = new Error("pubsub dropped");
    const onRunFailed = vi.fn();
    const onRunFinalized = vi.fn();

    const failing$ = new Observable<BaseEvent>((subscriber) => {
      subscriber.next({
        type: EventType.STATE_SNAPSHOT,
        snapshot: { saved: true },
      } as StateSnapshotEvent);
      subscriber.error(streamError);
    });

    await expect(agent.foldEvents(failing$, { onRunFailed, onRunFinalized })).rejects.toThrow(
      "pubsub dropped",
    );

    expect(agent.state).toEqual({ saved: true });
    expect(onRunFailed).toHaveBeenCalledTimes(1);
    expect(onRunFinalized).toHaveBeenCalledTimes(1);
    expect(agent.isRunning).toBe(false);

    // onRunFailed can mutate state and suppress rethrow via stopPropagation (matching runAgent).
    await expect(
      agent.foldEvents(
        throwError(() => streamError),
        {
          onRunFailed: vi.fn().mockReturnValue({
            state: { recovered: true },
            stopPropagation: true,
          }),
        },
      ),
    ).resolves.toEqual({ result: undefined, newMessages: [] });
    expect(agent.state).toEqual({ recovered: true });
    expect(agent.isRunning).toBe(false);
  });

  it("regression: preserves strict single-run verifyEvents enforcement on runAgent() and connectAgent()", async () => {
    // 1. Missing leading RUN_STARTED must still reject on runAgent() and connectAgent().
    const missingStart = new StubRunAgent([
      {
        type: EventType.TEXT_MESSAGE_START,
        messageId: "m-1",
        role: "assistant",
      } as TextMessageStartEvent,
    ]);
    await expect(missingStart.runAgent()).rejects.toThrow(AGUIError);
    await expect(missingStart.connectAgent()).rejects.toThrow(AGUIError);

    // 2. Back-to-back RUN_STARTED without RUN_FINISHED must still reject on runAgent() and connectAgent().
    const nestedStart = new StubRunAgent([runStarted("r-1"), runStarted("r-2")]);
    await expect(nestedStart.runAgent()).rejects.toThrow(/already active|still active/i);
    await expect(nestedStart.connectAgent()).rejects.toThrow(/already active|still active/i);

    // 3. Events after RUN_FINISHED must still reject on runAgent() and connectAgent().
    const postFinish = new StubRunAgent([
      runStarted("r-1"),
      runFinished("r-1"),
      { type: EventType.STATE_SNAPSHOT, snapshot: { late: true } } as StateSnapshotEvent,
    ]);
    await expect(postFinish.runAgent()).rejects.toThrow(/already finished/i);
    await expect(postFinish.connectAgent()).rejects.toThrow(/already finished/i);

    // 4. HttpAgent inherits foldEvents without affecting runAgent() verification.
    const httpAgent = new HttpAgent({ url: "https://example.test/agent", debug: false });
    await expect(
      httpAgent.foldEvents(from([{ type: EventType.STATE_SNAPSHOT, snapshot: { via: "pubsub" } }])),
    ).resolves.toEqual({ result: undefined, newMessages: [] });
    expect(httpAgent.state).toEqual({ via: "pubsub" });
  });

  it("handles AsyncIterable errors, detachActiveRun during onRunInitialized, and options forwarding without leaking fold-only keys", async () => {
    const agent = new EmptyRunAgent({ threadId: "thread-1", debug: false });

    // AsyncIterable error drains prior events and calls onRunFailed.
    async function* failingGenerator(): AsyncGenerator<BaseEvent> {
      yield { type: EventType.STATE_SNAPSHOT, snapshot: { partial: true } } as StateSnapshotEvent;
      throw new Error("generator failed");
    }
    const onRunFailed = vi.fn();
    await expect(agent.foldEvents(failingGenerator(), { onRunFailed })).rejects.toThrow(
      "generator failed",
    );
    expect(agent.state).toEqual({ partial: true });
    expect(onRunFailed).toHaveBeenCalledTimes(1);
    expect(agent.isRunning).toBe(false);

    // detachActiveRun() while onRunInitialized is pending prevents subscribing to events.
    let releaseInit: (() => void) | undefined;
    const subscribedAfterDetach = vi.fn();
    const unsubscribedSource = new Observable<BaseEvent>(() => {
      subscribedAfterDetach();
    });
    const pendingFold = agent.foldEvents(unsubscribedSource, {
      onRunInitialized: async () => {
        await new Promise<void>((resolve) => {
          releaseInit = resolve;
        });
      },
    });
    await vi.waitFor(() => expect(releaseInit).toBeDefined());
    const detachPromise = agent.detachActiveRun();
    releaseInit?.();
    await Promise.all([detachPromise, pendingFold]);
    expect(subscribedAfterDetach).not.toHaveBeenCalled();
    expect(agent.isRunning).toBe(false);

    // Options pass run metadata to RunAgentInput without leaking coalesce/signal.
    let seenInput: RunAgentInput | undefined;
    const ac = new AbortController();
    const typedStream: EventStreamInput = from([
      runStarted("custom-run"),
      runFinished("custom-run"),
    ]);
    const typedOptions: FoldEventsOptions = {
      runId: "custom-run",
      forwardedProps: { channel: "pubsub" },
      coalesce: true,
      signal: ac.signal,
    };
    await agent.foldEvents(
      typedStream,
      {
        onRunInitialized: ({ input }) => {
          seenInput = input;
        },
      },
      typedOptions,
    );
    expect(seenInput?.runId).toBe("custom-run");
    expect(seenInput?.forwardedProps).toEqual({ channel: "pubsub" });
    expect("coalesce" in (seenInput as Record<string, unknown>)).toBe(false);
    expect("signal" in (seenInput as Record<string, unknown>)).toBe(false);
  });

  it("invokes iterator.return() eagerly on detach for callable AsyncIterable streams", async () => {
    const agent = new EmptyRunAgent({ threadId: "thread-1", debug: false });
    let returnCalled = false;
    let emittedStart = false;

    const callableIterable = Object.assign(() => {}, {
      [Symbol.asyncIterator](): AsyncIterator<BaseEvent> {
        return {
          next: () => {
            if (!emittedStart) {
              emittedStart = true;
              return Promise.resolve({ value: runStarted("callable-run"), done: false });
            }
            // Intentionally never settles: eager cleanup must still call return().
            return new Promise<IteratorResult<BaseEvent>>(() => {});
          },
          return: () => {
            returnCalled = true;
            return Promise.resolve({ value: undefined, done: true });
          },
        };
      },
    }) as unknown as AsyncIterable<BaseEvent>;

    const foldPromise = agent.foldEvents(callableIterable);
    await vi.waitFor(() => expect(emittedStart).toBe(true));

    await agent.detachActiveRun();
    await foldPromise;

    expect(returnCalled).toBe(true);
    expect(agent.isRunning).toBe(false);
  });

  it("does not deadlock when onRunInitialized awaits detachActiveRun across runAgent, connectAgent, and foldEvents", async () => {
    class TrackedAgent extends AbstractAgent {
      public ran = false;
      public connected = false;
      run(): Observable<BaseEvent> {
        this.ran = true;
        return from([runStarted("run-1"), runFinished("run-1")]);
      }
      protected connect(): Observable<BaseEvent> {
        this.connected = true;
        return from([runStarted("conn-1"), runFinished("conn-1")]);
      }
    }

    const runAgentInstance = new TrackedAgent({ threadId: "t-run", debug: false });
    const runFinalized = vi.fn();
    await expect(
      runAgentInstance.runAgent(undefined, {
        onRunInitialized: async ({ agent }) => {
          await agent.detachActiveRun();
        },
        onRunFinalized: runFinalized,
      }),
    ).resolves.toEqual({ result: undefined, newMessages: [] });
    expect(runAgentInstance.ran).toBe(false);
    expect(runAgentInstance.isRunning).toBe(false);
    expect(runFinalized).toHaveBeenCalledTimes(1);

    const connectAgentInstance = new TrackedAgent({ threadId: "t-conn", debug: false });
    const connectFinalized = vi.fn();
    await expect(
      connectAgentInstance.connectAgent(undefined, {
        onRunInitialized: async ({ agent }) => {
          await agent.detachActiveRun();
        },
        onRunFinalized: connectFinalized,
      }),
    ).resolves.toEqual({ result: undefined, newMessages: [] });
    expect(connectAgentInstance.connected).toBe(false);
    expect(connectAgentInstance.isRunning).toBe(false);
    expect(connectFinalized).toHaveBeenCalledTimes(1);

    const foldAgent = new EmptyRunAgent({ threadId: "t-fold", debug: false });
    const foldSubscribed = vi.fn();
    const foldFinalized = vi.fn();
    const lazySource = new Observable<BaseEvent>(() => {
      foldSubscribed();
    });
    await expect(
      foldAgent.foldEvents(lazySource, {
        onRunInitialized: async ({ agent }) => {
          await agent.detachActiveRun();
        },
        onRunFinalized: foldFinalized,
      }),
    ).resolves.toEqual({ result: undefined, newMessages: [] });
    expect(foldSubscribed).not.toHaveBeenCalled();
    expect(foldAgent.isRunning).toBe(false);
    expect(foldFinalized).toHaveBeenCalledTimes(1);
  });

  it("does not wait on an earlier open stream when a newer run detaches during onRunInitialized", async () => {
    const overlapAgent = new EmptyRunAgent({ threadId: "t-overlap", debug: false });
    let closeFirstStream!: () => void;
    let firstSubscribed!: () => void;
    const firstSubscribedPromise = new Promise<void>((resolve) => {
      firstSubscribed = resolve;
    });

    const firstStream = new Observable<BaseEvent>((subscriber) => {
      subscriber.next(runStarted("run-a"));
      closeFirstStream = () => {
        subscriber.next(runFinished("run-a"));
        subscriber.complete();
      };
      firstSubscribed();
    });

    const firstFoldPromise = overlapAgent.foldEvents(firstStream);
    await firstSubscribedPromise;

    const secondSubscribed = vi.fn();
    const secondStream = new Observable<BaseEvent>(() => {
      secondSubscribed();
    });

    await expect(
      Promise.race([
        overlapAgent.foldEvents(secondStream, {
          onRunInitialized: async ({ agent }) => {
            await agent.detachActiveRun();
          },
        }),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("timed out waiting on first stream")), 100),
        ),
      ]),
    ).resolves.toEqual({ result: undefined, newMessages: [] });
    expect(secondSubscribed).not.toHaveBeenCalled();

    closeFirstStream();
    await expect(firstFoldPromise).resolves.toEqual({ result: undefined, newMessages: [] });
    expect(overlapAgent.isRunning).toBe(false);
  });

  it("keeps isRunning true when an earlier overlapping run completes or errors while a newer run is active", async () => {
    const agent = new EmptyRunAgent({ threadId: "t-overlap-running", debug: false });

    let completeFirst!: () => void;
    let errorFirst!: (err: Error) => void;
    let firstReady!: () => void;
    const firstReadyPromise = new Promise<void>((resolve) => {
      firstReady = resolve;
    });

    const firstStream = new Observable<BaseEvent>((subscriber) => {
      subscriber.next(runStarted("run-1"));
      completeFirst = () => {
        subscriber.next(runFinished("run-1"));
        subscriber.complete();
      };
      errorFirst = (err: Error) => subscriber.error(err);
      firstReady();
    });

    let completeSecond!: () => void;
    let secondReady!: () => void;
    const secondReadyPromise = new Promise<void>((resolve) => {
      secondReady = resolve;
    });

    const secondStream = new Observable<BaseEvent>((subscriber) => {
      subscriber.next(runStarted("run-2"));
      completeSecond = () => {
        subscriber.next(runFinished("run-2"));
        subscriber.complete();
      };
      secondReady();
    });

    const firstPromise = agent.foldEvents(firstStream);
    await firstReadyPromise;
    const secondPromise = agent.foldEvents(secondStream);
    await secondReadyPromise;

    expect(agent.isRunning).toBe(true);
    completeFirst();
    await expect(firstPromise).resolves.toEqual({ result: undefined, newMessages: [] });
    expect(agent.isRunning).toBe(true);

    completeSecond();
    await expect(secondPromise).resolves.toEqual({ result: undefined, newMessages: [] });
    expect(agent.isRunning).toBe(false);

    // Also verify when the earlier overlapping run errors instead of completing.
    let thirdReady!: () => void;
    const thirdReadyPromise = new Promise<void>((resolve) => {
      thirdReady = resolve;
    });
    const thirdStream = new Observable<BaseEvent>((subscriber) => {
      subscriber.next(runStarted("run-3"));
      completeFirst = () => {
        subscriber.next(runFinished("run-3"));
        subscriber.complete();
      };
      errorFirst = (err: Error) => subscriber.error(err);
      thirdReady();
    });

    let fourthReady!: () => void;
    const fourthReadyPromise = new Promise<void>((resolve) => {
      fourthReady = resolve;
    });
    const fourthStream = new Observable<BaseEvent>((subscriber) => {
      subscriber.next(runStarted("run-4"));
      completeSecond = () => {
        subscriber.next(runFinished("run-4"));
        subscriber.complete();
      };
      fourthReady();
    });

    const thirdPromise = agent.foldEvents(thirdStream);
    await thirdReadyPromise;
    const fourthPromise = agent.foldEvents(fourthStream);
    await fourthReadyPromise;

    expect(agent.isRunning).toBe(true);
    errorFirst(new Error("stale stream failed"));
    await expect(thirdPromise).rejects.toThrow("stale stream failed");
    expect(agent.isRunning).toBe(true);

    completeSecond();
    await expect(fourthPromise).resolves.toEqual({ result: undefined, newMessages: [] });
    expect(agent.isRunning).toBe(false);
  });

  it("preserves isRunning and restores detachActiveRun ownership when a newer overlapping run finishes first", async () => {
    const agent = new EmptyRunAgent({ threadId: "t-overlap-newer-first", debug: false });

    let firstUnsubscribed = false;
    let firstReady!: () => void;
    const firstReadyPromise = new Promise<void>((resolve) => {
      firstReady = resolve;
    });
    const firstStream = new Observable<BaseEvent>((subscriber) => {
      subscriber.next(runStarted("run-older"));
      firstReady();
      return () => {
        firstUnsubscribed = true;
      };
    });

    let completeSecond!: () => void;
    let secondReady!: () => void;
    const secondReadyPromise = new Promise<void>((resolve) => {
      secondReady = resolve;
    });
    const secondStream = new Observable<BaseEvent>((subscriber) => {
      subscriber.next(runStarted("run-newer"));
      completeSecond = () => {
        subscriber.next(runFinished("run-newer"));
        subscriber.complete();
      };
      secondReady();
    });

    const firstPromise = agent.foldEvents(firstStream);
    await firstReadyPromise;
    const secondPromise = agent.foldEvents(secondStream);
    await secondReadyPromise;

    expect(agent.isRunning).toBe(true);
    completeSecond();
    await expect(secondPromise).resolves.toEqual({ result: undefined, newMessages: [] });

    // Older stream is still open: isRunning must remain true and detachActiveRun() must stop it.
    expect(agent.isRunning).toBe(true);
    expect(firstUnsubscribed).toBe(false);

    await agent.detachActiveRun();
    await expect(firstPromise).resolves.toEqual({ result: undefined, newMessages: [] });
    expect(firstUnsubscribed).toBe(true);
    expect(agent.isRunning).toBe(false);
  });
});
