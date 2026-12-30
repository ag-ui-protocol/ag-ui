import { describe, expect, it } from "vitest";
import { EventType, type BaseEvent, type RunAgentInput } from "@ag-ui/client";
import { map, type Observable } from "rxjs";
import { MastraAgent, type MastraAgentConfig } from "../mastra";
import {
  FakeLocalAgent,
  collectEvents,
  makeInput,
  makeLocalMastraAgent,
} from "./helpers";

const STREAM_CHUNKS = [
  { type: "text-delta", payload: { text: "Hello" } },
  { type: "finish", payload: { finishReason: "stop" } },
];

function textDeltas(events: BaseEvent[]): string[] {
  return events
    .filter((event) => event.type === EventType.TEXT_MESSAGE_CHUNK)
    .map((event) => (event as { delta?: string }).delta ?? "");
}

function prefixDeltas(prefix: string) {
  return (event: BaseEvent): BaseEvent =>
    event.type === EventType.TEXT_MESSAGE_CHUNK
      ? {
          ...event,
          delta: `${prefix}${(event as { delta?: string }).delta ?? ""}`,
        }
      : event;
}

class TaggedAgent extends MastraAgent {
  protected override constructClone(config: MastraAgentConfig): TaggedAgent {
    return new TaggedAgent(config);
  }

  run(input: RunAgentInput): Observable<BaseEvent> {
    return super.run(input).pipe(map(prefixDeltas("[demo] ")));
  }
}

class DeepTaggedAgent extends TaggedAgent {
  protected override constructClone(
    config: MastraAgentConfig,
  ): DeepTaggedAgent {
    return new DeepTaggedAgent(config);
  }
}

class PrefixedAgent extends MastraAgent {
  constructor(
    config: MastraAgentConfig,
    private readonly prefix: string,
  ) {
    super(config);
  }

  protected override constructClone(config: MastraAgentConfig): PrefixedAgent {
    return new PrefixedAgent(config, this.prefix);
  }

  run(input: RunAgentInput): Observable<BaseEvent> {
    return super.run(input).pipe(map(prefixDeltas(this.prefix)));
  }
}

describe("MastraAgent.clone()", () => {
  it("runs a middleware registered with use() on the clone as well", async () => {
    const agent = makeLocalMastraAgent();
    const seen: string[] = [];
    agent.use((input, next) => {
      seen.push(input.runId);
      return next.run(input);
    });

    const cloned = agent.clone();

    await agent.runAgent({ runId: "run-original" });
    await cloned.runAgent({ runId: "run-clone" });

    expect(seen).toEqual(["run-original", "run-clone"]);
  });

  it("keeps the clone's middlewares independent of the original's", async () => {
    const agent = makeLocalMastraAgent();
    const seen: string[] = [];
    agent.use((input, next) => {
      seen.push(`first:${input.runId}`);
      return next.run(input);
    });
    const cloned = agent.clone();
    cloned.use((input, next) => {
      seen.push(`second:${input.runId}`);
      return next.run(input);
    });

    await agent.runAgent({ runId: "run-original" });
    await cloned.runAgent({ runId: "run-clone" });

    expect(seen).toEqual([
      "first:run-original",
      "first:run-clone",
      "second:run-clone",
    ]);
  });

  it("keeps a subclass prototype and its run() override on the clone", async () => {
    const agent = new TaggedAgent({
      agentId: "tagged",
      agent: new FakeLocalAgent({ streamChunks: STREAM_CHUNKS }) as any,
    });

    const cloned = agent.clone();

    expect(cloned).toBeInstanceOf(TaggedAgent);
    expect(textDeltas(await collectEvents(agent, makeInput()))).toEqual([
      "[demo] Hello",
    ]);
    await cloned.runAgent({ runId: "tagged-run" });
    expect(cloned.messages).toContainEqual(
      expect.objectContaining({ role: "assistant", content: "[demo] Hello" }),
    );
  });

  it("clones a legacy subclass without replaying its constructor", async () => {
    class LegacyAgent extends MastraAgent {
      constructor(config: MastraAgentConfig, dependency: string) {
        super(config);
        if (!dependency) throw new Error("Missing dependency");
      }
    }

    const agent = new LegacyAgent(
      { agent: new FakeLocalAgent({ streamChunks: STREAM_CHUNKS }) as any },
      "required",
    );
    const cloned = agent.clone();
    expect(cloned).not.toBe(agent);
    expect(textDeltas(await collectEvents(cloned, makeInput()))).toEqual([
      "Hello",
    ]);
  });

  it("allows a clone override with a concrete return type", () => {
    class CustomAgent extends MastraAgent {
      constructor(private readonly settings: MastraAgentConfig) {
        super(settings);
      }

      override clone(): CustomAgent {
        return new CustomAgent(this.settings);
      }
    }

    const agent = new CustomAgent({ agent: new FakeLocalAgent() as any });
    expect(agent.clone()).toBeInstanceOf(CustomAgent);
  });

  it("aborts the clone without closing the original run", () => {
    const agent = new TaggedAgent({ agent: new FakeLocalAgent() as any });
    const cloned = agent.clone();
    const original = agent.run(makeInput({ runId: "original" })).subscribe();
    const copy = cloned.run(makeInput({ runId: "copy" })).subscribe();
    try {
      cloned.abortRun();
      expect(copy.closed).toBe(true);
      expect(original.closed).toBe(false);
    } finally {
      copy.unsubscribe();
      original.unsubscribe();
    }
  });

  it("keeps a grandchild subclass prototype on the clone", async () => {
    const agent = new DeepTaggedAgent({
      agentId: "deep-tagged",
      agent: new FakeLocalAgent({ streamChunks: STREAM_CHUNKS }) as any,
    });

    const cloned = agent.clone();

    expect(cloned).toBeInstanceOf(DeepTaggedAgent);
    expect(textDeltas(await collectEvents(cloned, makeInput()))).toEqual([
      "[demo] Hello",
    ]);
  });

  it("lets a subclass construct its clone and keeps the copied fields", async () => {
    const agent = new PrefixedAgent(
      {
        agentId: "prefixed",
        agent: new FakeLocalAgent({ streamChunks: STREAM_CHUNKS }) as any,
      },
      "[p] ",
    );
    agent.headers = { "x-test": "1" };
    const seen: string[] = [];
    agent.use((input, next) => {
      seen.push(input.runId);
      return next.run(input);
    });

    const cloned = agent.clone();
    const input = makeInput();

    expect(cloned).toBeInstanceOf(PrefixedAgent);
    expect(cloned.agentId).toBe("prefixed");
    expect(cloned.headers).toEqual({ "x-test": "1" });
    expect(cloned.headers).not.toBe(agent.headers);
    expect(textDeltas(await collectEvents(cloned, input))).toEqual([
      "[p] Hello",
    ]);
    await cloned.runAgent({ runId: "run-clone" });
    expect(seen).toEqual(["run-clone"]);
  });
});
