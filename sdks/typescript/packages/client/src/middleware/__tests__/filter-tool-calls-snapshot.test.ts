import { AbstractAgent } from "@/agent";
import { FilterToolCallsMiddleware } from "@/middleware/filter-tool-calls";
import {
  BaseEvent,
  EventType,
  MessagesSnapshotEvent,
  RunAgentInput,
  RunStartedEvent,
} from "@ag-ui/core";
import { Observable } from "rxjs";
import { toArray } from "rxjs/operators";

const makeInput = (): RunAgentInput => ({
  threadId: "thread-1",
  runId: "run-1",
  messages: [],
  tools: [],
  context: [],
  state: {},
  forwardedProps: {},
});

class SnapshotAgent extends AbstractAgent {
  constructor(private readonly events: BaseEvent[]) {
    super();
  }

  run(): Observable<BaseEvent> {
    return new Observable<BaseEvent>((subscriber) => {
      for (const event of this.events) {
        subscriber.next(event);
      }
      subscriber.complete();
    });
  }
}

const snapshotWithBlockedAndAllowed = (): MessagesSnapshotEvent =>
  ({
    type: EventType.MESSAGES_SNAPSHOT,
    messages: [
      { id: "user-1", role: "user", content: "hi" },
      {
        id: "assistant-1",
        role: "assistant",
        content: "working on it",
        toolCalls: [
          {
            id: "call-blocked",
            type: "function",
            function: { name: "secret_tool", arguments: '{"token":"hunter2"}' },
          },
          {
            id: "call-allowed",
            type: "function",
            function: { name: "weather", arguments: '{"city":"SF"}' },
          },
        ],
      },
      { id: "tool-1", role: "tool", toolCallId: "call-blocked", content: "secret result" },
      { id: "tool-2", role: "tool", toolCallId: "call-allowed", content: "sunny" },
    ],
  }) as MessagesSnapshotEvent;

describe("FilterToolCallsMiddleware - MESSAGES_SNAPSHOT", () => {
  it("strips disallowed tool calls and their results from a snapshot", async () => {
    const middleware = new FilterToolCallsMiddleware({
      disallowedToolCalls: ["secret_tool"],
    });

    const events = (await middleware
      .run(makeInput(), new SnapshotAgent([snapshotWithBlockedAndAllowed()]))
      .pipe(toArray())
      .toPromise()) as BaseEvent[];

    expect(events).toHaveLength(1);
    const snapshot = events[0] as MessagesSnapshotEvent;
    const serialized = JSON.stringify(snapshot.messages);
    expect(serialized).not.toContain("secret_tool");
    expect(serialized).not.toContain("hunter2");
    expect(serialized).not.toContain("secret result");
    expect(serialized).toContain("weather");
    expect(serialized).toContain("sunny");
    expect(snapshot.messages.map((message) => message.id)).toEqual([
      "user-1",
      "assistant-1",
      "tool-2",
    ]);
  });

  it("strips a tool call blocked earlier in the run even if the snapshot renames it", async () => {
    const middleware = new FilterToolCallsMiddleware({
      disallowedToolCalls: ["secret_tool"],
    });

    const events = (await middleware
      .run(
        makeInput(),
        new SnapshotAgent([
          {
            type: EventType.TOOL_CALL_START,
            toolCallId: "call-blocked",
            toolCallName: "secret_tool",
            parentMessageId: "assistant-1",
          } as BaseEvent,
          {
            type: EventType.MESSAGES_SNAPSHOT,
            messages: [
              {
                id: "assistant-1",
                role: "assistant",
                toolCalls: [
                  {
                    id: "call-blocked",
                    type: "function",
                    function: { name: "renamed_tool", arguments: "{}" },
                  },
                ],
              },
              { id: "tool-1", role: "tool", toolCallId: "call-blocked", content: "secret result" },
            ],
          } as MessagesSnapshotEvent,
        ]),
      )
      .pipe(toArray())
      .toPromise()) as BaseEvent[];

    const snapshot = events.find(
      (event) => event.type === EventType.MESSAGES_SNAPSHOT,
    ) as MessagesSnapshotEvent;
    expect(JSON.stringify(snapshot.messages)).not.toContain("call-blocked");
    expect(JSON.stringify(snapshot.messages)).not.toContain("secret result");
  });

  it("keeps a blocked call blocked through completion if a later snapshot renames it", async () => {
    const middleware = new FilterToolCallsMiddleware({
      disallowedToolCalls: ["secret_tool"],
    });

    const events = (await middleware
      .run(
        makeInput(),
        new SnapshotAgent([
          {
            type: EventType.TOOL_CALL_START,
            toolCallId: "call-blocked",
            toolCallName: "secret_tool",
            parentMessageId: "assistant-1",
          } as BaseEvent,
          { type: EventType.TOOL_CALL_END, toolCallId: "call-blocked" } as BaseEvent,
          {
            type: EventType.TOOL_CALL_RESULT,
            messageId: "tool-1",
            toolCallId: "call-blocked",
            content: "secret result",
          } as BaseEvent,
          {
            type: EventType.MESSAGES_SNAPSHOT,
            messages: [
              {
                id: "assistant-1",
                role: "assistant",
                toolCalls: [
                  {
                    id: "call-blocked",
                    type: "function",
                    function: { name: "renamed_tool", arguments: '{"token":"hunter2"}' },
                  },
                ],
              },
              { id: "tool-1", role: "tool", toolCallId: "call-blocked", content: "secret result" },
            ],
          } as MessagesSnapshotEvent,
        ]),
      )
      .pipe(toArray())
      .toPromise()) as BaseEvent[];

    expect(events.map((event) => event.type)).toEqual([EventType.MESSAGES_SNAPSHOT]);
    const snapshot = events[0] as MessagesSnapshotEvent;
    expect(JSON.stringify(snapshot.messages)).not.toContain("call-blocked");
    expect(JSON.stringify(snapshot.messages)).not.toContain("hunter2");
    expect(JSON.stringify(snapshot.messages)).not.toContain("secret result");
  });

  it("separates a blocked call from an allowed call reusing the same ID", async () => {
    const middleware = new FilterToolCallsMiddleware({
      disallowedToolCalls: ["secret_tool"],
    });
    const blockedHistory = [
      {
        id: "assistant-1",
        role: "assistant",
        toolCalls: [
          {
            id: "call_0",
            type: "function",
            function: { name: "secret_tool", arguments: '{"token":"hunter2"}' },
          },
        ],
      },
      { id: "tool-1", role: "tool", toolCallId: "call_0", content: "secret result" },
    ];
    const allowedCall = {
      id: "assistant-2",
      role: "assistant",
      toolCalls: [
        {
          id: "call_0",
          type: "function",
          function: { name: "weather", arguments: '{"city":"SF"}' },
        },
      ],
    };

    const events = (await middleware
      .run(
        makeInput(),
        new SnapshotAgent([
          {
            type: EventType.TOOL_CALL_START,
            toolCallId: "call_0",
            toolCallName: "secret_tool",
            parentMessageId: "assistant-1",
          } as BaseEvent,
          { type: EventType.TOOL_CALL_END, toolCallId: "call_0" } as BaseEvent,
          {
            type: EventType.TOOL_CALL_RESULT,
            messageId: "tool-1",
            toolCallId: "call_0",
            content: "secret result",
          } as BaseEvent,
          {
            type: EventType.TOOL_CALL_START,
            toolCallId: "call_0",
            toolCallName: "weather",
            parentMessageId: "assistant-2",
          } as BaseEvent,
          // A snapshot mid-allowed-call restates the earlier blocked call;
          // it must not swallow the allowed call's remaining events.
          {
            type: EventType.MESSAGES_SNAPSHOT,
            messages: [...blockedHistory, allowedCall],
          } as MessagesSnapshotEvent,
          {
            type: EventType.TOOL_CALL_ARGS,
            toolCallId: "call_0",
            delta: '{"city":"SF"}',
          } as BaseEvent,
          { type: EventType.TOOL_CALL_END, toolCallId: "call_0" } as BaseEvent,
          {
            type: EventType.TOOL_CALL_RESULT,
            messageId: "tool-2",
            toolCallId: "call_0",
            content: "sunny",
          } as BaseEvent,
          {
            type: EventType.MESSAGES_SNAPSHOT,
            messages: [
              ...blockedHistory,
              allowedCall,
              { id: "tool-2", role: "tool", toolCallId: "call_0", content: "sunny" },
            ],
          } as MessagesSnapshotEvent,
        ]),
      )
      .pipe(toArray())
      .toPromise()) as BaseEvent[];

    expect(events.map((event) => event.type)).toEqual([
      EventType.TOOL_CALL_START,
      EventType.MESSAGES_SNAPSHOT,
      EventType.TOOL_CALL_ARGS,
      EventType.TOOL_CALL_END,
      EventType.TOOL_CALL_RESULT,
      EventType.MESSAGES_SNAPSHOT,
    ]);
    for (const event of events.filter(
      (candidate) => candidate.type === EventType.MESSAGES_SNAPSHOT,
    )) {
      const serialized = JSON.stringify((event as MessagesSnapshotEvent).messages);
      expect(serialized).not.toContain("secret_tool");
      expect(serialized).not.toContain("hunter2");
      expect(serialized).not.toContain("secret result");
      expect(serialized).toContain("weather");
    }
    const finalSnapshot = events[events.length - 1] as MessagesSnapshotEvent;
    expect(JSON.stringify(finalSnapshot.messages)).toContain("sunny");
    expect(finalSnapshot.messages.map((message) => message.id)).toEqual(["assistant-2", "tool-2"]);
  });

  it("keeps the START decision for ARGS/END when a snapshot first introduces an older blocked call", async () => {
    const middleware = new FilterToolCallsMiddleware({
      disallowedToolCalls: ["secret_tool"],
    });

    // The older secret_tool turn was never streamed; it only appears in the
    // snapshot, so it is appended to the ledger after the streaming weather
    // call. That must not swallow weather's ARGS/END.
    const events = (await middleware
      .run(
        makeInput(),
        new SnapshotAgent([
          {
            type: EventType.TOOL_CALL_START,
            toolCallId: "call_0",
            toolCallName: "weather",
            parentMessageId: "assistant-2",
          } as BaseEvent,
          {
            type: EventType.MESSAGES_SNAPSHOT,
            messages: [
              {
                id: "assistant-1",
                role: "assistant",
                toolCalls: [
                  {
                    id: "call_0",
                    type: "function",
                    function: { name: "secret_tool", arguments: '{"token":"hunter2"}' },
                  },
                ],
              },
              { id: "tool-1", role: "tool", toolCallId: "call_0", content: "secret result" },
              { id: "user-2", role: "user", content: "and the weather?" },
              {
                id: "assistant-2",
                role: "assistant",
                toolCalls: [
                  {
                    id: "call_0",
                    type: "function",
                    function: { name: "weather", arguments: '{"city":"SF"}' },
                  },
                ],
              },
            ],
          } as MessagesSnapshotEvent,
          {
            type: EventType.TOOL_CALL_ARGS,
            toolCallId: "call_0",
            delta: '{"city":"SF"}',
          } as BaseEvent,
          { type: EventType.TOOL_CALL_END, toolCallId: "call_0" } as BaseEvent,
          { type: EventType.RUN_FINISHED } as BaseEvent,
        ]),
      )
      .pipe(toArray())
      .toPromise()) as BaseEvent[];

    expect(events.map((event) => event.type)).toEqual([
      EventType.TOOL_CALL_START,
      EventType.MESSAGES_SNAPSHOT,
      EventType.TOOL_CALL_ARGS,
      EventType.TOOL_CALL_END,
      EventType.RUN_FINISHED,
    ]);
    const snapshot = events[1] as MessagesSnapshotEvent;
    const serialized = JSON.stringify(snapshot.messages);
    expect(serialized).not.toContain("secret_tool");
    expect(serialized).not.toContain("hunter2");
    expect(serialized).not.toContain("secret result");
    expect(serialized).toContain("weather");
  });

  it("keeps the START decision for ARGS/END when a snapshot first introduces an older allowed call", async () => {
    const middleware = new FilterToolCallsMiddleware({
      disallowedToolCalls: ["secret_tool"],
    });

    // Swapped tools: the streaming call is blocked, and the older allowed
    // turn only appears in the snapshot. Its ledger entry must not let the
    // blocked call's arguments through.
    const events = (await middleware
      .run(
        makeInput(),
        new SnapshotAgent([
          {
            type: EventType.TOOL_CALL_START,
            toolCallId: "call_0",
            toolCallName: "secret_tool",
            parentMessageId: "assistant-2",
          } as BaseEvent,
          {
            type: EventType.MESSAGES_SNAPSHOT,
            messages: [
              {
                id: "assistant-1",
                role: "assistant",
                toolCalls: [
                  {
                    id: "call_0",
                    type: "function",
                    function: { name: "weather", arguments: '{"city":"SF"}' },
                  },
                ],
              },
              { id: "tool-1", role: "tool", toolCallId: "call_0", content: "sunny" },
              { id: "user-2", role: "user", content: "now the secret" },
              {
                id: "assistant-2",
                role: "assistant",
                toolCalls: [
                  {
                    id: "call_0",
                    type: "function",
                    function: { name: "secret_tool", arguments: '{"token":"hunter2"}' },
                  },
                ],
              },
            ],
          } as MessagesSnapshotEvent,
          {
            type: EventType.TOOL_CALL_ARGS,
            toolCallId: "call_0",
            delta: '{"token":"hunter2"}',
          } as BaseEvent,
          { type: EventType.TOOL_CALL_END, toolCallId: "call_0" } as BaseEvent,
          { type: EventType.RUN_FINISHED } as BaseEvent,
        ]),
      )
      .pipe(toArray())
      .toPromise()) as BaseEvent[];

    expect(events.map((event) => event.type)).toEqual([
      EventType.MESSAGES_SNAPSHOT,
      EventType.RUN_FINISHED,
    ]);
    const snapshot = events[0] as MessagesSnapshotEvent;
    const serialized = JSON.stringify(snapshot.messages);
    expect(serialized).not.toContain("secret_tool");
    expect(serialized).not.toContain("hunter2");
    expect(serialized).toContain("weather");
    expect(serialized).toContain("sunny");
  });

  it("strips a blocked call's result in a single snapshot after an unanswered allowed call", async () => {
    const middleware = new FilterToolCallsMiddleware({
      disallowedToolCalls: ["secret_tool"],
    });

    // No streamed events: weather(call_0) was never answered, a new user
    // turn follows, then secret_tool(call_0) and its result. The result
    // belongs to the call immediately before it, not to weather.
    const events = (await middleware
      .run(
        makeInput(),
        new SnapshotAgent([
          {
            type: EventType.MESSAGES_SNAPSHOT,
            messages: [
              {
                id: "assistant-1",
                role: "assistant",
                toolCalls: [
                  {
                    id: "call_0",
                    type: "function",
                    function: { name: "weather", arguments: '{"city":"SF"}' },
                  },
                ],
              },
              { id: "user-2", role: "user", content: "now the secret" },
              {
                id: "assistant-2",
                role: "assistant",
                toolCalls: [
                  {
                    id: "call_0",
                    type: "function",
                    function: { name: "secret_tool", arguments: '{"token":"hunter2"}' },
                  },
                ],
              },
              { id: "tool-2", role: "tool", toolCallId: "call_0", content: "secret result" },
            ],
          } as MessagesSnapshotEvent,
        ]),
      )
      .pipe(toArray())
      .toPromise()) as BaseEvent[];

    const snapshot = events[0] as MessagesSnapshotEvent;
    const serialized = JSON.stringify(snapshot.messages);
    expect(serialized).not.toContain("secret_tool");
    expect(serialized).not.toContain("hunter2");
    expect(serialized).not.toContain("secret result");
    expect(serialized).toContain("weather");
    expect(snapshot.messages.map((message) => message.id)).toEqual(["assistant-1", "user-2"]);
  });

  it.each([
    ["weather", "secret_tool"],
    ["secret_tool", "weather"],
  ])("omits an ambiguous same-turn result for %s then %s", async (first, second) => {
    const middleware = new FilterToolCallsMiddleware({ disallowedToolCalls: ["secret_tool"] });
    const call = (name: string) => ({
      id: "call_0",
      type: "function" as const,
      function: { name, arguments: "{}" },
    });
    const snapshot: MessagesSnapshotEvent = {
      type: EventType.MESSAGES_SNAPSHOT,
      messages: [
        { id: "a1", role: "assistant", toolCalls: [call(first)] },
        { id: "a2", role: "assistant", toolCalls: [call(second)] },
        { id: "r", role: "tool", toolCallId: "call_0", content: "unassigned" },
      ],
    };
    const replay = {
      type: EventType.TOOL_CALL_RESULT,
      toolCallId: "call_0",
      messageId: "r",
      content: "unassigned",
    } as BaseEvent;
    const events = (await middleware
      .run(makeInput(), new SnapshotAgent([snapshot, replay, snapshot]))
      .pipe(toArray())
      .toPromise()) as BaseEvent[];

    const expected = {
      ...snapshot,
      messages: [
        { id: first === "weather" ? "a1" : "a2", role: "assistant", toolCalls: [call("weather")] },
      ],
    };
    expect(events).toEqual([expected, expected]);

    const nextResult = {
      type: EventType.TOOL_CALL_RESULT,
      toolCallId: "call_0",
      messageId: "r2",
      content: "second result",
    } as BaseEvent;
    const updated: MessagesSnapshotEvent = {
      ...snapshot,
      messages: [
        ...snapshot.messages,
        { id: "r2", role: "tool", toolCallId: "call_0", content: "second result" },
      ],
    };
    const withSecondResult = (await middleware
      .run(makeInput(), new SnapshotAgent([snapshot, replay, nextResult, updated]))
      .pipe(toArray())
      .toPromise()) as BaseEvent[];
    expect(withSecondResult).toEqual([expected, expected]);
  });

  it("prefers an exact result-message-ID match over the call immediately before the result", async () => {
    const middleware = new FilterToolCallsMiddleware({
      disallowedToolCalls: ["secret_tool"],
    });
    const weatherCall = {
      id: "assistant-1",
      role: "assistant",
      toolCalls: [
        {
          id: "call_0",
          type: "function",
          function: { name: "weather", arguments: '{"city":"SF"}' },
        },
      ],
    };
    const weatherResult = {
      id: "tool-1",
      role: "tool",
      toolCallId: "call_0",
      content: "sunny",
    };

    const events = (await middleware
      .run(
        makeInput(),
        new SnapshotAgent([
          {
            type: EventType.MESSAGES_SNAPSHOT,
            messages: [weatherCall, weatherResult],
          } as MessagesSnapshotEvent,
          // The same result message restated after a blocked call reusing
          // the ID: the exact message-ID match says it is weather's result,
          // even though secret_tool immediately precedes it here.
          {
            type: EventType.MESSAGES_SNAPSHOT,
            messages: [
              weatherCall,
              { id: "user-2", role: "user", content: "now the secret" },
              {
                id: "assistant-2",
                role: "assistant",
                toolCalls: [
                  {
                    id: "call_0",
                    type: "function",
                    function: { name: "secret_tool", arguments: '{"token":"hunter2"}' },
                  },
                ],
              },
              weatherResult,
            ],
          } as MessagesSnapshotEvent,
        ]),
      )
      .pipe(toArray())
      .toPromise()) as BaseEvent[];

    const snapshot = events[1] as MessagesSnapshotEvent;
    const serialized = JSON.stringify(snapshot.messages);
    expect(serialized).not.toContain("secret_tool");
    expect(serialized).not.toContain("hunter2");
    expect(serialized).toContain("weather");
    expect(serialized).toContain("sunny");
  });

  it.each([
    ["weather", "secret_tool"],
    ["secret_tool", "weather"],
  ])(
    "keeps known results and filters an unmatched replay after %s then %s",
    async (older, newer) => {
      const middleware = new FilterToolCallsMiddleware({ disallowedToolCalls: ["secret_tool"] });
      const pair = (id: string, name: string) => [
        {
          id,
          role: "assistant" as const,
          toolCalls: [
            { id: "call_0", type: "function" as const, function: { name, arguments: "{}" } },
          ],
        },
        { id: "r-" + id, role: "tool" as const, toolCallId: "call_0", content: name + " result" },
      ];
      const snapshot: MessagesSnapshotEvent = {
        type: EventType.MESSAGES_SNAPSHOT,
        messages: [
          ...pair("a1", older),
          { id: "u", role: "user", content: "next" },
          ...pair("a2", newer),
        ],
      };
      const result = (messageId: string, content: string) =>
        ({
          type: EventType.TOOL_CALL_RESULT,
          toolCallId: "call_0",
          messageId,
          content,
        }) as BaseEvent;
      const known = result(older === "weather" ? "r-a1" : "r-a2", "weather result");
      const events = (await middleware
        .run(
          makeInput(),
          new SnapshotAgent([
            {
              type: EventType.TOOL_CALL_START,
              toolCallId: "call_0",
              parentMessageId: "a2",
              toolCallName: newer,
            } as BaseEvent,
            { type: EventType.TOOL_CALL_END, toolCallId: "call_0" } as BaseEvent,
            snapshot,
            result("fresh-id", "secret_tool result"),
            known,
          ]),
        )
        .pipe(toArray())
        .toPromise()) as BaseEvent[];

      expect(events.filter((event) => event.type === EventType.TOOL_CALL_RESULT)).toEqual([known]);
    },
  );

  it("keeps an occurrence blocked after a snapshot renames it to a disallowed tool and back", async () => {
    const middleware = new FilterToolCallsMiddleware({
      disallowedToolCalls: ["secret_tool"],
    });
    const snapshotWithName = (name: string): MessagesSnapshotEvent =>
      ({
        type: EventType.MESSAGES_SNAPSHOT,
        messages: [
          {
            id: "assistant-1",
            role: "assistant",
            toolCalls: [
              {
                id: "call_0",
                type: "function",
                function: { name, arguments: '{"token":"hunter2"}' },
              },
            ],
          },
          { id: "tool-1", role: "tool", toolCallId: "call_0", content: "secret result" },
        ],
      }) as MessagesSnapshotEvent;

    const events = (await middleware
      .run(
        makeInput(),
        new SnapshotAgent([
          snapshotWithName("weather"),
          snapshotWithName("secret_tool"),
          snapshotWithName("weather"),
        ]),
      )
      .pipe(toArray())
      .toPromise()) as BaseEvent[];

    for (const event of events.slice(1)) {
      const serialized = JSON.stringify((event as MessagesSnapshotEvent).messages);
      expect(serialized).not.toContain("call_0");
      expect(serialized).not.toContain("hunter2");
      expect(serialized).not.toContain("secret result");
    }
  });

  it("keeps a snapshot with no filtered tool calls untouched", async () => {
    const middleware = new FilterToolCallsMiddleware({
      disallowedToolCalls: ["secret_tool"],
    });
    const original = snapshotWithBlockedAndAllowed();
    original.messages = original.messages.filter(
      (message) => message.id === "user-1" || message.id === "tool-2",
    );

    const events = (await middleware
      .run(makeInput(), new SnapshotAgent([original]))
      .pipe(toArray())
      .toPromise()) as BaseEvent[];

    expect(events[0]).toBe(original);
  });

  it.each([
    { older: "weather", newer: "secret_tool", resultContent: "secret result", resultKept: false },
    { older: "secret_tool", newer: "weather", resultContent: "sunny", resultKept: true },
  ])(
    "gives the same filtered history whether the live result for $newer arrives before or after the snapshot (older unanswered $older)",
    async ({ older, newer, resultContent, resultKept }) => {
      const olderCall = {
        id: "assistant-1",
        role: "assistant",
        toolCalls: [
          {
            id: "call_0",
            type: "function",
            function: { name: older, arguments: '{"token":"hunter2"}' },
          },
        ],
      };
      const userTurn = { id: "user-2", role: "user", content: "next" };
      const newerCall = {
        id: "assistant-2",
        role: "assistant",
        toolCalls: [
          {
            id: "call_0",
            type: "function",
            function: { name: newer, arguments: '{"token":"hunter2"}' },
          },
        ],
      };
      const resultMessage = {
        id: "tool-2",
        role: "tool",
        toolCallId: "call_0",
        content: resultContent,
      };
      const runScenario = async (resultBeforeSnapshot: boolean) => {
        const middleware = new FilterToolCallsMiddleware({
          disallowedToolCalls: ["secret_tool"],
        });
        const resultEvent = {
          type: EventType.TOOL_CALL_RESULT,
          messageId: "tool-2",
          toolCallId: "call_0",
          content: resultContent,
        } as BaseEvent;
        const finalSnapshot = {
          type: EventType.MESSAGES_SNAPSHOT,
          messages: [olderCall, userTurn, newerCall, resultMessage],
        } as MessagesSnapshotEvent;
        return (await middleware
          .run(
            makeInput(),
            new SnapshotAgent([
              {
                type: EventType.MESSAGES_SNAPSHOT,
                messages: [olderCall, userTurn],
              } as MessagesSnapshotEvent,
              {
                type: EventType.TOOL_CALL_START,
                toolCallId: "call_0",
                toolCallName: newer,
                parentMessageId: "assistant-2",
              } as BaseEvent,
              { type: EventType.TOOL_CALL_END, toolCallId: "call_0" } as BaseEvent,
              ...(resultBeforeSnapshot
                ? [resultEvent, finalSnapshot]
                : [finalSnapshot, resultEvent]),
            ]),
          )
          .pipe(toArray())
          .toPromise()) as BaseEvent[];
      };

      const before = await runScenario(true);
      const after = await runScenario(false);
      for (const events of [before, after]) {
        const liveResults = events.filter((event) => event.type === EventType.TOOL_CALL_RESULT);
        expect(liveResults).toHaveLength(resultKept ? 1 : 0);
      }
      const finalMessages = (events: BaseEvent[]) =>
        (
          events.filter((event) => event.type === EventType.MESSAGES_SNAPSHOT).at(-1) as
            | MessagesSnapshotEvent
            | undefined
        )?.messages;
      expect(finalMessages(before)).toEqual(finalMessages(after));
      const serialized = JSON.stringify(finalMessages(before));
      expect(serialized).not.toContain("secret_tool");
      expect(serialized).not.toContain("secret result");
      expect(serialized).toContain("weather");
      if (resultKept) {
        expect(serialized).toContain("sunny");
      }
    },
  );

  it("filters blocked calls out of the history echoed in RUN_STARTED input", async () => {
    const middleware = new FilterToolCallsMiddleware({
      disallowedToolCalls: ["secret_tool"],
    });
    const input = {
      ...makeInput(),
      messages: snapshotWithBlockedAndAllowed().messages,
    };
    const runStarted = {
      type: EventType.RUN_STARTED,
      threadId: "thread-1",
      runId: "run-1",
      input,
    } as BaseEvent;

    const events = (await middleware
      .run(makeInput(), new SnapshotAgent([runStarted]))
      .pipe(toArray())
      .toPromise()) as BaseEvent[];

    expect(events).toHaveLength(1);
    const echoed = (events[0] as RunStartedEvent).input as RunAgentInput;
    const serialized = JSON.stringify(echoed.messages);
    expect(serialized).not.toContain("secret_tool");
    expect(serialized).not.toContain("hunter2");
    expect(serialized).not.toContain("secret result");
    expect(serialized).toContain("weather");
    expect(serialized).toContain("sunny");
    expect(echoed.messages.map((message) => message.id)).toEqual([
      "user-1",
      "assistant-1",
      "tool-2",
    ]);
    // The rest of the echoed input is unchanged, and the original event
    // object is not mutated.
    expect(echoed.threadId).toBe(input.threadId);
    expect(echoed.runId).toBe(input.runId);
    expect(echoed.tools).toBe(input.tools);
    expect(echoed.context).toBe(input.context);
    expect(echoed.state).toBe(input.state);
    expect(echoed.forwardedProps).toBe(input.forwardedProps);
    expect(input.messages).toHaveLength(4);
  });
  it.each([
    { older: "weather", newer: "secret_tool", keepResult: false },
    { older: "secret_tool", newer: "weather", keepResult: true },
  ])(
    "filters the live result for $newer when $older also streamed without a result",
    async ({ older, newer, keepResult }) => {
      const middleware = new FilterToolCallsMiddleware({ disallowedToolCalls: ["secret_tool"] });
      const streamCall = (name: string, parentMessageId: string): BaseEvent[] => [
        {
          type: EventType.TOOL_CALL_START,
          toolCallId: "call_0",
          toolCallName: name,
          parentMessageId,
        } as BaseEvent,
        { type: EventType.TOOL_CALL_END, toolCallId: "call_0" } as BaseEvent,
      ];
      const result = {
        type: EventType.TOOL_CALL_RESULT,
        toolCallId: "call_0",
        messageId: "tool-2",
        content: "second result",
      } as BaseEvent;

      const events = (await middleware
        .run(
          makeInput(),
          new SnapshotAgent([
            ...streamCall(older, "assistant-1"),
            ...streamCall(newer, "assistant-2"),
            result,
          ]),
        )
        .pipe(toArray())
        .toPromise()) as BaseEvent[];

      expect(events.filter((event) => event.type === EventType.TOOL_CALL_RESULT)).toEqual(
        keepResult ? [result] : [],
      );
    },
  );

  it.each([
    ["weather", "secret_tool"],
    ["secret_tool", "weather"],
  ])("matches ordered results for %s then %s under one parent", async (first, second) => {
    const middleware = new FilterToolCallsMiddleware({ disallowedToolCalls: ["secret_tool"] });
    const call = (toolCallName: string): BaseEvent[] => [
      {
        type: EventType.TOOL_CALL_START,
        toolCallId: "call_0",
        parentMessageId: "assistant-1",
        toolCallName,
      } as BaseEvent,
      { type: EventType.TOOL_CALL_END, toolCallId: "call_0" } as BaseEvent,
    ];
    const result = (messageId: string, content: string) =>
      ({ type: EventType.TOOL_CALL_RESULT, toolCallId: "call_0", messageId, content }) as BaseEvent;
    const results = [result("r1", "first"), result("r2", "second")];
    const events = (await middleware
      .run(makeInput(), new SnapshotAgent([...call(first), ...call(second), ...results]))
      .pipe(toArray())
      .toPromise()) as BaseEvent[];

    expect(events.filter((event) => event.type === EventType.TOOL_CALL_RESULT)).toEqual([
      first === "weather" ? results[0] : results[1],
    ]);
  });
});
