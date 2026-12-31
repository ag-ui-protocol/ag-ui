import { describe, expect, it } from "vitest";
import { EventType } from "@ag-ui/client";
import type { BaseEvent } from "@ag-ui/client";
import { AIMessage, HumanMessageChunk } from "@langchain/core/messages";
import { LangChainAgent } from "../agent";
import type { LangChainResponse } from "../streaming";

/** Runs an agent whose chainFn returns `response`, without the lifecycle events. */
async function runWith(response: LangChainResponse): Promise<BaseEvent[]> {
  const agent = new LangChainAgent({ chainFn: () => response });
  const events: BaseEvent[] = [];
  await agent
    .run({
      threadId: "t1",
      runId: "r1",
      state: {},
      messages: [],
      tools: [],
      context: [],
      forwardedProps: {},
    })
    .forEach((event) => {
      events.push(event);
    });
  return events.slice(1, -1);
}

// The shape ChatAnthropic.invoke() returns for a reply that calls a tool.
const toolUse = {
  type: "tool_use",
  id: "call_1",
  name: "get_weather",
  input: { city: "Paris" },
};
const toolCall = { id: "call_1", name: "get_weather", args: { city: "Paris" } };

describe("complete messages whose content is an array of blocks", () => {
  it("emits the text blocks and the tool call", async () => {
    const events = await runWith(
      new AIMessage({
        content: [
          { type: "text", text: "Let me " },
          { type: "text", text: "check." },
          toolUse,
        ],
        tool_calls: [toolCall],
      }),
    );

    expect(events.map((event) => event.type)).toEqual([
      EventType.TEXT_MESSAGE_CHUNK,
      EventType.TOOL_CALL_START,
      EventType.TOOL_CALL_ARGS,
      EventType.TOOL_CALL_END,
    ]);
    expect(events[0]).toMatchObject({ delta: "Let me check." });
  });

  it("emits no text for a message that only calls a tool", async () => {
    const events = await runWith(
      new AIMessage({ content: [toolUse], tool_calls: [toolCall] }),
    );

    expect(events.map((event) => event.type)).toEqual([
      EventType.TOOL_CALL_START,
      EventType.TOOL_CALL_ARGS,
      EventType.TOOL_CALL_END,
    ]);
  });

  it("emits the text blocks of a single non-AI chunk", async () => {
    const events = await runWith(
      new HumanMessageChunk({ content: [{ type: "text", text: "Hello" }] }),
    );

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: EventType.TEXT_MESSAGE_CHUNK,
      delta: "Hello",
    });
  });
});
