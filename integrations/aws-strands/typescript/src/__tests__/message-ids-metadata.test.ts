/**
 * The AG-UI messages a native message corresponds to, recorded on it.
 *
 * The adapter streams an assistant message under ids it generates, one per
 * text message, and builds the turn's user message from a client message. A
 * `MessageAddedEvent` hook that persists either one cannot otherwise tell the
 * client which of its messages it stored. The adapter records the ids under
 * `metadata.custom["ag-ui"].messageIds`: on the user message the client's id,
 * on each assistant message the ids it streamed as, in stream order.
 *
 * These run a real `Agent`; only the model is scripted. The prompt reaches a
 * hook only when Strands appends it, so they turn history replay off: with it
 * on, the adapter rebuilds the history, question included, and no
 * `MessageAddedEvent` fires for it. A session manager does the same.
 */

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  AfterModelCallEvent,
  BedrockModel,
  FileStorage,
  MessageAddedEvent,
  SessionManager,
  Message as StrandsMessage,
  type ContentBlock,
  type ModelStreamEvent,
  type Plugin,
} from "@strands-agents/sdk";
import {
  EventType,
  type BaseEvent,
  type InputContent,
  type Message,
} from "@ag-ui/core";

import { AguiMessageIds, withAguiMessageIds } from "../message-ids";
import {
  collect,
  expectNoRunError,
  minimalRunInput,
  modelTurn,
  realStrandsAgent,
  recordingTool,
  ScriptedModel,
  snapshotPathOf,
} from "./helpers";

/** One `MessageAddedEvent`, read when it fired. */
interface Added {
  role: string;
  messageIds: unknown;
}

/** A plugin recording what each `MessageAddedEvent` hook saw. */
function recordAdded(): { added: Added[]; plugin: Plugin } {
  const added: Added[] = [];
  const plugin: Plugin = {
    name: "record-added",
    initAgent(agent) {
      agent.addHook(MessageAddedEvent, ({ message }) => {
        added.push({ role: message.role, messageIds: messageIdsOf(message) });
      });
    },
  };
  return { added, plugin };
}

function messageIdsOf(message: {
  metadata?: { custom?: Record<string, unknown> };
}): unknown {
  const agUi = message.metadata?.custom?.["ag-ui"] as
    | { messageIds?: unknown }
    | undefined;
  return agUi?.messageIds;
}

function startedIds(events: BaseEvent[]): string[] {
  return events
    .filter((event) => event.type === EventType.TEXT_MESSAGE_START)
    .map((event) => (event as BaseEvent & { messageId: string }).messageId);
}

/** A real agent that appends the prompt, as with a session manager. */
function appendingAgent(
  turns: ModelStreamEvent[][],
  options: {
    plugins?: Plugin[];
    tools?: unknown[];
    model?: ScriptedModel;
  } = {},
) {
  return realStrandsAgent(turns, {
    ...options,
    config: { replayHistoryIntoStrands: false },
  });
}

function question(id: string, content = "where is my parcel?"): Message {
  return { id, role: "user", content } as Message;
}

const PNG = Buffer.from("\x89PNG\r\n\x1a\n-cat", "latin1");

/** One assistant message streaming text, a tool call, then text again. */
const TEXT_TOOL_TEXT = [
  { type: "modelMessageStartEvent", role: "assistant" },
  { type: "modelContentBlockStartEvent" },
  {
    type: "modelContentBlockDeltaEvent",
    delta: { type: "textDelta", text: "Let me look." },
  },
  { type: "modelContentBlockStopEvent" },
  {
    type: "modelContentBlockStartEvent",
    start: { type: "toolUseStart", toolUseId: "t1", name: "lookup" },
  },
  {
    type: "modelContentBlockDeltaEvent",
    delta: { type: "toolUseInputDelta", input: "{}" },
  },
  { type: "modelContentBlockStopEvent" },
  { type: "modelContentBlockStartEvent" },
  {
    type: "modelContentBlockDeltaEvent",
    delta: { type: "textDelta", text: "Checking the depot." },
  },
  { type: "modelContentBlockStopEvent" },
  { type: "modelMessageStopEvent", stopReason: "toolUse" },
] as ModelStreamEvent[];

/** A model whose first call streams text and then fails. */
class FailsAfterText extends ScriptedModel {
  private failed = false;

  override async *stream(
    ...args: Parameters<ScriptedModel["stream"]>
  ): AsyncIterable<ModelStreamEvent> {
    if (this.failed) {
      yield* super.stream(...args);
      return;
    }
    this.failed = true;
    yield* modelTurn.text("Let me").slice(0, 3);
    throw new Error("connection reset");
  }
}

/** A plugin retrying a failed model call once. */
const retryOnce: Plugin = {
  name: "retry-once",
  initAgent(agent) {
    agent.addHook(AfterModelCallEvent, (event) => {
      if (event.error && event.attemptCount === 1) event.retry = true;
    });
  },
};

/** The ids of the text messages the client received content for. */
function contentIds(events: BaseEvent[]): string[] {
  const ids = events
    .filter((event) => event.type === EventType.TEXT_MESSAGE_CONTENT)
    .map((event) => (event as BaseEvent & { messageId: string }).messageId);
  return [...new Set(ids)];
}

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function storageDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agui-strands-message-ids-"));
  dirs.push(dir);
  return dir;
}

describe("messageIds on native messages", () => {
  it("records the client's id on the user message and the streamed id on the answer", async () => {
    const { added, plugin } = recordAdded();
    const { agent } = appendingAgent([modelTurn.text("At the depot.")], {
      plugins: [plugin],
    });

    const events = await collect(
      agent,
      minimalRunInput({ messages: [question("u1")] }),
    );

    expectNoRunError(events);
    const [answerId] = startedIds(events);
    expect(added).toEqual([
      { role: "user", messageIds: ["u1"] },
      { role: "assistant", messageIds: [answerId] },
    ]);
  });

  it("records both text messages of one assistant message, in stream order", async () => {
    const { added, plugin } = recordAdded();
    const lookup = recordingTool("lookup");
    const { agent } = appendingAgent(
      [TEXT_TOOL_TEXT, modelTurn.text("It arrives today.")],
      { plugins: [plugin], tools: [lookup.tool] },
    );

    const events = await collect(
      agent,
      minimalRunInput({ messages: [question("u1")] }),
    );

    expectNoRunError(events);
    expect(lookup.calls).toHaveLength(1);
    // The second text message stays open across the tool result, so the
    // answer after it streams under the same id.
    const [first, second] = startedIds(events);
    expect(startedIds(events)).toHaveLength(2);
    expect(added).toEqual([
      { role: "user", messageIds: ["u1"] },
      { role: "assistant", messageIds: [first, second] },
      // The tool result Strands appends is not a client message.
      { role: "user", messageIds: undefined },
      { role: "assistant", messageIds: [second] },
    ]);
  });

  it("records an empty list on an assistant message that streamed no text", async () => {
    const { added, plugin } = recordAdded();
    const lookup = recordingTool("lookup");
    const { agent } = appendingAgent(
      [
        modelTurn.toolUse({ toolUseId: "t1", name: "lookup" }),
        modelTurn.text("It arrives today."),
      ],
      { plugins: [plugin], tools: [lookup.tool] },
    );

    const events = await collect(
      agent,
      minimalRunInput({ messages: [question("u1")] }),
    );

    expectNoRunError(events);
    const [answerId] = startedIds(events);
    expect(added.map(({ messageIds }) => messageIds)).toEqual([
      ["u1"],
      [],
      undefined,
      [answerId],
    ]);
  });

  it("records no id on a prompt built from a tool message", async () => {
    const { added, plugin } = recordAdded();
    const { agent } = appendingAgent([modelTurn.text("It is 42.")], {
      plugins: [plugin],
    });
    const messages = [
      question("u1"),
      {
        id: "a1",
        role: "assistant",
        toolCalls: [
          {
            id: "c1",
            type: "function",
            function: { name: "lookup", arguments: "{}" },
          },
        ],
      },
      { id: "t1", role: "tool", toolCallId: "c1", content: "42" },
      { id: "a2", role: "assistant", content: "It is 42." },
    ] as Message[];

    const events = await collect(agent, minimalRunInput({ messages }));

    expectNoRunError(events);
    expect(added[0]).toEqual({ role: "user", messageIds: undefined });
  });

  it("records nothing from a failed model call on a tool-only retry", async () => {
    const { added, plugin } = recordAdded();
    const lookup = recordingTool("lookup");
    const { agent } = appendingAgent([], {
      plugins: [plugin, retryOnce],
      tools: [lookup.tool],
      model: new FailsAfterText([
        modelTurn.toolUse({ toolUseId: "t1", name: "lookup" }),
        modelTurn.text("It arrives today."),
      ]),
    });

    const events = await collect(
      agent,
      minimalRunInput({ messages: [question("u1")] }),
    );

    expectNoRunError(events);
    const [failedId, answerId] = startedIds(events);
    expect(failedId).toBeDefined();
    expect(added.map(({ messageIds }) => messageIds)).toEqual([
      ["u1"],
      [],
      undefined,
      [answerId],
    ]);
  });

  it("records the id the client got a text retry under", async () => {
    const { added, plugin } = recordAdded();
    const { agent } = appendingAgent([], {
      plugins: [plugin, retryOnce],
      model: new FailsAfterText([modelTurn.text("It arrives today.")]),
    });

    const events = await collect(
      agent,
      minimalRunInput({ messages: [question("u1")] }),
    );

    expectNoRunError(events);
    expect(added).toEqual([
      { role: "user", messageIds: ["u1"] },
      { role: "assistant", messageIds: contentIds(events) },
    ]);
  });

  it("records the id on a prompt with an unnamed attachment", async () => {
    const custom: unknown[] = [];
    const plugin: Plugin = {
      name: "record-custom",
      initAgent(agent) {
        agent.addHook(MessageAddedEvent, ({ message }) => {
          if (message.role === "user") custom.push(message.metadata?.custom);
        });
      },
    };
    const { agent } = appendingAgent([modelTurn.text("A cat.")], {
      plugins: [plugin],
    });
    const withImage = {
      id: "u1",
      role: "user",
      content: [
        { type: "text", text: "what is this?" },
        {
          type: "image",
          source: {
            type: "data",
            value: PNG.toString("base64"),
            mimeType: "image/png",
          },
        },
      ] as InputContent[],
    } as Message;

    const events = await collect(
      agent,
      minimalRunInput({ messages: [withImage] }),
    );

    expectNoRunError(events);
    expect(custom).toEqual([{ "ag-ui": { messageIds: ["u1"] } }]);
  });

  it("keeps the client's attachment filenames beside the id", async () => {
    const custom: unknown[] = [];
    const plugin: Plugin = {
      name: "record-custom",
      initAgent(agent) {
        agent.addHook(MessageAddedEvent, ({ message }) => {
          if (message.role === "user") custom.push(message.metadata?.custom);
        });
      },
    };
    const { agent } = appendingAgent([modelTurn.text("A cat.")], {
      plugins: [plugin],
    });
    const withImage = {
      id: "u1",
      role: "user",
      content: [
        { type: "text", text: "what is this?" },
        {
          type: "image",
          source: {
            type: "data",
            value: PNG.toString("base64"),
            mimeType: "image/png",
          },
          metadata: { filename: "cat.png" },
        },
      ] as InputContent[],
    } as Message;

    const events = await collect(
      agent,
      minimalRunInput({ messages: [withImage] }),
    );

    expectNoRunError(events);
    expect(custom).toEqual([
      {
        "ag-ui": {
          attachments: [{ index: 1, type: "image", filename: "cat.png" }],
          messageIds: ["u1"],
        },
      },
    ]);
  });
});

type Storage = () => ConstructorParameters<typeof SessionManager>[0]["storage"];

const legacyStorage =
  (dir: string): Storage =>
  () => ({ snapshot: new FileStorage(dir) });

/**
 * The unified `Storage` backend newer SDKs ship, or undefined where the
 * installed SDK predates it. The specifier is held in a variable so this file
 * still typechecks against an SDK without the subpath.
 */
async function unifiedStorage(): Promise<
  ((dir: string) => Storage) | undefined
> {
  const specifier = "@strands-agents/sdk/storage";
  try {
    const mod = (await import(specifier)) as {
      LocalFileStorage?: new (dir: string) => unknown;
    };
    const LocalFileStorage = mod.LocalFileStorage;
    if (!LocalFileStorage) return undefined;
    return (dir) => () => new LocalFileStorage(dir) as never;
  } catch {
    return undefined;
  }
}

const STORAGES: Array<[string, ((dir: string) => Storage) | undefined]> = [
  ["legacy snapshot FileStorage", legacyStorage],
  ["unified LocalFileStorage", await unifiedStorage()],
];

/** Two turns of one thread, persisted by a session manager. */
async function twoPersistedTurns(storage: Storage) {
  const { agent, model } = realStrandsAgent(
    [modelTurn.text("At the depot."), modelTurn.text("Tomorrow.")],
    {
      config: {
        sessionManagerProvider: () =>
          new SessionManager({
            sessionId: "message-ids-session",
            storage: storage(),
          }),
      },
    },
  );
  const first = await collect(
    agent,
    minimalRunInput({ runId: "run-1", messages: [question("u1")] }),
  );
  const second = await collect(
    agent,
    minimalRunInput({
      runId: "run-2",
      messages: [question("u2", "and when?")],
    }),
  );
  expectNoRunError(first, "first turn");
  expectNoRunError(second, "second turn");
  return { first, second, model };
}

/** What the Bedrock Converse formatter would send; no AWS call is made. */
function bedrockRequest(messages: StrandsMessage[]) {
  const bedrock = new BedrockModel({
    modelId: "anthropic.claude-3-haiku-20240307-v1:0",
    clientConfig: { region: "us-east-1" },
  });
  return (
    bedrock as unknown as {
      _formatRequest(
        messages: StrandsMessage[],
        options: object,
      ): { messages: unknown[] };
    }
  )._formatRequest(messages, {});
}

describe.each(STORAGES)("messageIds in %s", (_label, storageFor) => {
  it.skipIf(!storageFor)(
    "are persisted with each message, turn after turn",
    async () => {
      const dir = storageDir();
      const { first, second } = await twoPersistedTurns(storageFor!(dir));

      const path = snapshotPathOf(dir);
      expect(path, `no snapshot was persisted under ${dir}`).toBeDefined();
      const persisted = JSON.parse(readFileSync(path!, "utf8")).data
        .messages as Array<{
        role: string;
        metadata?: { custom?: Record<string, unknown> };
      }>;
      expect(persisted.map((message) => messageIdsOf(message))).toEqual([
        ["u1"],
        startedIds(first),
        ["u2"],
        startedIds(second),
      ]);
    },
  );

  it.skipIf(!storageFor)(
    "stay out of the provider request on the next turn",
    async () => {
      const { first, model } = await twoPersistedTurns(
        storageFor!(storageDir()),
      );

      const history = model.seenMessages[model.seenMessages.length - 1]!;
      expect(history.map((message) => messageIdsOf(message))).toEqual([
        ["u1"],
        startedIds(first),
        ["u2"],
      ]);
      const wire = JSON.stringify(bedrockRequest(history).messages);
      expect(wire).not.toContain('"metadata"');
      for (const id of ["u1", "u2", ...startedIds(first)]) {
        expect(wire).not.toContain(id);
      }
    },
  );
});

describe("AguiMessageIds", () => {
  it("records each streamed text message once, in stream order", () => {
    const messageIds = new AguiMessageIds();
    const message = new StrandsMessage({ role: "assistant", content: [] });

    for (const id of ["a", "a", "b", "b", "a"]) messageIds.addStreamedId(id);
    messageIds.writeStreamedIdsTo(message);

    expect(messageIdsOf(message)).toEqual(["a", "b", "a"]);
  });

  it("starts the next model message from no ids", () => {
    const messageIds = new AguiMessageIds();
    const message = new StrandsMessage({ role: "assistant", content: [] });

    messageIds.addStreamedId("a");
    messageIds.clearStreamedIds();
    messageIds.addStreamedId("a");
    messageIds.writeStreamedIdsTo(message);

    expect(messageIdsOf(message)).toEqual(["a"]);
  });

  it("leaves the prompt alone without a prompt id", () => {
    expect(new AguiMessageIds().addPromptIdTo("hello")).toBe("hello");
  });

  it("leaves a prompt alone that Strands would add no message for", () => {
    const messageIds = new AguiMessageIds();
    messageIds.setPromptId("u1");
    const empty: ContentBlock[] = [];
    const malformed = { text: "not content" };

    expect(messageIds.addPromptIdTo(empty)).toBe(empty);
    expect(messageIds.addPromptIdTo(malformed)).toBe(malformed);
    expect(messageIds.addPromptIdTo(undefined)).toBeUndefined();
  });
});

describe("withAguiMessageIds", () => {
  it("keeps everything else the metadata holds, and changes none of it", () => {
    const metadata = {
      usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 },
      custom: {
        app: { note: "kept" },
        "ag-ui": { attachments: [{ index: 0, type: "image", filename: "a" }] },
      },
    };
    const before = structuredClone(metadata);
    const ids = ["m1"];

    const recorded = withAguiMessageIds(metadata, ids);
    ids.push("m2");

    expect(recorded).toEqual({
      usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 },
      custom: {
        app: { note: "kept" },
        "ag-ui": {
          attachments: [{ index: 0, type: "image", filename: "a" }],
          messageIds: ["m1"],
        },
      },
    });
    expect(metadata).toEqual(before);
  });

  it("starts the metadata when the message has none", () => {
    expect(withAguiMessageIds(undefined, [])).toEqual({
      custom: { "ag-ui": { messageIds: [] } },
    });
  });
});
