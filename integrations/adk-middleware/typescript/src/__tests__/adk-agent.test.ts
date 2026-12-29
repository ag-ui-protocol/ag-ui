import { ADKAgent } from "../index";
import { describe, it, expect, vi, afterEach, Mock } from "vitest";
import { AgentCapabilities } from "@ag-ui/core";

describe("ADKAgent.getCapabilities", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.clearAllMocks();
  });

  it("should fetch capabilities from {url}/capabilities", async () => {
    const mockCapabilities: AgentCapabilities = {
      identity: { name: "TestAgent", type: "test" },
      custom: { predictiveChips: true },
    };

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(mockCapabilities),
    });

    const agent = new ADKAgent({
      url: "https://api.example.com/v1/chat",
      headers: { Authorization: "Bearer test-token" },
    });

    const result = await agent.getCapabilities();

    expect(globalThis.fetch).toHaveBeenCalledWith(
      "https://api.example.com/v1/chat/capabilities",
      expect.objectContaining({
        method: "GET",
        headers: expect.objectContaining({
          Authorization: "Bearer test-token",
          Accept: "application/json",
        }),
      }),
    );
    expect(result).toEqual(mockCapabilities);
  });

  it("should not include a signal in the fetch request", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({}),
    });

    const agent = new ADKAgent({
      url: "https://api.example.com/v1/chat",
      headers: {},
    });

    await agent.getCapabilities();

    const fetchCall = (globalThis.fetch as Mock).mock.calls[0];
    expect(fetchCall[1].signal).toBeUndefined();
  });

  it("should strip trailing slashes from url before appending /capabilities", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({}),
    });

    const agent = new ADKAgent({
      url: "https://api.example.com/agent/",
      headers: {},
    });

    await agent.getCapabilities();

    expect(globalThis.fetch).toHaveBeenCalledWith(
      "https://api.example.com/agent/capabilities",
      expect.any(Object),
    );
  });

  it("should preserve query parameters when building capabilities URL", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({}),
    });

    const agent = new ADKAgent({
      url: "https://api.example.com/chat?tenant=acme",
      headers: {},
    });

    await agent.getCapabilities();

    expect(globalThis.fetch).toHaveBeenCalledWith(
      "https://api.example.com/chat/capabilities?tenant=acme",
      expect.any(Object),
    );
  });

  it("should throw on HTTP error responses", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      text: () => Promise.resolve("Not Found"),
    });

    const agent = new ADKAgent({
      url: "https://api.example.com/v1/chat",
      headers: {},
    });

    await expect(agent.getCapabilities()).rejects.toThrow(
      "HTTP 404: Not Found",
    );
  });

  it("should throw on server error responses", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      text: () => Promise.resolve("Internal Server Error"),
    });

    const agent = new ADKAgent({
      url: "https://api.example.com/v1/chat",
      headers: {},
    });

    await expect(agent.getCapabilities()).rejects.toThrow("HTTP 500");
  });

  it("should forward custom headers in the request", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({}),
    });

    const agent = new ADKAgent({
      url: "https://api.example.com/v1/chat",
      headers: {
        "X-Custom-Header": "custom-value",
        Authorization: "Bearer my-token",
      },
    });

    await agent.getCapabilities();

    const fetchCall = (globalThis.fetch as Mock).mock.calls[0];
    expect(fetchCall[1].headers).toMatchObject({
      "X-Custom-Header": "custom-value",
      Authorization: "Bearer my-token",
      Accept: "application/json",
    });
  });

  it("should parse and validate capabilities with Zod schema", async () => {
    const fullCapabilities: AgentCapabilities = {
      identity: { name: "MyAgent", type: "adk", version: "1.0.0" },
      transport: { streaming: true, websocket: false },
      tools: { supported: true, parallelCalls: false },
      state: { snapshots: true, deltas: true },
      custom: {
        predictiveChips: { enabled: true, maxCount: 3 },
        suggestedQuestions: { enabled: true },
      },
    };

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(fullCapabilities),
    });

    const agent = new ADKAgent({
      url: "https://api.example.com/agent",
      headers: {},
    });

    const result = await agent.getCapabilities();

    expect(result.identity?.name).toBe("MyAgent");
    expect(result.transport?.streaming).toBe(true);
    expect(result.custom?.predictiveChips).toEqual({
      enabled: true,
      maxCount: 3,
    });
  });

  // The Python endpoint can answer `{}`. The agent is still an ADK agent, so
  // the client fills in only the missing type and keeps everything else.
  it("declares identity.type adk when the server omits it", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({}),
    });
    const agent = new ADKAgent({ url: "https://api.example.com/v1/chat" });

    expect(await agent.getCapabilities()).toEqual({
      identity: { type: "adk" },
    });
  });

  it("keeps the server's other identity fields when it fills in the type", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          identity: { name: "TestAgent" },
          custom: { predictiveChips: true },
        }),
    });
    const agent = new ADKAgent({ url: "https://api.example.com/v1/chat" });

    expect(await agent.getCapabilities()).toEqual({
      identity: { name: "TestAgent", type: "adk" },
      custom: { predictiveChips: true },
    });
  });

  it("pins redirect mode to manual on capabilities requests", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({}),
    });
    globalThis.fetch = fetchMock;
    const agent = new ADKAgent({
      url: "https://api.example.com/v1/chat",
      headers: { Authorization: "Bearer secret-token" },
    });

    await agent.getCapabilities();

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][1]?.redirect).toBe("manual");
  });

  it("still enforces redirect manual when a subclass overrides capabilitiesRequestInit", async () => {
    class CustomAuthADKAgent extends ADKAgent {
      protected override capabilitiesRequestInit(): RequestInit {
        return { method: "GET", headers: { "X-API-Key": "secret" } };
      }
    }
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({}),
    });
    globalThis.fetch = fetchMock;
    const agent = new CustomAuthADKAgent({ url: "https://api.example.com/v1/chat" });

    await agent.getCapabilities();

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][1]?.headers).toEqual({ "X-API-Key": "secret" });
    expect(fetchMock.mock.calls[0][1]?.redirect).toBe("manual");
  });

  it("preserves inherited credentials while enforcing redirect policy", async () => {
    class Options {
      get credentials(): RequestCredentials {
        return "omit";
      }
    }
    class CustomAgent extends ADKAgent {
      protected override capabilitiesRequestInit(): RequestInit {
        return new Options();
      }
    }
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
    globalThis.fetch = fetchMock;
    const agent = new CustomAgent({ url: "https://api.example.com/v1/chat" });

    await agent.getCapabilities();

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][1]?.credentials).toBe("omit");
    expect(fetchMock.mock.calls[0][1]?.redirect).toBe("manual");
  });
});
