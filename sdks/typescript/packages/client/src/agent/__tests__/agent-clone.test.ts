import { AbstractAgent } from "../agent";
import { HttpAgent } from "../http";
import { BaseEvent, Message, RunAgentInput } from "@ag-ui/core";
import { EMPTY, Observable, Subscriber } from "rxjs";
import { EventType, RunStartedEvent } from "@ag-ui/core";

class CloneableTestAgent extends AbstractAgent {
  constructor() {
    super({
      agentId: "test-agent",
      description: "Cloneable test agent",
      threadId: "thread-test",
      initialMessages: [
        {
          id: "msg-1",
          role: "user",
          content: "Hello world",
          toolCalls: [],
        } as Message,
      ],
      initialState: { stage: "initial" },
    });
  }

  run(_: RunAgentInput): Observable<BaseEvent> {
    return EMPTY as Observable<BaseEvent>;
  }
}

describe("AbstractAgent cloning", () => {
  it("clones subclass instances with independent state", () => {
    const agent = new CloneableTestAgent();

    const cloned = agent.clone() as CloneableTestAgent;

    expect(cloned).toBeInstanceOf(CloneableTestAgent);
    expect(cloned).not.toBe(agent);
    expect(cloned.agentId).toBe(agent.agentId);
    expect(cloned.threadId).toBe(agent.threadId);
    expect(cloned.messages).toEqual(agent.messages);
    expect(cloned.messages).not.toBe(agent.messages);
    expect(cloned.state).toEqual(agent.state);
    expect(cloned.state).not.toBe(agent.state);
  });

  it("keeps public methods bound on new and cloned agents", () => {
    const agent = new CloneableTestAgent();

    for (const target of [agent, agent.clone()]) {
      const { subscribe, use, addMessage, addMessages, setMessages, setState } = target;
      const subscription = subscribe({});

      expect(use((input: RunAgentInput, next: AbstractAgent) => next.run(input))).toBe(target);
      addMessage({ id: "msg-2", role: "user", content: "Second" });
      addMessages([{ id: "msg-3", role: "user", content: "Third" }]);
      setMessages([{ id: "msg-4", role: "user", content: "Fourth" }]);
      setState({ stage: "updated" });

      expect(target.messages).toHaveLength(1);
      expect(target.messages[0].id).toBe("msg-4");
      expect(target.state).toEqual({ stage: "updated" });
      subscription.unsubscribe();
    }
  });

  it("binds subclass overrides", () => {
    class OverridingAgent extends CloneableTestAgent {
      calls = 0;

      override addMessage(message: Message) {
        this.calls++;
        super.addMessage(message);
      }
    }

    const agent = new OverridingAgent();
    const { addMessage } = agent;

    addMessage({ id: "msg-2", role: "user", content: "Second" });

    expect(agent.calls).toBe(1);
    expect(agent.messages).toHaveLength(2);
  });
});

describe("destructured run and lifecycle methods", () => {
  class RunningTestAgent extends CloneableTestAgent {
    run(input: RunAgentInput): Observable<BaseEvent> {
      return new Observable<BaseEvent>((subscriber) => {
        subscriber.next({
          type: EventType.RUN_STARTED,
          threadId: input.threadId,
          runId: input.runId,
        } as RunStartedEvent);
        subscriber.next({
          type: EventType.TEXT_MESSAGE_START,
          messageId: "reply",
          role: "assistant",
        } as BaseEvent);
        subscriber.next({
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: "reply",
          delta: "Hi",
        } as BaseEvent);
        subscriber.next({
          type: EventType.TEXT_MESSAGE_END,
          messageId: "reply",
        } as BaseEvent);
        subscriber.next({
          type: EventType.RUN_FINISHED,
          threadId: input.threadId,
          runId: input.runId,
        } as BaseEvent);
        subscriber.complete();
      });
    }
  }

  it("runs through a destructured runAgent on new and cloned agents", async () => {
    const agent = new RunningTestAgent();

    const targets: AbstractAgent[] = [agent, agent.clone()];
    for (const target of targets) {
      const { runAgent } = target;

      const { newMessages } = await runAgent();

      expect(newMessages.map((m) => [m.id, m.content])).toEqual([["reply", "Hi"]]);
      expect(target.messages.at(-1)?.id).toBe("reply");
    }
    // The clone's run did not write into the original.
    expect(agent.messages.filter((m) => m.id === "reply")).toHaveLength(1);
  });

  it("clones through a destructured clone", () => {
    const agent = new RunningTestAgent();
    const { clone } = agent;

    const cloned = clone();

    expect(cloned).toBeInstanceOf(RunningTestAgent);
    expect(cloned).not.toBe(agent);
  });

  it("aborts the HttpAgent's own run through a destructured abortRun", () => {
    const agent = new HttpAgent({ url: "https://example.com/agent" });
    const cloned = agent.clone() as HttpAgent;

    // HttpAgent's override is the one bound, and each copy aborts its own run.
    const { abortRun } = cloned;
    abortRun();

    expect(cloned.abortController.signal.aborted).toBe(true);
    expect(agent.abortController.signal.aborted).toBe(false);

    agent.abortRun.call(undefined);
    expect(agent.abortController.signal.aborted).toBe(true);
  });
});

describe("HttpAgent cloning", () => {
  it("produces a new HttpAgent with cloned configuration and abort controller", () => {
    const httpAgent = new HttpAgent({
      url: "https://example.com/agent",
      headers: { Authorization: "Bearer token" },
      threadId: "thread-http",
      initialMessages: [
        {
          id: "msg-http",
          role: "assistant",
          content: "response",
          toolCalls: [],
        } as Message,
      ],
      initialState: { status: "ready" },
    });

    httpAgent.abortController.abort("cancelled");

    const cloned = httpAgent.clone() as HttpAgent;

    expect(cloned).toBeInstanceOf(HttpAgent);
    expect(cloned).not.toBe(httpAgent);
    expect(cloned.url).toBe(httpAgent.url);
    expect(cloned.headers).toEqual(httpAgent.headers);
    expect(cloned.headers).not.toBe(httpAgent.headers);
    expect(cloned.messages).toEqual(httpAgent.messages);
    expect(cloned.messages).not.toBe(httpAgent.messages);
    expect(cloned.state).toEqual(httpAgent.state);
    expect(cloned.state).not.toBe(httpAgent.state);
    expect(cloned.abortController).not.toBe(httpAgent.abortController);
    expect(cloned.abortController).toBeInstanceOf(AbortController);
    expect(cloned.abortController.signal.aborted).toBe(true);
    expect(cloned.abortController.signal.reason).toBe("cancelled");
  });
});

/**
 * clone() builds the copy with Object.create, so field initializers never run
 * on it: a field the constructor sets and clone() doesn't copy is simply
 * absent. Code that compares an agent with its clone by own keys (to catch a
 * subclass whose clone() drops its state) then reports the base class itself.
 */
describe("clone() field coverage", () => {
  const missingOnClone = (agent: AbstractAgent) => {
    const cloned = agent.clone();
    return Object.keys(agent).filter((key) => !Object.prototype.hasOwnProperty.call(cloned, key));
  };

  it("gives an AbstractAgent clone every own field a fresh instance has", () => {
    expect(missingOnClone(new CloneableTestAgent())).toEqual([]);
  });

  it("gives an HttpAgent clone every own field a fresh instance has", () => {
    expect(missingOnClone(new HttpAgent({ url: "https://example.com/agent" }))).toEqual([]);
  });
});

/**
 * A clone manages its own active run. Detaching one agent must not detach
 * another agent, including the source from which it was cloned.
 */
describe("a clone's in-flight runs", () => {
  interface Opened {
    owner: AbstractAgent;
    subscriber: Subscriber<BaseEvent>;
    tornDown: boolean;
  }
  /** Module-scoped, because a clone gets none of the source's own fields. */
  let opened: Opened[] = [];

  class HangingAgent extends AbstractAgent {
    run(input: RunAgentInput): Observable<BaseEvent> {
      return new Observable<BaseEvent>((subscriber) => {
        const entry: Opened = { owner: this, subscriber, tornDown: false };
        opened.push(entry);
        const started: RunStartedEvent = {
          type: EventType.RUN_STARTED,
          threadId: input.threadId,
          runId: input.runId,
        };
        subscriber.next(started);
        return () => {
          entry.tornDown = true;
        };
      });
    }
  }

  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

  async function waitForOpen(owner: AbstractAgent): Promise<Opened> {
    for (let attempt = 0; attempt < 200; attempt++) {
      const entry = opened.find((candidate) => candidate.owner === owner);
      if (entry) return entry;
      await tick();
    }
    throw new Error("the run never opened");
  }

  beforeEach(() => {
    opened = [];
  });

  it("detaches on the clone without touching the source, and vice versa", async () => {
    const source = new HangingAgent();
    const cloned = source.clone();

    const sourceRun = source.runAgent({ runId: "clone-source" });
    const sourceEntry = await waitForOpen(source);
    const clonedRun = cloned.runAgent({ runId: "clone-copy" });
    const clonedEntry = await waitForOpen(cloned);

    // Two distinct runs, one per agent.
    expect(sourceEntry).not.toBe(clonedEntry);

    await cloned.detachActiveRun();
    expect(clonedEntry.tornDown).toBe(true);
    expect(sourceEntry.tornDown).toBe(false);
    await clonedRun;

    await source.detachActiveRun();
    expect(sourceEntry.tornDown).toBe(true);
    await sourceRun;
  });

  it("does not inherit the source's active run", async () => {
    const source = new HangingAgent();
    const sourceRun = source.runAgent({ runId: "clone-source-2" });
    const sourceEntry = await waitForOpen(source);

    // Cloning while a run is in flight must not give the clone its handle.
    const cloned = source.clone();
    await cloned.detachActiveRun();

    expect(sourceEntry.tornDown).toBe(false);

    await source.detachActiveRun();
    expect(sourceEntry.tornDown).toBe(true);
    await sourceRun;
  });
});
