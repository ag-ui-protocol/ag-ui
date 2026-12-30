import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BaseClient,
  type Client,
  type ThreadStream,
} from "@langchain/langgraph-sdk/client";
import { LangGraphAgent } from "../agent";

/**
 * Every way the agent's own client can send a request, listed from the client
 * itself. A method the LangGraph SDK adds is in no table below, so the
 * "covers" tests fail until it is added to one.
 */

/** The names of an object's methods and getters, up to `stop`'s own. */
function memberNames(target: object, stop: object) {
  const names = new Set<string>();
  const inherited = new Set(Object.getOwnPropertyNames(stop));
  for (
    let proto = Object.getPrototypeOf(target);
    proto !== null && proto !== stop;
    proto = Object.getPrototypeOf(proto)
  ) {
    for (const name of Object.getOwnPropertyNames(proto)) {
      if (!inherited.has(name)) names.add(name);
    }
  }
  return [...names];
}

/** `threads.get`, `runs.stream`, ... for every client the client holds. */
function clientMethods(client: Client) {
  return Object.entries(client).flatMap(([name, value]) =>
    value instanceof BaseClient
      ? memberNames(value, BaseClient.prototype).map((m) => `${name}.${m}`)
      : [],
  );
}

/** `messages`, `submitRun`, `run.start`, ... for a thread stream. */
function threadMembers(thread: ThreadStream) {
  const modules = Object.entries(thread).flatMap(([name, value]) =>
    typeof value === "object" && value !== null
      ? Object.entries(value)
          .filter(([, member]) => typeof member === "function")
          .map(([member]) => `${name}.${member}`)
      : [],
  );
  return [...memberNames(thread, Object.prototype), ...modules];
}

async function drain(stream: AsyncIterable<unknown>) {
  for await (const _part of stream) {
    // Read to the end; the parts are not under test.
  }
}

const threadStreamOptions = { assistantId: "a1", maxReconnectAttempts: 0 };

const clientCalls: Record<string, (client: Client) => unknown> = {
  "assistants.get": (c) => c.assistants.get("a1"),
  "assistants.getGraph": (c) => c.assistants.getGraph("a1"),
  "assistants.getSchemas": (c) => c.assistants.getSchemas("a1"),
  "assistants.getSubgraphs": (c) => c.assistants.getSubgraphs("a1"),
  "assistants.create": (c) => c.assistants.create({ graphId: "g" }),
  "assistants.update": (c) => c.assistants.update("a1", { graphId: "g" }),
  "assistants.delete": (c) => c.assistants.delete("a1"),
  "assistants.search": (c) => c.assistants.search(),
  "assistants.count": (c) => c.assistants.count(),
  "assistants.getVersions": (c) => c.assistants.getVersions("a1"),
  "assistants.setLatest": (c) => c.assistants.setLatest("a1", 1),
  "threads.get": (c) => c.threads.get("t1"),
  "threads.create": (c) => c.threads.create(),
  "threads.copy": (c) => c.threads.copy("t1"),
  "threads.update": (c) => c.threads.update("t1", { metadata: {} }),
  "threads.delete": (c) => c.threads.delete("t1"),
  "threads.prune": (c) => c.threads.prune(["t1"]),
  "threads.search": (c) => c.threads.search(),
  "threads.count": (c) => c.threads.count(),
  "threads.getState": (c) => c.threads.getState("t1"),
  "threads.updateState": (c) => c.threads.updateState("t1", { values: {} }),
  "threads.patchState": (c) => c.threads.patchState("t1", {}),
  "threads.getHistory": (c) => c.threads.getHistory("t1"),
  "threads.joinStream": (c) => drain(c.threads.joinStream("t1")),
  // Opening a thread stream sends nothing by itself; its first command does.
  "threads.stream": (c) =>
    c.threads.stream(threadStreamOptions).submitRun({ input: {} }),
  "runs.stream": (c) => drain(c.runs.stream("t1", "a1", { input: {} })),
  "runs.create": (c) => c.runs.create("t1", "a1"),
  "runs.createBatch": (c) => c.runs.createBatch([{ assistantId: "a1" }]),
  "runs.wait": (c) => c.runs.wait("t1", "a1"),
  "runs.list": (c) => c.runs.list("t1"),
  "runs.get": (c) => c.runs.get("t1", "r1"),
  "runs.cancel": (c) => c.runs.cancel("t1", "r1"),
  "runs.cancelMany": (c) =>
    c.runs.cancelMany({ threadId: "t1", runIds: ["r1"] }),
  "runs.join": (c) => c.runs.join("t1", "r1"),
  "runs.joinStream": (c) => drain(c.runs.joinStream("t1", "r1")),
  "runs.delete": (c) => c.runs.delete("t1", "r1"),
  "crons.createForThread": (c) =>
    c.crons.createForThread("t1", "a1", { schedule: "0 0 * * *" }),
  "crons.create": (c) => c.crons.create("a1", { schedule: "0 0 * * *" }),
  "crons.update": (c) => c.crons.update("c1", { schedule: "0 0 * * *" }),
  "crons.delete": (c) => c.crons.delete("c1"),
  "crons.search": (c) => c.crons.search(),
  "crons.count": (c) => c.crons.count(),
  "store.putItem": (c) => c.store.putItem(["n"], "k", {}),
  "store.getItem": (c) => c.store.getItem(["n"], "k"),
  "store.deleteItem": (c) => c.store.deleteItem(["n"], "k"),
  "store.searchItems": (c) => c.store.searchItems(["n"]),
  "store.listNamespaces": (c) => c.store.listNamespaces(),
  "~ui.getComponent": (c) => c["~ui"].getComponent("a1", "g"),
};

const respond = { interrupt_id: "i1", namespace: [], response: "yes" };

// Reading a projection opens its event stream. The projections are thenable
// or endless, so they are read and not returned.
const threadCalls: Record<string, (thread: ThreadStream) => unknown> = {
  submitRun: (t) => t.submitRun({ input: {} }),
  respondInput: (t) => t.respondInput(respond),
  startLifecycleWatcher: (t) => t.startLifecycleWatcher(),
  subscribe: (t) => t.subscribe(["values"]),
  "run.start": (t) => t.run.start({ input: {} }),
  "agent.getTree": (t) => t.agent.getTree(),
  "input.respond": (t) => t.input.respond(respond),
  "input.inject": (t) =>
    t.input.inject({
      namespace: [],
      message: { role: "user", content: "hi" },
    }),
  "state.get": (t) => t.state.get({ namespace: [] }),
  "state.listCheckpoints": (t) => t.state.listCheckpoints({ namespace: [] }),
  "state.fork": (t) => t.state.fork({ checkpoint_id: "c1" }),
  messages: (t) => void t.messages,
  values: (t) => void t.values,
  toolCalls: (t) => void t.toolCalls,
  subgraphs: (t) => void t.subgraphs,
  subagents: (t) => void t.subagents,
  audio: (t) => void t.audio,
  images: (t) => void t.images,
  video: (t) => void t.video,
  files: (t) => void t.files,
  output: (t) => void t.output,
  extensions: (t) => void t.extensions.progress,
};

/** Members of a thread stream that send no request. */
const sendNothingByDesign = ["onEvent", "onError", "close"];

const cleanups: (() => Promise<unknown> | void)[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A server that answers everything, and records what it received. */
async function startServer() {
  const requests: string[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    requests.push(`${req.method} ${req.url}`);
    req.resume();
    const path = req.url?.split("?")[0] ?? "";
    const isStream = path.endsWith("/stream") || path.endsWith("/events");
    res.writeHead(200, {
      "Content-Type": isStream ? "text/event-stream" : "application/json",
    });
    res.end(isStream ? "event: end\ndata: null\n\n" : "[]");
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  cleanups.push(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("expected the server to listen on a TCP port");
  }
  return { origin: `http://127.0.0.1:${address.port}`, requests };
}

/**
 * The subgraphs and subagents projections leave a failed subscription as an
 * unhandled rejection in the SDK. It is not under test here.
 */
function ignoreUnhandledRejections() {
  const listeners = process.listeners("unhandledRejection");
  const ignore = () => {};
  process.removeAllListeners("unhandledRejection");
  process.on("unhandledRejection", ignore);
  cleanups.push(async () => {
    // Rejections are reported after the microtask queue drains.
    await new Promise((resolve) => setImmediate(resolve));
    process.off("unhandledRejection", ignore);
    for (const listener of listeners) {
      process.on("unhandledRejection", listener);
    }
  });
}

/** Makes the call. Whether it succeeds is not under test, only what it sends. */
function start(call: () => unknown) {
  Promise.resolve()
    .then(call)
    .catch(() => {});
}

const everyCall: Record<string, (client: Client) => unknown> = {
  ...clientCalls,
  ...Object.fromEntries(
    Object.entries(threadCalls).map(([name, call]) => [
      `a thread stream's ${name}`,
      (client: Client) => {
        const thread = client.threads.stream("t1", threadStreamOptions);
        cleanups.push(() => thread.close());
        return call(thread);
      },
    ]),
  ),
};

describe("the requests of LangGraphAgent's own client", () => {
  const { client } = new LangGraphAgent({
    graphId: "g",
    deploymentUrl: "http://127.0.0.1:1",
  });

  it("covers every method of the client", () => {
    expect(clientMethods(client).sort()).toEqual(
      Object.keys(clientCalls).sort(),
    );
  });

  it("covers every member of a thread stream", () => {
    const thread = client.threads.stream("t1", threadStreamOptions);

    expect(threadMembers(thread).sort()).toEqual(
      [...Object.keys(threadCalls), ...sendNothingByDesign].sort(),
    );
  });

  for (const [name, call] of Object.entries(everyCall)) {
    // Shows that the call sends a request at all, so that sending none below
    // is the refusal's doing.
    it(`${name} sends a request where fetch honors redirect: "manual"`, async () => {
      ignoreUnhandledRejections();
      const { origin, requests } = await startServer();
      const agent = new LangGraphAgent({ graphId: "g", deploymentUrl: origin });

      start(() => call(agent.client));

      await vi.waitFor(() => expect(requests).not.toEqual([]), 5000);
    });

    it(`${name} sends nothing where fetch follows redirects itself`, async () => {
      ignoreUnhandledRejections();
      const { origin, requests } = await startServer();
      const realFetch = globalThis.fetch;
      const following = vi.fn((input: string | URL | Request, init = {}) =>
        realFetch(input, { ...init, redirect: "follow" }),
      );
      vi.stubGlobal("fetch", following);
      let runtimeChecks = 0;
      vi.stubGlobal("navigator", {
        get product() {
          runtimeChecks += 1;
          return "ReactNative";
        },
      });
      const agent = new LangGraphAgent({ graphId: "g", deploymentUrl: origin });

      start(() => call(agent.client));

      // Until the call was refused, or sent.
      await vi.waitFor(
        () =>
          expect(runtimeChecks + following.mock.calls.length).toBeGreaterThan(
            0,
          ),
        5000,
      );
      await new Promise((resolve) => setImmediate(resolve));
      expect(following).not.toHaveBeenCalled();
      expect(requests).toEqual([]);
    });
  }
});
