import { AbstractAgent } from "@/agent";
import { FilterToolCallsMiddleware } from "@/middleware/filter-tool-calls";
import { BaseEvent, EventType, MessagesSnapshotEvent, RunAgentInput } from "@ag-ui/core";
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
});
