import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it, expect } from "vitest";
import { HttpAgent } from "../http";

async function listen(
  handler: RequestListener,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

describe("HttpAgent redirect policy", () => {
  it("forwards redirect: error through runAgent()", async () => {
    let capturedInit: RequestInit | undefined;
    const agent = new HttpAgent({
      url: "https://api.example.com/v1/chat",
      headers: { Authorization: "Bearer test-token" },
      fetch: async (_url, init) => {
        capturedInit = init;
        return new Response('data: {"type":"RUN_STARTED","threadId":"t","runId":"r"}\n\n', {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      },
    });

    await agent.runAgent({ runId: "r" });

    expect(capturedInit?.redirect).toBe("error");
    expect(capturedInit?.method).toBe("POST");
    expect(capturedInit?.body).toBeDefined();
  });

  it("refuses a 302 redirect without contacting the target and surfaces a clear error", async () => {
    let targetHits = 0;
    const target = await listen((_req, res) => {
      targetHits += 1;
      res.writeHead(200);
      res.end("leaked");
    });
    const source = await listen((_req, res) => {
      res.writeHead(302, { Location: `${target.url}/collect` });
      res.end();
    });

    try {
      const agent = new HttpAgent({
        url: `${source.url}/run?sig=secret-signature`,
        headers: { Authorization: "Bearer secret-token" },
      });

      const err = await agent.runAgent({ runId: "r" }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe(
        "Refusing to follow redirect from agent endpoint. Configure the final URL directly.",
      );
      expect((err as Error).message).not.toContain(source.url);
      expect((err as Error).message).not.toContain("secret-signature");
      expect((err as Error).cause).toBeDefined();
      expect(targetHits).toBe(0);
    } finally {
      await source.close();
      await target.close();
    }
  });

  it("preserves unrelated fetch errors unchanged", async () => {
    const networkError = new TypeError("fetch failed", { cause: new Error("ECONNREFUSED") });
    const agent = new HttpAgent({
      url: "https://api.example.com/v1/chat",
      fetch: async () => {
        throw networkError;
      },
    });

    await expect(agent.runAgent({ runId: "r" })).rejects.toBe(networkError);
  });
});
