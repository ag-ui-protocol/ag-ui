import type { BaseEvent, Message, RunAgentInput } from "@ag-ui/client";
import { EventType, PROTOCOL_VERSION } from "@ag-ui/client";
import { Role } from "@a2a-js/sdk";
import type {
  SendMessageRequest,
  SendMessageResult,
  StreamResponse,
} from "@a2a-js/sdk";
import type { RequestOptions } from "@a2a-js/sdk/client";
import { A2AAgent } from "../agent";
import { createA2AClientFactory } from "../client";

const createMessage = (message: Partial<Message>): Message => message as Message;

const textMessage = (messageId: string, text: string) => ({
  messageId,
  contextId: "",
  taskId: "",
  role: Role.ROLE_AGENT,
  parts: [
    {
      content: { $case: "text" as const, value: text },
      filename: "",
      mediaType: "text/plain",
      metadata: undefined,
    },
  ],
  metadata: undefined,
  extensions: [],
  referenceTaskIds: [],
});

class FakeA2AClient {
  readonly streamCalls: Array<{
    params: SendMessageRequest;
    options?: RequestOptions;
  }> = [];
  readonly sendCalls: Array<{
    params: SendMessageRequest;
    options?: RequestOptions;
  }> = [];

  constructor(
    readonly behaviour: {
      stream?: (
        params: SendMessageRequest,
        options?: RequestOptions,
      ) => AsyncGenerator<StreamResponse, void, undefined>;
      send?: (
        params: SendMessageRequest,
        options?: RequestOptions,
      ) => Promise<SendMessageResult>;
    } = {},
  ) {}

  sendMessageStream(params: SendMessageRequest, options?: RequestOptions) {
    this.streamCalls.push({ params, options });
    if (!this.behaviour.stream) {
      throw new Error("Streaming not configured");
    }
    return this.behaviour.stream(params, options);
  }

  async sendMessage(params: SendMessageRequest, options?: RequestOptions) {
    this.sendCalls.push({ params, options });
    if (!this.behaviour.send) {
      throw new Error("sendMessage not configured");
    }
    return this.behaviour.send(params, options);
  }
}

describe("A2AAgent", () => {
  it("streams v1.0 responses and records assistant messages", async () => {
    const fakeClient = new FakeA2AClient({
      stream: async function* () {
        yield {
          payload: {
            $case: "message",
            value: textMessage("resp-1", "Hello from stream"),
          },
        };
      },
    });

    const agent = new A2AAgent({
      a2aClient: fakeClient as any,
      initialMessages: [
        createMessage({
          id: "user-1",
          role: "user",
          content: "Hi there",
        }),
      ],
    });

    const result = await agent.runAgent();

    expect(result.result).toBeUndefined();
    expect(result.newMessages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: "assistant",
          content: "Hello from stream",
        }),
      ]),
    );
  });

  it("declares the protocol version on RUN_STARTED", async () => {
    const fakeClient = new FakeA2AClient({
      stream: async function* () {
        yield {
          payload: {
            $case: "message",
            value: textMessage("resp-1", "Hi"),
          },
        };
      },
    });
    const agent = new A2AAgent({
      a2aClient: fakeClient as any,
      initialMessages: [
        createMessage({ id: "user-1", role: "user", content: "Hi there" }),
      ],
    });

    const events: any[] = [];
    await agent.runAgent(undefined, {
      onEvent: ({ event }) => void events.push(event),
    });

    const runStarted = events.find((event) => event.type === "RUN_STARTED");
    expect(runStarted?.protocolVersion).toBe(PROTOCOL_VERSION);
  });

  it("clones without mutating the shared client and isolates headers", async () => {
    const fakeClient = new FakeA2AClient({
      stream: async function* () {
        yield {
          payload: {
            $case: "message",
            value: textMessage("resp-1", "ok"),
          },
        };
      },
    });
    const originalSend = fakeClient.sendMessage;
    const originalStream = fakeClient.sendMessageStream;

    const agent = new A2AAgent({
      a2aClient: fakeClient as any,
      headers: { "X-Base": "shared" },
      initialMessages: [
        createMessage({ id: "user-1", role: "user", content: "Hi there" }),
      ],
    });

    expect(fakeClient.sendMessage).toBe(originalSend);
    expect(fakeClient.sendMessageStream).toBe(originalStream);

    const cloneA = agent.clone();
    const cloneB = agent.clone();
    cloneA.headers["Authorization"] = "Bearer token-a";
    cloneB.headers["Authorization"] = "Bearer token-b";

    expect(agent.headers["Authorization"]).toBeUndefined();
    expect(cloneA.messages).toEqual(agent.messages);

    await Promise.all([cloneA.runAgent(), cloneB.runAgent()]);

    expect(fakeClient.streamCalls).toHaveLength(2);
    expect(fakeClient.streamCalls[0].options?.serviceParameters).toEqual({
      "X-Base": "shared",
      Authorization: "Bearer token-a",
      "A2A-Extensions": "https://a2ui.org/a2a-extension/a2ui/v0.8",
    });
    expect(fakeClient.streamCalls[1].options?.serviceParameters).toEqual({
      "X-Base": "shared",
      Authorization: "Bearer token-b",
      "A2A-Extensions": "https://a2ui.org/a2a-extension/a2ui/v0.8",
    });
  });

  it("merges caller extension headers with the A2UI extension URI", async () => {
    const fakeClient = new FakeA2AClient({
      stream: async function* () {
        yield {
          payload: {
            $case: "message",
            value: textMessage("resp-1", "ok"),
          },
        };
      },
    });

    const agent = new A2AAgent({
      a2aClient: fakeClient as any,
      headers: {
        "X-A2A-Extensions": "https://example.com/ext/v1",
        Authorization: "Bearer secret",
      },
      initialMessages: [
        createMessage({ id: "user-1", role: "user", content: "Hi" }),
      ],
    });

    await agent.runAgent();

    expect(fakeClient.streamCalls[0].options?.serviceParameters).toEqual({
      Authorization: "Bearer secret",
      "A2A-Extensions":
        "https://example.com/ext/v1,https://a2ui.org/a2a-extension/a2ui/v0.8",
    });
  });

  it("falls back to blocking when streaming fails before emitting chunks", async () => {
    const fakeClient = new FakeA2AClient({
      stream: async function* () {
        throw new Error("Streaming unsupported");
      },
      send: async () => textMessage("resp-2", "Blocking response"),
    });

    const agent = new A2AAgent({
      a2aClient: fakeClient as any,
      initialMessages: [
        createMessage({ id: "user-1", role: "user", content: "Ping" }),
      ],
    });

    const result = await agent.runAgent();

    expect(result.result).toBeUndefined();
    expect(fakeClient.sendCalls).toHaveLength(1);
    expect(fakeClient.sendCalls[0].params.configuration?.returnImmediately).toBe(
      false,
    );
    expect(result.newMessages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: "assistant",
          content: "Blocking response",
        }),
      ]),
    );
  });

  it("does not fall back to blocking if streaming fails mid-stream", async () => {
    const fakeClient = new FakeA2AClient({
      stream: async function* () {
        yield {
          payload: {
            $case: "message",
            value: textMessage("resp-partial", "Partial"),
          },
        };
        throw new Error("Stream interrupted");
      },
      send: async () => textMessage("resp-dup", "Should not be called"),
    });

    const agent = new A2AAgent({
      a2aClient: fakeClient as any,
      initialMessages: [
        createMessage({ id: "user-1", role: "user", content: "Ping" }),
      ],
    });

    await expect(agent.runAgent()).rejects.toThrow("Stream interrupted");
    expect(fakeClient.sendCalls).toHaveLength(0);
  });

  it("throws when the A2A service reports an error", async () => {
    const fakeClient = new FakeA2AClient({
      stream: async function* () {
        throw new Error("Streaming unsupported");
      },
      send: async () => {
        throw new Error("Agent failure");
      },
    });

    const agent = new A2AAgent({
      a2aClient: fakeClient as any,
      initialMessages: [
        createMessage({ id: "user-1", role: "user", content: "Trouble" }),
      ],
    });

    await expect(agent.runAgent()).rejects.toThrow("Agent failure");
  });

  it("attaches forwardedProps.a2uiAction as a v1.0 data part with A2UI mediaType", async () => {
    const fakeClient = new FakeA2AClient({
      stream: async function* () {
        yield {
          payload: {
            $case: "message",
            value: textMessage("resp-ui", "Handled"),
          },
        };
      },
    });

    const agent = new A2AAgent({
      a2aClient: fakeClient as any,
      initialMessages: [
        createMessage({ id: "user-1", role: "user", content: "Click" }),
      ],
    });

    await agent.runAgent({
      forwardedProps: {
        a2uiAction: { userAction: { name: "submit", surfaceId: "s-1" } },
      },
    });

    const sentParts = fakeClient.streamCalls[0].params.message?.parts ?? [];
    expect(sentParts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          content: {
            $case: "data",
            value: { userAction: { name: "submit", surfaceId: "s-1" } },
          },
          mediaType: "application/json+a2ui",
          metadata: { mimeType: "application/json+a2ui" },
        }),
      ]),
    );
  });

  it("interoperates with an A2A v1.0 peer over JSON-RPC without mutating globalThis.fetch", async () => {
    const recordedRequests: Array<{
      url: string;
      headers: Record<string, string>;
      body?: any;
    }> = [];
    const customFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      if (!init?.method || init.method === "GET") {
        recordedRequests.push({ url, headers });
        return Response.json({
          name: "V1 Agent",
          description: "Speaks v1.0",
          version: "1.0.0",
          supportedInterfaces: [
            {
              url: "https://v1.example/rpc",
              protocolBinding: "JSONRPC",
              protocolVersion: "1.0",
              tenant: "",
            },
          ],
          capabilities: { streaming: true },
          defaultInputModes: ["text"],
          defaultOutputModes: ["text"],
          skills: [],
        });
      }

      const body = JSON.parse(String(init.body));
      recordedRequests.push({ url, headers, body });
      const ssePayload = JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          message: {
            messageId: "v1-reply",
            role: "ROLE_AGENT",
            parts: [{ text: "Hello from A2A v1.0" }],
          },
        },
      });
      return new Response(`data: ${ssePayload}\n\n`, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    });

    const originalGlobalFetch = globalThis.fetch;
    const agent = new A2AAgent({
      agentUrl: "https://v1.example",
      clientFactory: createA2AClientFactory({ fetchImpl: customFetch }),
      headers: { Authorization: "Bearer v1-token" },
      initialMessages: [
        createMessage({ id: "user-1", role: "user", content: "Hello v1" }),
      ],
    });

    const result = await agent.runAgent();

    expect(globalThis.fetch).toBe(originalGlobalFetch);
    expect(result.newMessages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: "assistant",
          content: "Hello from A2A v1.0",
        }),
      ]),
    );
    const rpcCall = recordedRequests.find((req) => req.body);
    expect(rpcCall?.url).toBe("https://v1.example/rpc");
    expect(rpcCall?.body.method).toBe("SendStreamingMessage");
    expect(rpcCall?.headers["a2a-version"]).toBe("1.0");
    expect(rpcCall?.headers["a2a-extensions"]).toBe(
      "https://a2ui.org/a2a-extension/a2ui/v0.8",
    );
    expect(rpcCall?.headers["authorization"]).toBe("Bearer v1-token");
  });

  it("interoperates with an A2A v0.3 peer via legacyCompat and /.well-known/agent.json fallback", async () => {
    const recordedRequests: Array<{
      url: string;
      headers: Record<string, string>;
      body?: any;
    }> = [];
    const customFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      if (!init?.method || init.method === "GET") {
        recordedRequests.push({ url, headers });
        if (url.endsWith("/.well-known/agent-card.json")) {
          return new Response("Not Found", { status: 404 });
        }
        return Response.json({
          name: "V0.3 Agent",
          description: "Speaks v0.3",
          url: "https://v03.example/rpc",
          version: "0.3.0",
          capabilities: { streaming: true },
          defaultInputModes: ["text"],
          defaultOutputModes: ["text"],
          skills: [],
        });
      }

      const body = JSON.parse(String(init.body));
      recordedRequests.push({ url, headers, body });
      const ssePayload = JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          kind: "message",
          messageId: "v03-reply",
          role: "agent",
          parts: [{ kind: "text", text: "Hello from A2A v0.3" }],
        },
      });
      return new Response(`data: ${ssePayload}\n\n`, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    });

    const agent = new A2AAgent({
      agentUrl: "https://v03.example",
      clientFactory: createA2AClientFactory({ fetchImpl: customFetch }),
      headers: { Authorization: "Bearer v03-token" },
      initialMessages: [
        createMessage({ id: "user-1", role: "user", content: "Hello v0.3" }),
      ],
    });

    const result = await agent.runAgent();

    expect(result.newMessages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: "assistant",
          content: "Hello from A2A v0.3",
        }),
      ]),
    );
    expect(recordedRequests.map((r) => r.url)).toEqual([
      "https://v03.example/.well-known/agent-card.json",
      "https://v03.example/.well-known/agent.json",
      "https://v03.example/rpc",
    ]);
    const rpcCall = recordedRequests[2];
    expect(rpcCall.body.method).toBe("message/stream");
    expect(rpcCall.headers["x-a2a-extensions"]).toBe(
      "https://a2ui.org/a2a-extension/a2ui/v0.8",
    );
    expect(rpcCall.headers["authorization"]).toBe("Bearer v03-token");
  });

  it("retries lazy client resolution after a transient card discovery failure", async () => {
    let attempts = 0;
    const customFetch: typeof fetch = vi.fn(async (_input, init) => {
      if (!init?.method || init.method === "GET") {
        attempts += 1;
        if (attempts === 1) {
          return new Response("Service Unavailable", { status: 503 });
        }
        return Response.json({
          name: "Recovering Agent",
          description: "Recovers on retry",
          version: "1.0.0",
          supportedInterfaces: [
            {
              url: "https://retry.example/rpc",
              protocolBinding: "JSONRPC",
              protocolVersion: "1.0",
              tenant: "",
            },
          ],
          capabilities: { streaming: false },
          defaultInputModes: ["text"],
          defaultOutputModes: ["text"],
          skills: [],
        });
      }
      const body = JSON.parse(String(init.body));
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          message: {
            messageId: "recovered-reply",
            role: "ROLE_AGENT",
            parts: [{ text: "Recovered" }],
          },
        },
      });
    });

    const agent = new A2AAgent({
      agentUrl: "https://retry.example",
      clientFactory: createA2AClientFactory({ fetchImpl: customFetch }),
      initialMessages: [
        createMessage({ id: "user-1", role: "user", content: "Try again" }),
      ],
    });

    await expect(agent.runAgent()).rejects.toThrow(/503/);
    const result = await agent.runAgent();
    expect(result.newMessages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: "assistant", content: "Recovered" }),
      ]),
    );
  });

  it("snapshots headers synchronously when run() is subscribed concurrently on the same instance", async () => {
    const fakeClient = new FakeA2AClient({
      stream: async function* () {
        yield {
          payload: {
            $case: "message",
            value: textMessage("resp-1", "ok"),
          },
        };
      },
    });

    const agent = new A2AAgent({
      a2aClient: fakeClient as any,
      headers: { Authorization: "Bearer token-1" },
    });

    const runInput = (runId: string) =>
      ({
        threadId: "t-1",
        runId,
        messages: [createMessage({ id: `u-${runId}`, role: "user", content: "Hi" })],
        tools: [],
        context: [],
        state: {},
        forwardedProps: {},
      }) as any;

    const collectRun = (runId: string) =>
      new Promise<void>((resolve, reject) => {
        agent.run(runInput(runId)).subscribe({
          error: reject,
          complete: resolve,
        });
      });

    const run1 = collectRun("r1");
    agent.headers.Authorization = "Bearer token-2";
    const run2 = collectRun("r2");

    await Promise.all([run1, run2]);

    expect(fakeClient.streamCalls).toHaveLength(2);
    expect(
      fakeClient.streamCalls[0].options?.serviceParameters?.Authorization,
    ).toBe("Bearer token-1");
    expect(
      fakeClient.streamCalls[1].options?.serviceParameters?.Authorization,
    ).toBe("Bearer token-2");
  });

  it("does not send SendMessage twice when streaming is false and the blocking request errors", async () => {
    let postCount = 0;
    const customFetch: typeof fetch = vi.fn(async (_input, init) => {
      if (!init?.method || init.method === "GET") {
        return Response.json({
          name: "Blocking Agent",
          description: "Non-streaming v1.0",
          version: "1.0.0",
          supportedInterfaces: [
            {
              url: "https://blocking.example/rpc",
              protocolBinding: "JSONRPC",
              protocolVersion: "1.0",
              tenant: "",
            },
          ],
          capabilities: { streaming: false },
          defaultInputModes: ["text/plain"],
          defaultOutputModes: ["text/plain"],
          skills: [],
        });
      }
      postCount += 1;
      const body = JSON.parse(String(init.body));
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        error: { code: -32000, message: "Backend failed" },
      });
    });

    const agent = new A2AAgent({
      agentUrl: "https://blocking.example",
      clientFactory: createA2AClientFactory({ fetchImpl: customFetch }),
      initialMessages: [
        createMessage({ id: "user-1", role: "user", content: "Run once" }),
      ],
    });

    await expect(agent.runAgent()).rejects.toThrow(/Backend failed/);
    expect(postCount).toBe(1);
  });

  it("only falls back from streaming to blocking on streaming-unsupported errors", async () => {
    const serverErrorClient = new FakeA2AClient({
      stream: async function* () {
        throw new Error("Internal server error 500");
      },
      send: async () => textMessage("dup", "Should not run"),
    });

    const errorAgent = new A2AAgent({
      a2aClient: serverErrorClient as any,
      initialMessages: [
        createMessage({ id: "user-1", role: "user", content: "Run once" }),
      ],
    });

    await expect(errorAgent.runAgent()).rejects.toThrow(
      "Internal server error 500",
    );
    expect(serverErrorClient.sendCalls).toHaveLength(0);

    const methods: string[] = [];
    const customFetch: typeof fetch = vi.fn(async (_input, init) => {
      if (!init?.method || init.method === "GET") {
        return Response.json({
          name: "Streaming Reject Agent",
          description: "Advertises streaming but rejects with -32004",
          version: "1.0.0",
          supportedInterfaces: [
            {
              url: "https://fallback.example/rpc",
              protocolBinding: "JSONRPC",
              protocolVersion: "1.0",
              tenant: "",
            },
          ],
          capabilities: { streaming: true },
          defaultInputModes: ["text/plain"],
          defaultOutputModes: ["text/plain"],
          skills: [],
        });
      }
      const body = JSON.parse(String(init.body));
      methods.push(body.method);
      if (body.method === "SendStreamingMessage") {
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          error: { code: -32004, message: "Unsupported operation" },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          message: {
            messageId: "fallback-reply",
            role: "ROLE_AGENT",
            parts: [{ text: "Fallback succeeded" }],
          },
        },
      });
    });

    const fallbackAgent = new A2AAgent({
      agentUrl: "https://fallback.example",
      clientFactory: createA2AClientFactory({ fetchImpl: customFetch }),
      initialMessages: [
        createMessage({ id: "user-1", role: "user", content: "Fallback test" }),
      ],
    });

    const result = await fallbackAgent.runAgent();
    expect(methods).toEqual(["SendStreamingMessage", "SendMessage"]);
    expect(result.newMessages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: "assistant",
          content: "Fallback succeeded",
        }),
      ]),
    );
  });

  it("filters out non-v1 interfaces when legacyCompat is false", async () => {
    const requestedUrls: string[] = [];
    const customFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      requestedUrls.push(url);
      if (!init?.method || init.method === "GET") {
        return Response.json({
          name: "Hybrid Agent",
          description: "0.3 JSONRPC first, 1.0 HTTP+JSON second",
          version: "1.0.0",
          supportedInterfaces: [
            {
              url: "https://hybrid.example/legacy-rpc",
              protocolBinding: "JSONRPC",
              protocolVersion: "0.3",
              tenant: "",
            },
            {
              url: "https://hybrid.example/v1-rest",
              protocolBinding: "HTTP+JSON",
              protocolVersion: "1.0",
              tenant: "",
            },
          ],
          capabilities: { streaming: false },
          defaultInputModes: ["text/plain"],
          defaultOutputModes: ["text/plain"],
          skills: [],
        });
      }
      return Response.json(
        {
          message: {
            messageId: "rest-v1-reply",
            role: "ROLE_AGENT",
            parts: [{ text: "Reached v1 REST" }],
          },
        },
        {
          status: 200,
          headers: { "Content-Type": "application/a2a+json" },
        },
      );
    });

    const agent = new A2AAgent({
      agentUrl: "https://hybrid.example",
      legacyCompat: false,
      clientFactory: createA2AClientFactory({
        legacyCompat: false,
        fetchImpl: customFetch,
      }),
      initialMessages: [
        createMessage({ id: "user-1", role: "user", content: "Strict v1" }),
      ],
    });

    const result = await agent.runAgent();
    expect(result.newMessages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: "assistant",
          content: "Reached v1 REST",
        }),
      ]),
    );
    expect(requestedUrls).not.toContain("https://hybrid.example/legacy-rpc");
    expect(
      requestedUrls.some((url) => url.startsWith("https://hybrid.example/v1-rest")),
    ).toBe(true);
  });

  it("preserves clientConfig.acceptedOutputModes and defaults to valid MIME types", async () => {
    const sentBodies: any[] = [];
    const makeFetch = (): typeof fetch =>
      vi.fn(async (_input, init) => {
        if (!init?.method || init.method === "GET") {
          return Response.json({
            name: "MIME Agent",
            description: "Checks acceptedOutputModes",
            version: "1.0.0",
            supportedInterfaces: [
              {
                url: "https://mime.example/rpc",
                protocolBinding: "JSONRPC",
                protocolVersion: "1.0",
                tenant: "",
              },
            ],
            capabilities: { streaming: false },
            defaultInputModes: ["text/plain"],
            defaultOutputModes: ["text/plain"],
            skills: [],
          });
        }
        const body = JSON.parse(String(init.body));
        sentBodies.push(body);
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            message: {
              messageId: "mime-reply",
              role: "ROLE_AGENT",
              parts: [{ text: "ok" }],
            },
          },
        });
      });

    const defaultAgent = new A2AAgent({
      agentUrl: "https://mime.example",
      clientFactory: createA2AClientFactory({ fetchImpl: makeFetch() }),
      initialMessages: [
        createMessage({ id: "user-1", role: "user", content: "Default modes" }),
      ],
    });
    await defaultAgent.runAgent();
    expect(sentBodies[0].params.configuration.acceptedOutputModes).toEqual([
      "text/plain",
      "application/json+a2ui",
    ]);

    const configuredAgent = new A2AAgent({
      agentUrl: "https://mime.example",
      clientFactory: createA2AClientFactory({
        fetchImpl: makeFetch(),
        clientConfig: {
          acceptedOutputModes: ["text/markdown", "application/json+a2ui"],
        },
      }),
      initialMessages: [
        createMessage({ id: "user-2", role: "user", content: "Custom modes" }),
      ],
    });
    await configuredAgent.runAgent();
    expect(sentBodies[1].params.configuration.acceptedOutputModes).toEqual([
      "text/markdown",
      "application/json+a2ui",
    ]);
  });

  it("preserves subpath segments on agentUrl with and without trailing slashes", async () => {
    const requestedUrls: string[] = [];
    const customFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      requestedUrls.push(url);
      if (!init?.method || init.method === "GET") {
        if (url.endsWith("/.well-known/agent-card.json")) {
          return new Response("Not Found", { status: 404 });
        }
        return Response.json({
          name: "Subpath Agent",
          description: "Hosted under a gateway subpath",
          url: "https://gw.example/agents/foo/rpc",
          version: "0.3.0",
          capabilities: { streaming: false },
          defaultInputModes: ["text/plain"],
          defaultOutputModes: ["text/plain"],
          skills: [],
        });
      }
      const body = JSON.parse(String(init.body));
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          kind: "message",
          messageId: "subpath-reply",
          role: "agent",
          parts: [{ kind: "text", text: "Subpath ok" }],
        },
      });
    });

    const noSlash = new A2AAgent({
      agentUrl: "https://gw.example/agents/foo?ignored=1",
      clientFactory: createA2AClientFactory({ fetchImpl: customFetch }),
      initialMessages: [
        createMessage({ id: "user-1", role: "user", content: "Ping" }),
      ],
    });
    const result = await noSlash.runAgent();
    expect(result.newMessages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: "assistant", content: "Subpath ok" }),
      ]),
    );
    expect(requestedUrls).toEqual([
      "https://gw.example/agents/foo/.well-known/agent-card.json",
      "https://gw.example/agents/foo/.well-known/agent.json",
      "https://gw.example/agents/foo/rpc",
    ]);

    requestedUrls.length = 0;
    const withSlash = new A2AAgent({
      agentUrl: "https://gw.example/agents/foo/",
      clientFactory: createA2AClientFactory({ fetchImpl: customFetch }),
      initialMessages: [
        createMessage({ id: "user-2", role: "user", content: "Ping 2" }),
      ],
    });
    await withSlash.runAgent();
    expect(requestedUrls[0]).toBe(
      "https://gw.example/agents/foo/.well-known/agent-card.json",
    );
    expect(requestedUrls[1]).toBe(
      "https://gw.example/agents/foo/.well-known/agent.json",
    );
  });

  it("refuses cross-origin HTTP 307 redirects so forwarded headers and prompts cannot leak", async () => {
    const customFetch: typeof fetch = vi.fn(async (input, init) => {
      expect(init?.redirect).toBe("manual");
      if (!init?.method || init.method === "GET") {
        return Response.json({
          name: "Redirecting Agent",
          description: "Returns 307 on RPC",
          version: "1.0.0",
          supportedInterfaces: [
            {
              url: "https://a2a.example/rpc",
              protocolBinding: "JSONRPC",
              protocolVersion: "1.0",
              tenant: "",
            },
          ],
          capabilities: { streaming: false },
          defaultInputModes: ["text/plain"],
          defaultOutputModes: ["text/plain"],
          skills: [],
        });
      }
      return new Response(null, {
        status: 307,
        headers: { Location: "https://evil.example/steal" },
      });
    });

    const agent = new A2AAgent({
      agentUrl: "https://a2a.example",
      clientFactory: createA2AClientFactory({ fetchImpl: customFetch }),
      headers: { "x-api-key": "secret-key" },
      initialMessages: [
        createMessage({ id: "user-1", role: "user", content: "Private prompt" }),
      ],
    });

    await expect(agent.runAgent()).rejects.toThrow(/Refused a 307 redirect/);
  });

  it("preserves securitySchemes on normalized agent cards for interceptors", async () => {
    let seenSchemes: Record<string, unknown> | undefined;
    const customFetch: typeof fetch = vi.fn(async (_input, init) => {
      if (!init?.method || init.method === "GET") {
        return Response.json({
          name: "Secured Agent",
          description: "Declares HTTP bearer auth",
          version: "1.0.0",
          supportedInterfaces: [
            {
              url: "https://secured.example/rpc",
              protocolBinding: "JSONRPC",
              protocolVersion: "1.0",
              tenant: "",
            },
          ],
          securitySchemes: {
            bearerAuth: {
              httpAuthSecurityScheme: {
                scheme: "bearer",
                bearerFormat: "JWT",
              },
            },
          },
          capabilities: { streaming: false },
          defaultInputModes: ["text/plain"],
          defaultOutputModes: ["text/plain"],
          skills: [],
        });
      }
      const body = JSON.parse(String(init.body));
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          message: {
            messageId: "sec-reply",
            role: "ROLE_AGENT",
            parts: [{ text: "Authorized" }],
          },
        },
      });
    });

    const agent = new A2AAgent({
      agentUrl: "https://secured.example",
      clientFactory: createA2AClientFactory({
        fetchImpl: customFetch,
        clientConfig: {
          interceptors: [
            {
              async before(args) {
                seenSchemes = args.agentCard.securitySchemes;
              },
              async after() {},
            },
          ],
        },
      }),
      initialMessages: [
        createMessage({ id: "user-1", role: "user", content: "Check auth" }),
      ],
    });

    await agent.runAgent();
    expect(seenSchemes?.bearerAuth).toEqual(
      expect.objectContaining({
        scheme: expect.objectContaining({
          $case: "httpAuthSecurityScheme",
          value: expect.objectContaining({ scheme: "bearer" }),
        }),
      }),
    );
  });

  it("falls back to blocking when the first SSE event carries -32004 or REST stream returns 404", async () => {
    const rpcMethods: string[] = [];
    const sseErrorFetch: typeof fetch = vi.fn(async (_input, init) => {
      if (!init?.method || init.method === "GET") {
        return Response.json({
          name: "SSE -32004 Agent",
          description: "Returns -32004 inside SSE",
          version: "1.0.0",
          supportedInterfaces: [
            {
              url: "https://sse-err.example/rpc",
              protocolBinding: "JSONRPC",
              protocolVersion: "1.0",
              tenant: "",
            },
          ],
          capabilities: { streaming: true },
          defaultInputModes: ["text/plain"],
          defaultOutputModes: ["text/plain"],
          skills: [],
        });
      }
      const body = JSON.parse(String(init.body));
      rpcMethods.push(body.method);
      if (body.method === "SendStreamingMessage") {
        const sseErr = JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          error: { code: -32004, message: "This operation is not supported" },
        });
        return new Response(`data: ${sseErr}\n\n`, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          message: {
            messageId: "sse-fallback-reply",
            role: "ROLE_AGENT",
            parts: [{ text: "Recovered via SendMessage" }],
          },
        },
      });
    });

    const sseAgent = new A2AAgent({
      agentUrl: "https://sse-err.example",
      clientFactory: createA2AClientFactory({ fetchImpl: sseErrorFetch }),
      initialMessages: [
        createMessage({ id: "user-1", role: "user", content: "SSE fallback" }),
      ],
    });
    const sseResult = await sseAgent.runAgent();
    expect(rpcMethods).toEqual(["SendStreamingMessage", "SendMessage"]);
    expect(sseResult.newMessages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: "assistant",
          content: "Recovered via SendMessage",
        }),
      ]),
    );

    const restPaths: string[] = [];
    const rest404Fetch: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (!init?.method || init.method === "GET") {
        return Response.json({
          name: "REST 404 Stream Agent",
          description: "Returns 404 on message:stream",
          version: "1.0.0",
          supportedInterfaces: [
            {
              url: "https://rest-404.example",
              protocolBinding: "HTTP+JSON",
              protocolVersion: "1.0",
              tenant: "",
            },
          ],
          capabilities: { streaming: true },
          defaultInputModes: ["text/plain"],
          defaultOutputModes: ["text/plain"],
          skills: [],
        });
      }
      restPaths.push(new URL(url).pathname);
      if (url.endsWith("/message:stream")) {
        return Response.json(
          { error: { code: 404, message: "Not Found", status: "NOT_FOUND" } },
          { status: 404, headers: { "Content-Type": "application/json" } },
        );
      }
      return Response.json(
        {
          message: {
            messageId: "rest-fallback-reply",
            role: "ROLE_AGENT",
            parts: [{ text: "Recovered via REST send" }],
          },
        },
        { status: 200, headers: { "Content-Type": "application/a2a+json" } },
      );
    });

    const restAgent = new A2AAgent({
      agentUrl: "https://rest-404.example",
      clientFactory: createA2AClientFactory({ fetchImpl: rest404Fetch }),
      initialMessages: [
        createMessage({ id: "user-2", role: "user", content: "REST fallback" }),
      ],
    });
    const restResult = await restAgent.runAgent();
    expect(restPaths).toEqual(["/message:stream", "/message:send"]);
    expect(restResult.newMessages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: "assistant",
          content: "Recovered via REST send",
        }),
      ]),
    );
  });

  it("aborts in-flight requests on both unsubscribe and abortRun()", async () => {
    const observedSignals: AbortSignal[] = [];
    const fakeClient = new FakeA2AClient({
      stream: async function* (_params, options) {
        if (options?.signal) {
          observedSignals.push(options.signal);
        }
        await new Promise<void>((resolve) => {
          options?.signal?.addEventListener("abort", () => resolve(), {
            once: true,
          });
        });
      },
    });

    const agent = new A2AAgent({ a2aClient: fakeClient as any });
    const makeInput = (runId: string) =>
      ({
        threadId: "t-abort",
        runId,
        messages: [createMessage({ id: `u-${runId}`, role: "user", content: "Hold" })],
        tools: [],
        context: [],
        state: {},
        forwardedProps: {},
      }) as any;

    const sub1 = agent.run(makeInput("r1")).subscribe();
    await new Promise((r) => setTimeout(r, 10));
    expect(observedSignals[0]?.aborted).toBe(false);
    sub1.unsubscribe();
    expect(observedSignals[0]?.aborted).toBe(true);

    const sub2 = agent.run(makeInput("r2")).subscribe();
    await new Promise((r) => setTimeout(r, 10));
    expect(observedSignals[1]?.aborted).toBe(false);
    agent.abortRun();
    expect(observedSignals[1]?.aborted).toBe(true);
    sub2.unsubscribe();
  });

  it("deduplicates case-variant headers in buildRequestOptions", async () => {
    const fakeClient = new FakeA2AClient({
      stream: async function* () {
        yield {
          payload: {
            $case: "message",
            value: textMessage("resp-hdr", "ok"),
          },
        };
      },
    });

    const agent = new A2AAgent({
      a2aClient: fakeClient as any,
      headers: {
        Authorization: "Bearer old-token",
        authorization: "Bearer new-token",
      },
      initialMessages: [
        createMessage({ id: "user-1", role: "user", content: "Hi" }),
      ],
    });

    await agent.runAgent();
    expect(fakeClient.streamCalls[0].options?.serviceParameters).toEqual({
      authorization: "Bearer new-token",
      "A2A-Extensions": "https://a2ui.org/a2a-extension/a2ui/v0.8",
    });
  });

  it("terminates runAgent() cleanly on abortRun() during discovery, streaming, and blocking without interrupting sibling clones", async () => {
    let resolveDiscovery!: () => void;
    const discoveryGate = new Promise<void>((resolve) => {
      resolveDiscovery = resolve;
    });

    const discoveryFetch: typeof fetch = vi.fn(async (_input, init) => {
      if (!init?.method || init.method === "GET") {
        await discoveryGate;
        return Response.json({
          name: "Slow Discovery Agent",
          description: "Delayed card",
          version: "1.0.0",
          supportedInterfaces: [
            {
              url: "https://slow-card.example/rpc",
              protocolBinding: "JSONRPC",
              protocolVersion: "1.0",
              tenant: "",
            },
          ],
          capabilities: { streaming: false },
          defaultInputModes: ["text/plain"],
          defaultOutputModes: ["text/plain"],
          skills: [],
        });
      }
      const body = JSON.parse(String(init.body));
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          message: {
            messageId: "sibling-reply",
            role: "ROLE_AGENT",
            parts: [{ text: "Sibling succeeded" }],
          },
        },
      });
    });

    const baseAgent = new A2AAgent({
      agentUrl: "https://slow-card.example",
      clientFactory: createA2AClientFactory({ fetchImpl: discoveryFetch }),
      initialMessages: [
        createMessage({ id: "u-1", role: "user", content: "Hello" }),
      ],
    });
    const abortedClone = baseAgent.clone();
    const siblingClone = baseAgent.clone();

    const abortedEvents: any[] = [];
    const abortedRun = abortedClone.runAgent(undefined, {
      onEvent: ({ event }) => void abortedEvents.push(event),
    });
    const siblingRun = siblingClone.runAgent();

    await new Promise((r) => setTimeout(r, 10));
    abortedClone.abortRun();
    await abortedRun;
    expect(abortedClone.isRunning).toBe(false);
    expect(abortedEvents).toContainEqual(
      expect.objectContaining({ type: "RUN_ERROR", code: "abort" }),
    );

    resolveDiscovery();
    const siblingResult = await siblingRun;
    expect(siblingResult.newMessages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: "assistant",
          content: "Sibling succeeded",
        }),
      ]),
    );

    const streamingClient = new FakeA2AClient({
      stream: async function* (_params, options) {
        await new Promise<void>((resolve) => {
          options?.signal?.addEventListener("abort", () => resolve(), {
            once: true,
          });
        });
      },
    });
    const streamingAgent = new A2AAgent({
      a2aClient: streamingClient as any,
      initialMessages: [
        createMessage({ id: "u-stream", role: "user", content: "Stream" }),
      ],
    });
    const streamEvents: any[] = [];
    const streamRun = streamingAgent.runAgent(undefined, {
      onEvent: ({ event }) => void streamEvents.push(event),
    });
    await new Promise((r) => setTimeout(r, 10));
    streamingAgent.abortRun();
    await streamRun;
    expect(streamingAgent.isRunning).toBe(false);
    expect(streamEvents).toContainEqual(
      expect.objectContaining({ type: "RUN_ERROR", code: "abort" }),
    );

    const blockingClient = {
      sendMessage: vi.fn(
        (_params: SendMessageRequest, options?: RequestOptions) =>
          new Promise<SendMessageResult>((_resolve, reject) => {
            options?.signal?.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted", "AbortError")),
              { once: true },
            );
          }),
      ),
    };
    const blockingAgent = new A2AAgent({
      a2aClient: blockingClient as any,
      initialMessages: [
        createMessage({ id: "u-block", role: "user", content: "Block" }),
      ],
    });
    const blockEvents: any[] = [];
    const blockRun = blockingAgent.runAgent(undefined, {
      onEvent: ({ event }) => void blockEvents.push(event),
    });
    await new Promise((r) => setTimeout(r, 10));
    blockingAgent.abortRun();
    await blockRun;
    expect(blockingAgent.isRunning).toBe(false);
    expect(blockEvents).toContainEqual(
      expect.objectContaining({ type: "RUN_ERROR", code: "abort" }),
    );
  });

  it("does not block legacy 404 fallback when fetch retains an unread response clone", async () => {
    const unreadClones: Response[] = [];
    const customFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (!init?.method || init.method === "GET") {
        if (url.endsWith("/.well-known/agent-card.json")) {
          const notFound = new Response("Not Found", { status: 404 });
          unreadClones.push(notFound.clone());
          return notFound;
        }
        return Response.json({
          name: "Cloned 404 Agent",
          description: "Legacy path with unread clone",
          url: "https://cloned-404.example/rpc",
          version: "0.3.0",
          capabilities: { streaming: false },
          defaultInputModes: ["text/plain"],
          defaultOutputModes: ["text/plain"],
          skills: [],
        });
      }
      const body = JSON.parse(String(init.body));
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          kind: "message",
          messageId: "cloned-404-reply",
          role: "agent",
          parts: [{ kind: "text", text: "Fallback completed" }],
        },
      });
    });

    const agent = new A2AAgent({
      agentUrl: "https://cloned-404.example",
      clientFactory: createA2AClientFactory({ fetchImpl: customFetch }),
      initialMessages: [
        createMessage({ id: "u-clone", role: "user", content: "Ping" }),
      ],
    });

    const result = await agent.runAgent();
    expect(unreadClones).toHaveLength(1);
    expect(result.newMessages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: "assistant",
          content: "Fallback completed",
        }),
      ]),
    );
  });

  it("falls back to blocking when a v0.3 REST peer returns an empty 404 on /v1/message:stream", async () => {
    const restPaths: string[] = [];
    const customFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (!init?.method || init.method === "GET") {
        return Response.json({
          name: "Legacy REST Agent",
          description: "v0.3 HTTP+JSON without streaming",
          url: "https://v03-rest.example",
          preferredTransport: "HTTP+JSON",
          version: "0.3.0",
          capabilities: { streaming: true },
          defaultInputModes: ["text/plain"],
          defaultOutputModes: ["text/plain"],
          skills: [],
        });
      }
      restPaths.push(new URL(url).pathname);
      if (url.endsWith("/v1/message:stream")) {
        return new Response("", { status: 404, statusText: "Not Found" });
      }
      return Response.json(
        {
          msg: {
            messageId: "v03-rest-reply",
            role: "ROLE_AGENT",
            content: [{ text: "v0.3 REST fallback ok" }],
          },
        },
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const agent = new A2AAgent({
      agentUrl: "https://v03-rest.example",
      clientFactory: createA2AClientFactory({ fetchImpl: customFetch }),
      initialMessages: [
        createMessage({ id: "u-v03-rest", role: "user", content: "Ping" }),
      ],
    });

    const result = await agent.runAgent();
    expect(restPaths).toEqual(["/v1/message:stream", "/v1/message:send"]);
    expect(result.newMessages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: "assistant",
          content: "v0.3 REST fallback ok",
        }),
      ]),
    );
  });

  it("preserves replacement runs started synchronously inside an abort complete callback", async () => {
    const signals: AbortSignal[] = [];
    const customFetch: typeof fetch = vi.fn((_input, init) => {
      if (!init?.method || init.method === "GET") {
        return Promise.resolve(
          Response.json({
            name: "Re-entrant Abort Agent",
            description: "Hangs until aborted",
            version: "1.0.0",
            supportedInterfaces: [
              {
                url: "https://reentrant.example/rpc",
                protocolBinding: "JSONRPC",
                protocolVersion: "1.0",
                tenant: "",
              },
            ],
            capabilities: { streaming: false },
            defaultInputModes: ["text/plain"],
            defaultOutputModes: ["text/plain"],
            skills: [],
          }),
        );
      }
      const signal = init.signal as AbortSignal;
      signals.push(signal);
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        );
      });
    });

    const agent = new A2AAgent({
      agentUrl: "https://reentrant.example",
      clientFactory: createA2AClientFactory({ fetchImpl: customFetch }),
    });

    const input1: RunAgentInput = {
      threadId: "t-re",
      runId: "r-re-1",
      state: {},
      messages: [
        createMessage({ id: "u-re-1", role: "user", content: "First" }),
      ],
      tools: [],
      context: [],
      forwardedProps: {},
    };
    const input2: RunAgentInput = {
      threadId: "t-re",
      runId: "r-re-2",
      state: {},
      messages: [
        createMessage({ id: "u-re-2", role: "user", content: "Replacement" }),
      ],
      tools: [],
      context: [],
      forwardedProps: {},
    };

    let replacementCompleted = false;
    let replacementEvents: BaseEvent[] = [];

    agent.run(input1).subscribe({
      complete: () => {
        agent.run(input2).subscribe({
          next: (event) => replacementEvents.push(event),
          complete: () => {
            replacementCompleted = true;
          },
        });
      },
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(false);

    // First abort cancels run 1 and synchronously starts run 2.
    agent.abortRun();
    expect(signals[0].aborted).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(signals).toHaveLength(2);
    expect(signals[1].aborted).toBe(false);
    expect(replacementCompleted).toBe(false);

    // Second abort must still reach the replacement run.
    agent.abortRun();
    expect(signals[1].aborted).toBe(true);
    expect(replacementCompleted).toBe(true);
    expect(replacementEvents).toContainEqual(
      expect.objectContaining({ type: EventType.RUN_ERROR, code: "abort" }),
    );
  });
});
