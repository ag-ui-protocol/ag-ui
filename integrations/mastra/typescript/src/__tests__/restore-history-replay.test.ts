import type { Message, ReasoningMessage, ToolMessage } from "@ag-ui/client";
import { Agent } from "@mastra/core/agent";
import { Mastra } from "@mastra/core/mastra";
import { MockMemory } from "@mastra/core/memory";
import { InMemoryStore } from "@mastra/core/storage";
import { createTool } from "@mastra/core/tools";
import { MastraLanguageModelV2Mock } from "@mastra/core/test-utils/llm-mock";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { decodeReasoningArtifact } from "../encrypted-reasoning";
import { MastraAgent } from "../mastra";
import { convertMastraMessagesToAGUI } from "../utils";
import { collectEvents, makeInput } from "./helpers";

/**
 * Restoring stored history must not change what Mastra stored. After a reload
 * the client sends the restored messages back on the next run; the bridge
 * forwards the tail from the first message Mastra has not stored (a tool
 * message never is), and Mastra upserts the turn by id. Anything the restore
 * loses or reshapes is therefore written back over the stored row.
 *
 * Each case runs a real turn through real @mastra/core (a scripted V2 mock
 * model, in-memory storage), restores what Mastra stored, sends one more user
 * message, and checks both what the model was sent on that run and that the
 * first turn's stored row is unchanged.
 */

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const finish = (finishReason: "stop" | "tool-calls") => ({
  type: "finish" as const,
  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  finishReason,
});
const say = (text: string) => [
  { type: "text-delta" as const, id: `t-${text}`, delta: text },
  finish("stop"),
];
const call = (toolCallId: string, toolName: string) => ({
  type: "tool-call" as const,
  toolCallId,
  toolName,
  input: "{}",
});

/** A JSON string result and the value it encodes are the same result. */
function asValue(result: unknown): unknown {
  if (typeof result !== "string") return result;
  try {
    return JSON.parse(result);
  } catch {
    return result;
  }
}

/**
 * What a stored row means for the next prompt and for a later restore: its
 * parts in order (step boundaries included), each tool call's state, result
 * and stored model output, attachments with their names, and reasoning with
 * its details and provider metadata. Bookkeeping Mastra re-derives on every
 * write (timestamps, model labels, the legacy `toolInvocations` mirror) is
 * left out, and so is a result's encoding: the bridge has always sent a tool
 * result back as a JSON string, so a live run re-sending history stores
 * `{"a":1}` for `{a: 1}` exactly as a restored one does.
 */
function storedShape(rows: any[]): unknown {
  return rows.map((row) => ({
    id: row?.id,
    role: row?.role,
    parts: (row?.content?.parts ?? []).map((part: any) => {
      switch (part.type) {
        case "text":
          return { type: "text", text: part.text };
        case "step-start":
          return { type: "step-start" };
        case "tool-invocation":
          return {
            type: "tool-invocation",
            state: part.toolInvocation.state,
            toolCallId: part.toolInvocation.toolCallId,
            toolName: part.toolInvocation.toolName,
            args: part.toolInvocation.args,
            result: asValue(part.toolInvocation.result),
            modelOutput: part.providerMetadata?.mastra?.modelOutput,
          };
        case "file":
          return {
            type: "file",
            data: part.data,
            mimeType: part.mimeType,
            filename: part.filename,
          };
        case "reasoning":
          return {
            type: "reasoning",
            reasoning: part.reasoning,
            details: part.details,
            providerMetadata: part.providerMetadata,
          };
        default:
          return { type: part.type };
      }
    }),
  }));
}

async function replayAfterRestore(options: {
  turns: unknown[][];
  tools?: Record<string, unknown>;
  firstMessage: Message;
}) {
  const prompts: unknown[] = [];
  let step = 0;
  const model = new MastraLanguageModelV2Mock({
    doStream: async ({ prompt }: { prompt: unknown }) => {
      prompts.push(prompt);
      const chunks = options.turns[step++] ?? say("You are welcome.");
      return {
        stream: new ReadableStream({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(chunk);
            controller.close();
          },
        }),
        request: { body: {} },
        response: undefined,
      };
    },
  });
  const mastra = new Mastra({
    agents: {
      main: new Agent({
        id: "main",
        name: "main",
        instructions: "Help.",
        model: model as any,
        tools: (options.tools ?? {}) as any,
        memory: new MockMemory() as any,
      }),
    },
    storage: new InMemoryStore(),
    logger: false,
  });
  const agent = mastra.getAgent("main");
  const bridge = () =>
    new MastraAgent({ agentId: "main", agent, resourceId: "r1" });
  const recall = async () => {
    const memory = await agent.getMemory();
    const { messages } = await memory!.recall({
      threadId: "thread-1",
      resourceId: "r1",
      perPage: false,
    });
    return messages;
  };

  await collectEvents(
    bridge(),
    makeInput({ runId: "run-1", messages: [options.firstMessage] }),
  );
  const storedBefore = await recall();
  const restored = convertMastraMessagesToAGUI(storedBefore);
  const promptsBefore = prompts.length;

  await collectEvents(
    bridge(),
    makeInput({
      runId: "run-2",
      messages: [
        ...restored,
        { id: "u2", role: "user", content: "Thanks!" },
      ] as Message[],
    }),
  );
  const storedAfter = await recall();
  const byId = new Map(storedAfter.map((m: any) => [m.id, m]));

  return {
    restored,
    storedBefore,
    storedAfter,
    nextPrompt: prompts[promptsBefore] as any[],
    /** The first run's rows as they are after the second run. */
    rowsAfter: storedBefore.map((m: any) => byId.get(m.id)),
  };
}

/**
 * What re-sending a turn changes in Mastra itself, whatever the client sends.
 * Each is the same on a live run that re-sends its own history.
 *
 * - `model-output-result`: Mastra takes the client's copy of a tool result
 *   over the stored one (deliberately: it is what maps a URL back onto a URL
 *   item), and the client's copy of a content-form result is its parts, so the
 *   stored raw result becomes the parts' text. The model output, which is what
 *   the model is sent, is kept and is compared.
 * - `inner-step-start`: Mastra's MessageMerger re-inserts a step boundary
 *   only before text that follows a tool call, never before a tool call, so
 *   the boundary between two sequential calls is lost when the turn is
 *   upserted. The calls, their results and the boundary before the closing
 *   text are kept and are compared.
 */
type KnownMastraRewrite = "model-output-result" | "inner-step-start";

function withoutKnownRewrites(
  shape: unknown,
  known: KnownMastraRewrite[],
): unknown {
  return (shape as { parts: any[] }[]).map((row) => {
    let parts = row.parts;
    if (known.includes("model-output-result")) {
      parts = parts.map((part) =>
        part.type === "tool-invocation" && part.modelOutput
          ? { ...part, result: "<client copy>" }
          : part,
      );
    }
    if (known.includes("inner-step-start")) {
      parts = parts.filter(
        (part, i) =>
          part.type !== "step-start" ||
          parts[i - 1]?.type !== "tool-invocation" ||
          parts[i + 1]?.type !== "tool-invocation",
      );
    }
    return { ...row, parts };
  });
}

function expectStoredRowsUnchanged(
  result: Awaited<ReturnType<typeof replayAfterRestore>>,
  known: KnownMastraRewrite[] = [],
) {
  expect(withoutKnownRewrites(storedShape(result.rowsAfter), known)).toEqual(
    withoutKnownRewrites(storedShape(result.storedBefore), known),
  );
  // The second run added its own user message and reply, nothing else.
  expect(result.storedAfter).toHaveLength(result.storedBefore.length + 2);
}

const userGo = { id: "u1", role: "user", content: "Go." } as Message;

describe("restored history survives the next run", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("replays a tool's model output, not its raw result", async () => {
    const snapshot = createTool({
      id: "snapshot",
      description: "Take a snapshot",
      inputSchema: z.object({}),
      execute: async () => ({ png: PNG }),
      toModelOutput: (output: unknown) => ({
        type: "content",
        value: [
          { type: "text", text: "Snapshot:" },
          {
            type: "media",
            data: (output as { png: string }).png,
            mediaType: "image/png",
          },
        ],
      }),
    } as Parameters<typeof createTool>[0]);

    const result = await replayAfterRestore({
      turns: [[call("c1", "snapshot"), finish("tool-calls")], say("Seen it.")],
      tools: { snapshot },
      firstMessage: userGo,
    });

    const tool = result.restored.find(
      (m): m is ToolMessage => m.role === "tool",
    );
    expect(tool?.content).toEqual([
      { type: "text", text: "Snapshot:" },
      {
        type: "image",
        source: { type: "data", value: PNG, mimeType: "image/png" },
      },
    ]);

    const toolResult = result.nextPrompt
      .filter((m) => m.role === "tool")
      .flatMap((m) => m.content)
      .find((p: any) => p.toolCallId === "c1");
    expect(toolResult.output).toEqual({
      type: "content",
      value: [
        { type: "text", text: "Snapshot:" },
        { type: "media", data: PNG, mediaType: "image/png" },
      ],
    });
    expectStoredRowsUnchanged(result, ["model-output-result"]);
  });

  it("keeps two sequential tool calls in separate steps", async () => {
    const first = createTool({
      id: "first",
      description: "First",
      inputSchema: z.object({}),
      execute: async () => ({ a: 1 }),
    });
    const second = createTool({
      id: "second",
      description: "Second",
      inputSchema: z.object({}),
      execute: async () => ({ b: 2 }),
    });

    const result = await replayAfterRestore({
      turns: [
        [call("c1", "first"), finish("tool-calls")],
        [call("c2", "second"), finish("tool-calls")],
        say("Done."),
      ],
      tools: { first, second },
      firstMessage: userGo,
    });

    expect(
      result.restored.map((m) =>
        m.role === "assistant"
          ? `assistant:${(m.toolCalls ?? []).map((c) => c.id).join("+")}${m.content ? `:${m.content}` : ""}`
          : m.role,
      ),
    ).toEqual([
      "user",
      "assistant:c1",
      "tool",
      "assistant:c2",
      "tool",
      "assistant::Done.",
    ]);

    // Both calls, both results, and the step boundary before the closing
    // text are still stored.
    const turn = result.rowsAfter.find((m: any) => m.role === "assistant");
    expect(
      (turn as any).content.parts.map((p: any) =>
        p.type === "tool-invocation"
          ? `${p.toolInvocation.toolCallId}:${p.toolInvocation.state}`
          : p.type,
      ),
    ).toEqual(["c1:result", "c2:result", "step-start", "text"]);
    expectStoredRowsUnchanged(result, ["inner-step-start"]);
  });

  it("keeps two parallel tool calls in one step", async () => {
    const first = createTool({
      id: "first",
      description: "First",
      inputSchema: z.object({}),
      execute: async () => ({ a: 1 }),
    });
    const second = createTool({
      id: "second",
      description: "Second",
      inputSchema: z.object({}),
      execute: async () => ({ b: 2 }),
    });

    const result = await replayAfterRestore({
      turns: [
        [call("c1", "first"), call("c2", "second"), finish("tool-calls")],
        say("Done."),
      ],
      tools: { first, second },
      firstMessage: userGo,
    });

    const assistants = result.restored.filter((m) => m.role === "assistant");
    expect(assistants[0]).toMatchObject({
      toolCalls: [{ id: "c1" }, { id: "c2" }],
    });
    expectStoredRowsUnchanged(result);
  });

  it("restores a tool that threw as the text Mastra stored for it", async () => {
    const flaky = createTool({
      id: "flaky",
      description: "Fails",
      inputSchema: z.object({}),
      execute: async () => {
        throw new Error("Service unavailable");
      },
    });

    const result = await replayAfterRestore({
      turns: [[call("c1", "flaky"), finish("tool-calls")], say("It failed.")],
      tools: { flaky },
      firstMessage: userGo,
    });

    // Mastra stores the throw as state "result" with the message as a string,
    // so storage cannot mark it failed. It comes back as that text.
    const stored = (result.storedBefore as any[])
      .find((m) => m.role === "assistant")
      .content.parts.find((p: any) => p.type === "tool-invocation");
    expect(stored.toolInvocation).toMatchObject({
      state: "result",
      result: "Service unavailable",
    });
    const tool = result.restored.find(
      (m): m is ToolMessage => m.role === "tool",
    );
    expect(tool).toMatchObject({ content: "Service unavailable" });
    expect(tool).not.toHaveProperty("error");
    expectStoredRowsUnchanged(result);
  });

  it("restores a user's URL, data-URI and base64 attachments with their names", async () => {
    // Mastra fetches a URL attachment to put it in the prompt.
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(
          Uint8Array.from(atob(PNG), (c) => c.charCodeAt(0)),
          {
            headers: { "content-type": "image/png" },
          },
        ),
    );

    const result = await replayAfterRestore({
      turns: [say("Seen them.")],
      firstMessage: {
        id: "u1",
        role: "user",
        content: [
          { type: "text", text: "Look." },
          {
            type: "image",
            source: {
              type: "url",
              value: "https://example.com/cat.png",
              mimeType: "image/png",
            },
            metadata: { filename: "cat.png" },
          },
          {
            type: "document",
            source: {
              type: "data",
              value: "JVBERi0xLjQK",
              mimeType: "application/pdf",
            },
            metadata: { filename: "doc.pdf" },
          },
          {
            type: "image",
            source: { type: "data", value: PNG, mimeType: "image/png" },
          },
        ],
      } as Message,
    });

    expect(result.restored[0]).toEqual({
      id: "u1",
      role: "user",
      content: [
        { type: "text", text: "Look." },
        {
          type: "image",
          source: {
            type: "url",
            value: "https://example.com/cat.png",
            mimeType: "image/png",
          },
          metadata: { filename: "cat.png" },
        },
        {
          type: "document",
          source: {
            type: "data",
            value: "JVBERi0xLjQK",
            mimeType: "application/pdf",
          },
          metadata: { filename: "doc.pdf" },
        },
        {
          type: "image",
          source: { type: "data", value: PNG, mimeType: "image/png" },
        },
      ],
    });
    expectStoredRowsUnchanged(result);
  });

  it("restores reasoning kept in details, with its provider artefacts", async () => {
    const result = await replayAfterRestore({
      turns: [
        [
          {
            type: "reasoning-start",
            id: "r1",
            providerMetadata: { anthropic: { signature: "sig-1" } },
          },
          { type: "reasoning-delta", id: "r1", delta: "Thinking it over." },
          {
            type: "reasoning-end",
            id: "r1",
            providerMetadata: { anthropic: { signature: "sig-1" } },
          },
          {
            type: "reasoning-start",
            id: "r2",
            providerMetadata: { anthropic: { redactedData: "opaque" } },
          },
          {
            type: "reasoning-end",
            id: "r2",
            providerMetadata: { anthropic: { redactedData: "opaque" } },
          },
          ...say("Answer."),
        ],
      ],
      firstMessage: userGo,
    });

    const reasoning = result.restored.filter(
      (m): m is ReasoningMessage => m.role === "reasoning",
    );
    expect(reasoning.map((m) => m.content)).toEqual(["Thinking it over.", ""]);
    expect(
      reasoning.map((m) => decodeReasoningArtifact(m.encryptedValue)),
    ).toEqual([
      { providerMetadata: { anthropic: { signature: "sig-1" } } },
      { providerMetadata: { anthropic: { redactedData: "opaque" } } },
    ]);
    expectStoredRowsUnchanged(result);
  });
});
