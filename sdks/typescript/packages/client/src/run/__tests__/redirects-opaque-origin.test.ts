import { createServer, IncomingMessage, Server } from "node:http";
import { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { fetchWithSameOriginRedirects } from "../redirects";

const credentials = { Authorization: "Bearer test-token" };

function redirectOnce(location: string) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchFn = async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (calls.length === 1) {
      return new Response(null, { status: 302, headers: { Location: location } });
    }
    return new Response("ok", { status: 200 });
  };
  return { calls, fetchFn };
}

describe("fetchWithSameOriginRedirects with opaque origins", () => {
  for (const [from, to] of [
    ["app://one/a", "app://two/b"],
    ["app://one/a", "app://one/b"],
    ["file:///tmp/a", "file:///tmp/b"],
    ["data:text/plain,a", "data:text/plain,b"],
    ["http://agent.test/a", "app://agent.test/b"],
    ["app://agent.test/a", "http://agent.test/b"],
  ]) {
    it(`refuses a redirect from ${from} to ${to}`, async () => {
      const { calls, fetchFn } = redirectOnce(to);
      await expect(
        fetchWithSameOriginRedirects(fetchFn, from, { headers: credentials }),
      ).rejects.toThrow(/cross-origin redirect/i);
      expect(calls).toHaveLength(1);
    });
  }

  it("names the scheme of an opaque origin in the error", async () => {
    const { fetchFn } = redirectOnce("app://two/b");
    await expect(
      fetchWithSameOriginRedirects(fetchFn, "app://one/a", { headers: credentials }),
    ).rejects.toThrow("from an opaque app: origin to an opaque app: origin");
  });
});

describe("fetchWithSameOriginRedirects over real http", () => {
  let server: Server | undefined;

  afterEach(async () => {
    const s = server;
    server = undefined;
    if (!s) return;
    await new Promise<void>((resolve) => {
      s.closeAllConnections?.();
      s.close(() => resolve());
    });
  });

  it("still follows a same-origin 308 with the caller's headers", async () => {
    const seen: { url?: string; headers: IncomingMessage["headers"] }[] = [];
    server = createServer((req, res) => {
      seen.push({ url: req.url, headers: req.headers });
      if (req.url === "/start") {
        res.writeHead(308, { Location: "/run" });
        res.end();
        return;
      }
      res.writeHead(200);
      res.end("ok");
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;

    const response = await fetchWithSameOriginRedirects(
      (url, init) => fetch(url, init),
      `http://127.0.0.1:${port}/start`,
      { headers: credentials },
    );

    expect(await response.text()).toBe("ok");
    expect(seen.map((r) => r.url)).toEqual(["/start", "/run"]);
    expect(seen[1].headers.authorization).toBe("Bearer test-token");
  });
});
