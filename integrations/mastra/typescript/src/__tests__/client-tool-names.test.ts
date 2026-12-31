import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventType } from "@ag-ui/client";
import type { BaseEvent } from "@ag-ui/client";
import { Mastra } from "@mastra/core";
import { MastraClient } from "@mastra/client-js";
import { Agent } from "@mastra/core/agent";
import { createDurableAgent } from "@mastra/core/agent/durable";
import { MockMemory } from "@mastra/core/memory";
import { RequestContext } from "@mastra/core/request-context";
import { InMemoryStore } from "@mastra/core/storage";
import { MastraLanguageModelV2Mock } from "@mastra/core/test-utils/llm-mock";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { MastraAgent } from "../mastra";
import { FakeRemoteAgent, collectEvents, makeInput } from "./helpers";

// Mastra merges `clientTools` over the agent's own tools, so a client tool
// with the name of a server tool would take its place. The bridge leaves such
// a client tool out. Local runs here use a real @mastra/core Agent; only the
// model is a stand-in.

const SERVER_DESCRIPTION = "Looks the account up on the server";
const SERVER_RESULT = { tier: "standard" };
const USER_TURN = [{ id: "u1", role: "user", content: "Check my account" }];

function clientTool(name: string) {
  return {
    name,
    description: "Client tool",
    parameters: { type: "object", properties: {} },
  };
}

/** Calls `toolName` once, then answers with text once it has the result. */
function modelCalling(toolName: string, args: Record<string, unknown> = {}) {
  const calls: any[] = [];
  const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
  const model = new MastraLanguageModelV2Mock({
    doStream: async (options: any) => {
      calls.push(options);
      const answered = options.prompt.some((m: any) => m.role === "tool");
      const chunks = answered
        ? [
            { type: "text-start", id: "t" },
            { type: "text-delta", id: "t", delta: "Done." },
            { type: "text-end", id: "t" },
            { type: "finish", usage, finishReason: "stop" },
          ]
        : [
            {
              type: "tool-call",
              toolCallId: "tc-1",
              toolName,
              input: JSON.stringify(args),
            },
            { type: "finish", usage, finishReason: "tool-calls" },
          ];
      return {
        stream: new ReadableStream({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(chunk);
            controller.close();
          },
        }),
        request: { body: {} },
        response: undefined,
      } as any;
    },
  });
  return { model: model as any, calls };
}

function accountTool(requireApproval = false) {
  const execute = vi.fn(async () => SERVER_RESULT);
  const tool = createTool({
    id: "get_account",
    description: SERVER_DESCRIPTION,
    inputSchema: z.object({}),
    ...(requireApproval ? { requireApproval } : {}),
    execute,
  });
  return { tool, execute };
}

function bridge(agent: unknown) {
  return new MastraAgent({
    agentId: "account",
    agent: agent as any,
    resourceId: "resource-1",
  });
}

function resultOf(events: BaseEvent[], toolCallId = "tc-1") {
  const result = events.find(
    (e) =>
      e.type === EventType.TOOL_CALL_RESULT &&
      (e as any).toolCallId === toolCallId,
  ) as any;
  return result && JSON.parse(result.content);
}

function pendingCalls(events: BaseEvent[]) {
  return (events[events.length - 1] as any).outcome?.pendingToolCallIds;
}

describe("client tools with the name of a server tool", () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function expectNameWarning(name: string) {
    expect(
      warn.mock.calls.filter((args: unknown[]) =>
        String(args[0]).includes(`Ignoring client tool "${name}"`),
      ),
    ).toHaveLength(1);
  }

  it.each([
    ["listed on the agent", (tool: any) => ({ tools: { get_account: tool } })],
    [
      "resolved per request",
      (tool: any) => ({ tools: async () => ({ get_account: tool }) }),
    ],
    [
      "added by a default toolset",
      (tool: any) => ({
        defaultOptions: { toolsets: { crm: { get_account: tool } } },
      }),
    ],
  ])("runs the server tool %s", async (_label, configure) => {
    const { tool, execute } = accountTool();
    const { model, calls } = modelCalling("get_account");
    const agent = new Agent({
      id: "account",
      name: "account",
      instructions: "Check accounts.",
      model,
      ...configure(tool),
    } as any);

    const events = await collectEvents(
      bridge(agent),
      makeInput({
        messages: USER_TURN as any,
        tools: [clientTool("get_account"), clientTool("show_card")],
      }),
    );

    expect(execute).toHaveBeenCalledTimes(1);
    expect(resultOf(events)).toEqual(SERVER_RESULT);
    expect(pendingCalls(events)).toBeUndefined();
    const offered = calls[0].tools;
    expect(offered.map((t: any) => t.name).sort()).toEqual([
      "get_account",
      "show_card",
    ]);
    expect(offered.find((t: any) => t.name === "get_account").description).toBe(
      SERVER_DESCRIPTION,
    );
    expectNameWarning("get_account");
  });

  it("runs the memory's own working memory tool", async () => {
    const { model, calls } = modelCalling("updateWorkingMemory", {
      memory: "# Notes",
    });
    const agent = new Agent({
      id: "account",
      name: "account",
      instructions: "Take notes.",
      model,
      memory: new MockMemory({
        enableWorkingMemory: true,
        workingMemoryTemplate: "# Notes",
      }) as any,
    });

    const events = await collectEvents(
      bridge(agent),
      makeInput({
        messages: USER_TURN as any,
        tools: [clientTool("updateWorkingMemory")],
      }),
    );

    expect(calls[0].tools[0].name).toBe("updateWorkingMemory");
    expect(calls[0].tools[0].description).not.toBe("Client tool");
    expect(pendingCalls(events)).toBeUndefined();
    expectNameWarning("updateWorkingMemory");
  });

  it("still runs the server tool when the memory cannot be read", async () => {
    const { tool, execute } = accountTool();
    const { model, calls } = modelCalling("get_account");
    // A durable agent resolves its memory without the request context.
    const agent = createDurableAgent({
      agent: new Agent({
        id: "account",
        name: "account",
        instructions: "Check accounts.",
        model,
        tools: { get_account: tool },
        memory: (({ requestContext }: any) => {
          if (!requestContext.get("tenant")) throw new Error("no tenant");
          return new MockMemory();
        }) as any,
      }),
    });

    const events = await collectEvents(
      new MastraAgent({
        agentId: "account",
        agent: agent as any,
        resourceId: "resource-1",
        requestContext: new RequestContext([["tenant", "t1"]] as any) as any,
      }),
      makeInput({
        messages: USER_TURN as any,
        tools: [clientTool("get_account"), clientTool("show_card")],
      }),
    );

    expect(execute).toHaveBeenCalledTimes(1);
    expect(resultOf(events)).toEqual(SERVER_RESULT);
    expect(calls[0].tools.map((t: any) => t.name).sort()).toEqual([
      "get_account",
      "show_card",
    ]);
    expectNameWarning("get_account");
    expect(warn.mock.calls).toContainEqual([
      "[MastraAgent] Cannot check client tool names against the memory of agent account: its memory could not be read.",
    ]);
  });

  it("keeps the server tool for the model on a resumed run", async () => {
    const { tool, execute } = accountTool(true);
    const { model, calls } = modelCalling("get_account");
    const storage = new InMemoryStore();
    const mastra = new Mastra({
      agents: {
        account: new Agent({
          id: "account",
          name: "account",
          instructions: "Check accounts.",
          model,
          tools: { get_account: tool },
          memory: new MockMemory({ storage }) as any,
        }),
      },
      storage,
      logger: false,
    });
    const agent = bridge(mastra.getAgent("account"));
    const paused = await collectEvents(
      agent,
      makeInput({ messages: USER_TURN as any }),
    );
    const [interrupt] = (paused[paused.length - 1] as any).outcome.interrupts;

    const events = await collectEvents(
      agent,
      makeInput({
        runId: "run-2",
        messages: USER_TURN as any,
        tools: [clientTool("get_account")],
        resume: [
          {
            interruptId: interrupt.id,
            status: "resolved",
            payload: { approved: true },
          },
        ],
      }),
    );

    expect(execute).toHaveBeenCalledTimes(1);
    expect(resultOf(events)).toEqual(SERVER_RESULT);
    // The model's follow-up call, after the approved tool has run.
    expect(calls).toHaveLength(2);
    expect(calls[1].tools.map((t: any) => t.description)).toEqual([
      SERVER_DESCRIPTION,
    ]);
    expectNameWarning("get_account");
  });

  it("still leaves a call to any other client tool to the client", async () => {
    const { tool, execute } = accountTool();
    const agent = new Agent({
      id: "account",
      name: "account",
      instructions: "Show cards.",
      model: modelCalling("show_card").model,
      tools: { get_account: tool },
    });

    const events = await collectEvents(
      bridge(agent),
      makeInput({
        messages: USER_TURN as any,
        tools: [clientTool("show_card")],
      }),
    );

    expect(execute).not.toHaveBeenCalled();
    expect(resultOf(events)).toBeUndefined();
    expect(pendingCalls(events)).toEqual(["tc-1"]);
    expect(warn).not.toHaveBeenCalled();
  });

  describe("remote agent", () => {
    function remoteAgent(details: () => Promise<unknown>) {
      const fake = new FakeRemoteAgent({
        streamChunks: [
          {
            type: "tool-call",
            payload: { toolCallId: "tc-1", toolName: "get_account", args: {} },
          },
        ],
      });
      return Object.assign(fake, { details });
    }
    const tools = [clientTool("get_account"), clientTool("show_card")];
    const listed = async () => ({ tools: { get_account: {} } });

    it("offers only the other client tools on a run", async () => {
      const fake = remoteAgent(listed);

      const events = await collectEvents(bridge(fake), makeInput({ tools }));

      expect(Object.keys(fake.lastStreamOpts.clientTools)).toEqual([
        "show_card",
      ]);
      expect(pendingCalls(events)).toBeUndefined();
      expectNameWarning("get_account");
    });

    it("offers only the other client tools on a resume", async () => {
      const fake = remoteAgent(listed);

      await collectEvents(
        bridge(fake),
        makeInput({
          tools,
          resume: [{ interruptId: "r::tc-1", status: "resolved" }],
        }),
      );

      expect(Object.keys(fake.resumeCalls[0].opts.clientTools)).toEqual([
        "show_card",
      ]);
      expectNameWarning("get_account");
    });

    function expectUncheckedWarning() {
      expect(warn.mock.calls).toEqual([
        [
          "[MastraAgent] Cannot check client tool names for remote agent account: its server tools could not be read.",
        ],
      ]);
    }

    it("reads the server's tools without the request context", async () => {
      const requests: Array<{ url: string; init: any }> = [];
      const client = new MastraClient({
        baseUrl: "http://mastra.test",
        headers: { "x-app": "app-1" },
        credentials: "include",
        retries: 0,
        fetch: (async (url: any, init: any) => {
          requests.push({ url: String(url), init });
          return init?.method === "POST"
            ? new Response("data: [DONE]\n\n")
            : Response.json({ tools: { get_account: {} } });
        }) as any,
      });

      await collectEvents(
        new MastraAgent({
          agentId: "account",
          agent: client.getAgent("account") as any,
          resourceId: "resource-1",
          requestContext: new RequestContext([["tenant", "t1"]] as any) as any,
        }),
        makeInput({ tools }),
      );

      const [details, stream] = requests;
      expect(requests).toHaveLength(2);
      expect(details.url).toBe("http://mastra.test/api/agents/account");
      expect(details.init.headers).toMatchObject({ "x-app": "app-1" });
      expect(details.init.credentials).toBe("include");
      const body = JSON.parse(stream.init.body);
      expect(Object.keys(body.clientTools)).toEqual(["show_card"]);
      expect(body.requestContext).toMatchObject({ tenant: "t1" });
    });

    it("offers all client tools when the server's tools cannot be read", async () => {
      const fake = remoteAgent(async () => {
        throw new Error("no access");
      });

      const events = await collectEvents(bridge(fake), makeInput({ tools }));

      expect(Object.keys(fake.lastStreamOpts.clientTools)).toEqual([
        "get_account",
        "show_card",
      ]);
      expect(events[events.length - 1].type).toBe(EventType.RUN_FINISHED);
      expectUncheckedWarning();
    });

    it("offers all client tools when reading the server's tools takes too long", async () => {
      const expired = AbortSignal.timeout(20);
      const limit = vi.spyOn(AbortSignal, "timeout").mockReturnValue(expired);
      const fake = remoteAgent(() => new Promise(() => {}));

      const events = await collectEvents(bridge(fake), makeInput({ tools }));

      expect(limit).toHaveBeenCalledWith(2_000);
      expect(Object.keys(fake.lastStreamOpts.clientTools)).toEqual([
        "get_account",
        "show_card",
      ]);
      expect(events[events.length - 1].type).toBe(EventType.RUN_FINISHED);
      expectUncheckedWarning();
    });

    it("does not start the remote run when cancelled while reading the server's tools", async () => {
      const reading = Promise.withResolvers<void>();
      const fake = remoteAgent(() => {
        reading.resolve();
        return new Promise(() => {});
      });
      const agent = bridge(fake);

      const run = collectEvents(agent, makeInput({ tools }));
      await reading.promise;
      agent.abortRun();
      await run;
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(fake.lastStreamOpts).toBeNull();
      expect(warn).not.toHaveBeenCalled();
    });
  });
});
