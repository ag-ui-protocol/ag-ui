import { EventType } from "@ag-ui/client";
import type { Message } from "@ag-ui/client";
import { Role, TaskState } from "@a2a-js/sdk";
import {
  convertAGUIMessagesToA2A,
  convertA2AEventToAGUIEvents,
  sendMessageToA2AAgentTool,
} from "../utils";
import type { A2AStreamEvent } from "../types";

const createMessage = (message: Partial<Message>): Message => message as Message;

describe("convertAGUIMessagesToA2A", () => {
  it("converts AG-UI messages into A2A v1.0 format while skipping system messages", () => {
    const systemMessage = createMessage({
      id: "sys-1",
      role: "system",
      content: "Follow project guidelines",
    });

    const userMessage = createMessage({
      id: "user-1",
      role: "user",
      content: [
        {
          type: "text",
          text: "Draft a project plan",
        },
      ],
    });

    const assistantMessage = createMessage({
      id: "assistant-1",
      role: "assistant",
      content: "Sure, preparing a plan",
      toolCalls: [
        {
          id: "tool-call-1",
          type: "function",
          function: {
            name: "lookupRequirements",
            arguments: JSON.stringify({ id: 123 }),
          },
        },
      ],
    });

    const toolMessage = createMessage({
      id: "tool-1",
      role: "tool",
      toolCallId: "tool-call-1",
      content: JSON.stringify({ status: "ok" }),
    });

    const converted = convertAGUIMessagesToA2A([
      systemMessage,
      userMessage,
      assistantMessage,
      toolMessage,
    ]);

    expect(converted.contextId).toBeUndefined();
    expect(converted.history).toHaveLength(3);

    const assistantEntry = converted.history.find(
      (entry) => entry.role === Role.ROLE_AGENT,
    );
    expect(assistantEntry?.parts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          content: { $case: "text", value: "Sure, preparing a plan" },
        }),
        expect.objectContaining({
          content: expect.objectContaining({ $case: "data" }),
        }),
      ]),
    );

    const toolEntry = converted.history.find((entry) =>
      entry.parts.some(
        (part) =>
          part.content?.$case === "data" &&
          part.content.value?.type === "tool-result",
      ),
    );
    expect(toolEntry?.parts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          content: {
            $case: "data",
            value: expect.objectContaining({ type: "tool-result" }),
          },
        }),
      ]),
    );

    expect(converted.latestUserMessage?.role).toBe(Role.ROLE_USER);
    expect(
      converted.history.some((msg) =>
        (msg.parts ?? []).some(
          (part) =>
            part.content?.$case === "text" &&
            part.content.value.includes("Follow project guidelines"),
        ),
      ),
    ).toBe(false);
  });
});

describe("convertAGUIMessagesToA2A with 1.0 media and legacy binary parts", () => {
  it("sends inline media as raw bytes and linked media as a URL part", () => {
    const converted = convertAGUIMessagesToA2A([
      createMessage({
        id: "user-1",
        role: "user",
        content: [
          { type: "text", text: "Review these" },
          {
            type: "image",
            source: { type: "data", value: "aGVsbG8=", mimeType: "image/png" },
          },
          {
            type: "document",
            source: {
              type: "url",
              value: "https://example.com/plan.pdf",
              mimeType: "application/pdf",
            },
          },
        ],
      }),
    ]);

    const parts = converted.latestUserMessage?.parts ?? [];
    expect(parts).toHaveLength(3);
    expect(parts[0]).toEqual({
      content: { $case: "text", value: "Review these" },
      filename: "",
      mediaType: "text/plain",
      metadata: undefined,
    });
    expect(parts[1]).toEqual({
      content: { $case: "raw", value: expect.any(Uint8Array) },
      filename: "",
      mediaType: "image/png",
      metadata: undefined,
    });
    expect(
      Array.from(
        (parts[1].content as { $case: "raw"; value: Uint8Array }).value,
      ),
    ).toEqual(Array.from(new TextEncoder().encode("hello")));
    expect(parts[2]).toEqual({
      content: { $case: "url", value: "https://example.com/plan.pdf" },
      filename: "",
      mediaType: "application/pdf",
      metadata: undefined,
    });
  });

  it("preserves filename and mediaType on legacy binary parts", () => {
    const converted = convertAGUIMessagesToA2A([
      createMessage({
        id: "user-1",
        role: "user",
        content: [
          {
            type: "binary",
            mimeType: "image/png",
            filename: "photo.png",
            url: "https://example.com/photo.png",
          },
          {
            type: "binary",
            mimeType: "text/plain",
            filename: "hello.txt",
            data: "aGVsbG8=",
          },
        ] as any,
      }),
    ]);

    const parts = converted.latestUserMessage?.parts ?? [];
    expect(parts).toHaveLength(2);
    expect(parts[0]).toEqual({
      content: { $case: "url", value: "https://example.com/photo.png" },
      filename: "photo.png",
      mediaType: "image/png",
      metadata: undefined,
    });
    expect(parts[1]).toEqual({
      content: { $case: "raw", value: expect.any(Uint8Array) },
      filename: "hello.txt",
      mediaType: "text/plain",
      metadata: undefined,
    });
    expect(
      Array.from(
        (parts[1].content as { $case: "raw"; value: Uint8Array }).value,
      ),
    ).toEqual(Array.from(new TextEncoder().encode("hello")));
  });

  it("drops a provider file source with a warning", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const converted = convertAGUIMessagesToA2A([
        createMessage({
          id: "user-1",
          role: "user",
          content: [
            { type: "text", text: "Listen to this" },
            {
              type: "audio",
              source: { type: "file", value: "file-123", provider: "openai" },
            },
          ],
        }),
      ]);

      expect(converted.latestUserMessage?.parts).toEqual([
        {
          content: { $case: "text", value: "Listen to this" },
          filename: "",
          mediaType: "text/plain",
          metadata: undefined,
        },
      ]);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("Dropping audio content"),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("throws a clear error when converting inline data media without globalThis.Buffer", () => {
    vi.stubGlobal("Buffer", undefined);
    try {
      expect(() =>
        convertAGUIMessagesToA2A([
          createMessage({
            id: "user-1",
            role: "user",
            content: [
              {
                type: "image",
                source: {
                  type: "data",
                  value: "aGVsbG8=",
                  mimeType: "image/png",
                },
              },
            ],
          }),
        ]),
      ).toThrow(/globalThis\.Buffer/);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("convertA2AEventToAGUIEvents", () => {
  it("produces AG-UI text chunks from A2A v1.0 messages", () => {
    const a2aEvent: A2AStreamEvent = {
      payload: {
        $case: "message",
        value: {
          messageId: "remote-1",
          contextId: "",
          taskId: "",
          role: Role.ROLE_AGENT,
          parts: [
            {
              content: { $case: "text", value: "Hello from A2A" },
              filename: "",
              mediaType: "text/plain",
              metadata: undefined,
            },
          ],
          metadata: undefined,
          extensions: [],
          referenceTaskIds: [],
        },
      },
    };

    const map = new Map<string, string>();
    const events = convertA2AEventToAGUIEvents(a2aEvent, {
      messageIdMap: map,
    });

    expect(events).toHaveLength(1);
    expect(events[0]).toEqual(
      expect.objectContaining({
        type: EventType.TEXT_MESSAGE_CHUNK,
        delta: "Hello from A2A",
      }),
    );

    expect(map.size).toBe(1);
  });

  it("maps tool-call and tool-result data parts to tool events", () => {
    const a2aEvent: A2AStreamEvent = {
      payload: {
        $case: "message",
        value: {
          messageId: "remote-call",
          contextId: "",
          taskId: "",
          role: Role.ROLE_AGENT,
          parts: [
            {
              content: {
                $case: "data",
                value: {
                  type: "tool-call",
                  id: "tool-123",
                  name: "lookup",
                  arguments: { query: "hi" },
                },
              },
              filename: "",
              mediaType: "application/json",
              metadata: undefined,
            },
            {
              content: {
                $case: "data",
                value: {
                  type: "tool-result",
                  toolCallId: "tool-123",
                  payload: { ok: true },
                },
              },
              filename: "",
              mediaType: "application/json",
              metadata: undefined,
            },
          ],
          metadata: undefined,
          extensions: [],
          referenceTaskIds: [],
        },
      },
    };

    const events = convertA2AEventToAGUIEvents(a2aEvent, {
      messageIdMap: new Map(),
    });

    expect(events).toEqual([
      expect.objectContaining({
        type: EventType.TOOL_CALL_START,
        toolCallId: "tool-123",
      }),
      expect.objectContaining({
        type: EventType.TOOL_CALL_ARGS,
        toolCallId: "tool-123",
      }),
      expect.objectContaining({
        type: EventType.TOOL_CALL_RESULT,
        toolCallId: "tool-123",
      }),
      expect.objectContaining({
        type: EventType.TOOL_CALL_END,
        toolCallId: "tool-123",
      }),
    ]);
  });

  it("maps standalone tool-result payloads to ToolCallResult events", () => {
    const a2aEvent: A2AStreamEvent = {
      payload: {
        $case: "message",
        value: {
          messageId: "remote-2",
          contextId: "",
          taskId: "",
          role: Role.ROLE_AGENT,
          parts: [
            {
              content: {
                $case: "data",
                value: {
                  type: "tool-result",
                  toolCallId: "call-1",
                  payload: { ok: true },
                },
              },
              filename: "",
              mediaType: "application/json",
              metadata: undefined,
            },
          ],
          metadata: undefined,
          extensions: [],
          referenceTaskIds: [],
        },
      },
    };

    const events = convertA2AEventToAGUIEvents(a2aEvent, {
      messageIdMap: new Map(),
    });

    expect(events).toHaveLength(1);
    expect(events[0]).toEqual(
      expect.objectContaining({
        type: EventType.TOOL_CALL_RESULT,
        toolCallId: "call-1",
      }),
    );
  });

  it("maps A2UI surface operations in data parts to activity events", () => {
    const seen = new Set<string>();
    const a2aEvent: A2AStreamEvent = {
      payload: {
        $case: "message",
        value: {
          messageId: "remote-ui",
          contextId: "",
          taskId: "",
          role: Role.ROLE_AGENT,
          parts: [
            {
              content: {
                $case: "data",
                value: {
                  beginRendering: { surfaceId: "surface-1", root: "card-1" },
                },
              },
              filename: "",
              mediaType: "application/json+a2ui",
              metadata: undefined,
            },
          ],
          metadata: undefined,
          extensions: [],
          referenceTaskIds: [],
        },
      },
    };

    const events = convertA2AEventToAGUIEvents(a2aEvent, {
      messageIdMap: new Map(),
      surfaceTracker: {
        has: (id) => seen.has(id),
        add: (id) => void seen.add(id),
      },
    });

    expect(events).toEqual([
      expect.objectContaining({
        type: EventType.ACTIVITY_SNAPSHOT,
        messageId: "surface-1",
        activityType: "a2ui-surface",
      }),
      expect.objectContaining({
        type: EventType.ACTIVITY_DELTA,
        messageId: "surface-1",
        activityType: "a2ui-surface",
      }),
    ]);
  });

  it("ignores status updates without a message and converts status updates with a message", () => {
    const emptyStatusEvent: A2AStreamEvent = {
      payload: {
        $case: "statusUpdate",
        value: {
          contextId: "ctx",
          taskId: "task-1",
          status: {
            state: TaskState.TASK_STATE_WORKING,
            message: undefined,
            timestamp: undefined,
          },
          metadata: undefined,
        },
      },
    };

    expect(
      convertA2AEventToAGUIEvents(emptyStatusEvent, {
        messageIdMap: new Map(),
      }),
    ).toHaveLength(0);

    const messageIdMap = new Map<string, string>();
    const workingStatus: A2AStreamEvent = {
      payload: {
        $case: "statusUpdate",
        value: {
          contextId: "ctx",
          taskId: "task-1",
          status: {
            state: TaskState.TASK_STATE_WORKING,
            message: {
              messageId: "status-msg-1",
              contextId: "ctx",
              taskId: "task-1",
              role: Role.ROLE_AGENT,
              parts: [
                {
                  content: { $case: "text", value: "Working..." },
                  filename: "",
                  mediaType: "text/plain",
                  metadata: undefined,
                },
              ],
              metadata: undefined,
              extensions: [],
              referenceTaskIds: [],
            },
            timestamp: undefined,
          },
          metadata: undefined,
        },
      },
    };

    const statusEvents = convertA2AEventToAGUIEvents(workingStatus, {
      messageIdMap,
    });
    expect(statusEvents).toEqual([
      expect.objectContaining({
        type: EventType.TEXT_MESSAGE_CHUNK,
        delta: "Working...",
      }),
    ]);
    expect(messageIdMap.has("task-1:status")).toBe(true);
  });

  it("maps task and artifactUpdate stream responses to standard v1.0 JSON RAW events", () => {
    const taskEvent: A2AStreamEvent = {
      payload: {
        $case: "task",
        value: {
          id: "task-1",
          contextId: "ctx-1",
          status: {
            state: TaskState.TASK_STATE_COMPLETED,
            message: undefined,
            timestamp: undefined,
          },
          artifacts: [],
          history: [],
          metadata: undefined,
        },
      },
    };

    const events = convertA2AEventToAGUIEvents(taskEvent, {
      messageIdMap: new Map(),
    });
    expect(events).toEqual([
      expect.objectContaining({
        type: EventType.RAW,
        source: "a2a",
        event: {
          task: {
            id: "task-1",
            contextId: "ctx-1",
            status: { state: "TASK_STATE_COMPLETED" },
          },
        },
      }),
    ]);

    const rawBytes = (
      globalThis as unknown as {
        Buffer: { from(input: string, encoding: string): Uint8Array };
      }
    ).Buffer.from("aGVsbG8=", "base64");
    const artifactEvent: A2AStreamEvent = {
      payload: {
        $case: "artifactUpdate",
        value: {
          taskId: "task-1",
          contextId: "ctx-1",
          append: false,
          lastChunk: true,
          metadata: undefined,
          artifact: {
            artifactId: "art-1",
            name: "preview.png",
            description: "",
            metadata: undefined,
            extensions: [],
            parts: [
              {
                content: { $case: "raw", value: rawBytes as any },
                filename: "preview.png",
                mediaType: "image/png",
                metadata: undefined,
              },
            ],
          },
        },
      },
    };

    const artifactEvents = convertA2AEventToAGUIEvents(artifactEvent, {
      messageIdMap: new Map(),
    });
    expect(artifactEvents).toEqual([
      expect.objectContaining({
        type: EventType.RAW,
        source: "a2a",
        event: {
          artifactUpdate: {
            taskId: "task-1",
            contextId: "ctx-1",
            lastChunk: true,
            artifact: {
              artifactId: "art-1",
              name: "preview.png",
              parts: [
                {
                  raw: "aGVsbG8=",
                  filename: "preview.png",
                  mediaType: "image/png",
                },
              ],
            },
          },
        },
      }),
    ]);
  });
});

describe("sendMessageToA2AAgentTool", () => {
  it("matches the expected schema", () => {
    expect(sendMessageToA2AAgentTool.name).toBe("send_message_to_a2a_agent");
    expect(sendMessageToA2AAgentTool.parameters.required).toContain("task");
  });
});
