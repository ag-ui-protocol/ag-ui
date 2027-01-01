import { describe, expect, it } from "vitest";
import { LangGraphAgent } from "../agent";

// A handled tool failure — a tool throws, ToolNode (handleToolErrors: true)
// turns the exception into an error ToolMessage — skips `on_tool_end`. LangChain
// fires `on_tool_error` instead and then the tool node's `on_chain_end`, which
// carries the error ToolMessage. The adapter used to stream TOOL_CALL_RESULT
// only from `on_tool_end`, so the failed call reached the client only inside the
// final MESSAGES_SNAPSHOT. These tests pin the fix against the callback shapes
// a real offline ToolNode emits (#3205, parity with the Python #3202 fix).
//
// Event shapes reproduced below were captured from a real StateGraph + ToolNode
// at @langchain/langgraph 1.2.2 / @langchain/core 1.1.40: neither `on_tool_error`
// nor the tool node's `on_chain_end` carries `parent_ids`, the error callback
// carries no `tool_call_id`, and `data.error` is a string. The one shared
// invocation identity is `metadata.langgraph_checkpoint_ns`.

function buildAgent() {
  const agent = new LangGraphAgent({
    graphId: "test-graph",
    deploymentUrl: "http://localhost:8000",
  });
  (agent as any).activeRun = {
    id: "run-1",
    threadId: "thread-1",
    hasFunctionStreaming: false,
    modelMadeToolCall: true,
  };
  (agent as any).messages = [];
  const events: any[] = [];
  (agent as any).dispatchEvent = (event: any) => {
    events.push(event);
    return true;
  };
  return { agent, events };
}

const NS = "tools:step-1";

function toolError(id = "call-1", ns = NS) {
  return {
    event: "on_tool_error",
    name: "get_weather",
    run_id: "lg-tool-1",
    metadata: { langgraph_node: "tools", langgraph_checkpoint_ns: ns },
    data: { input: { city: "Paris" }, error: "service unavailable" },
  };
}

function toolMessage(overrides: Record<string, unknown> = {}) {
  return {
    type: "tool",
    status: "error",
    tool_call_id: "call-1",
    name: "get_weather",
    content: "Error: service unavailable\n Please fix your mistakes.",
    ...overrides,
  };
}

function toolNodeEnd(messages: any[], ns = NS) {
  return {
    event: "on_chain_end",
    name: "tools",
    run_id: "lg-node-1",
    metadata: { langgraph_node: "tools", langgraph_checkpoint_ns: ns },
    data: { input: {}, output: { messages } },
  };
}

function toolEnd(output: any) {
  return {
    event: "on_tool_end",
    name: "get_weather",
    run_id: "lg-tool-1",
    metadata: { langgraph_node: "tools", langgraph_checkpoint_ns: NS },
    data: { input: { city: "Paris" }, output },
  };
}

function results(events: any[]) {
  return events.filter((event) => event.type === "TOOL_CALL_RESULT");
}

describe("handled tool failure streams a result", () => {
  it("emits one TOOL_CALL_RESULT carrying the ToolNode error message", () => {
    const { agent, events } = buildAgent();

    agent.handleSingleEvent(toolError());
    agent.handleSingleEvent(toolNodeEnd([toolMessage()]));

    const emitted = results(events);
    expect(emitted).toHaveLength(1);
    expect(emitted[0].toolCallId).toBe("call-1");
    expect(emitted[0].content).toBe(
      "Error: service unavailable\n Please fix your mistakes.",
    );
    // Announced and closed before the result, exactly like a successful call.
    expect(events.map((event) => event.type)).toEqual([
      "TOOL_CALL_START",
      "TOOL_CALL_ARGS",
      "TOOL_CALL_END",
      "TOOL_CALL_RESULT",
    ]);
    expect(events.every((event) => event.toolCallId === "call-1")).toBe(true);
    // The ARGS delta must be the tool arguments from on_tool_error — not the
    // node input state carried by the on_chain_end event.
    const argsEvent = events.find((event) => event.type === "TOOL_CALL_ARGS");
    expect(JSON.parse(argsEvent!.delta)).toEqual({ city: "Paris" });
  });

  it("does not take the ARGS payload from the node input state", () => {
    const { agent, events } = buildAgent();

    agent.handleSingleEvent(toolError());
    agent.handleSingleEvent({
      event: "on_chain_end",
      name: "tools",
      run_id: "lg-node-1",
      metadata: { langgraph_node: "tools", langgraph_checkpoint_ns: NS },
      data: {
        input: {
          messages: [
            {
              type: "ai",
              tool_calls: [
                { id: "call-1", name: "get_weather", args: { city: "Paris" } },
              ],
            },
          ],
        },
        output: { messages: [toolMessage()] },
      },
    });

    const argsEvent = events.find((event) => event.type === "TOOL_CALL_ARGS");
    expect(argsEvent!.delta).toBe('{"city":"Paris"}');
    expect(JSON.parse(argsEvent!.delta)).not.toHaveProperty("messages");
  });

  it("reads a Command-style node output that holds the error message", () => {
    const { agent, events } = buildAgent();

    agent.handleSingleEvent(toolError());
    agent.handleSingleEvent({
      event: "on_chain_end",
      name: "tools",
      run_id: "lg-node-1",
      metadata: { langgraph_node: "tools", langgraph_checkpoint_ns: NS },
      data: { input: {}, output: { update: { messages: [toolMessage()] } } },
    });

    expect(results(events)).toHaveLength(1);
    expect(results(events)[0].content).toContain("service unavailable");
  });

  it("streams only the failed sibling, not the success already streamed", () => {
    const { agent, events } = buildAgent();

    agent.handleSingleEvent(
      toolEnd({
        type: "tool",
        status: "success",
        tool_call_id: "call-ok",
        name: "get_weather",
        content: "Sunny in Paris",
      }),
    );
    agent.handleSingleEvent(toolError("call-fail"));
    // The node output repeats both messages: the success already streamed, the
    // failure only now available.
    agent.handleSingleEvent(
      toolNodeEnd([
        {
          type: "tool",
          status: "success",
          tool_call_id: "call-ok",
          name: "get_weather",
          content: "Sunny in Paris",
        },
        toolMessage({ tool_call_id: "call-fail" }),
      ]),
    );

    const emitted = results(events);
    expect(emitted.map((event) => event.toolCallId)).toEqual([
      "call-ok",
      "call-fail",
    ]);
    const failStart = events.filter(
      (event) =>
        event.type === "TOOL_CALL_START" && event.toolCallId === "call-fail",
    );
    expect(failStart).toHaveLength(1);
  });

  it("does not emit twice for a repeated on_chain_end of the same node", () => {
    const { agent, events } = buildAgent();

    agent.handleSingleEvent(toolError());
    agent.handleSingleEvent(toolNodeEnd([toolMessage()]));
    agent.handleSingleEvent(toolNodeEnd([toolMessage()]));

    expect(results(events)).toHaveLength(1);
  });

  it("emits nothing when the node never completes (interrupt / control flow)", () => {
    const { agent, events } = buildAgent();

    // A genuine interrupt fires on_tool_error but never the tool node's
    // on_chain_end, so no completed result exists.
    agent.handleSingleEvent(toolError("call-1", "tools:interrupted"));

    expect(results(events)).toHaveLength(0);
    expect(events).toHaveLength(0);
  });

  it("does not replay an old error message echoed by an unrelated on_chain_end", () => {
    const { agent, events } = buildAgent();

    // No on_tool_error was seen for this namespace, so the error message can
    // only be the root graph's echo of a previous turn's call.
    agent.handleSingleEvent(toolNodeEnd([toolMessage()], "tools:other-run"));

    expect(results(events)).toHaveLength(0);
  });

  it("keeps the successful-call path unchanged", () => {
    const { agent, events } = buildAgent();

    agent.handleSingleEvent(
      toolEnd({
        type: "tool",
        status: "success",
        tool_call_id: "call-1",
        name: "get_weather",
        content: "Sunny in Paris",
      }),
    );

    expect(results(events)).toHaveLength(1);
    expect(results(events)[0].content).toBe("Sunny in Paris");
  });
});
