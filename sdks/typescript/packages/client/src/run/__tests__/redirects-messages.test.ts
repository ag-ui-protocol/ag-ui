import { createServer, IncomingMessage, Server, ServerResponse } from "node:http";
import { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { fetchWithSameOriginRedirects } from "../redirects";

interface TestServer {
  server: Server;
  origin: string;
}

function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<TestServer> {
  const server = createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, origin: `http://127.0.0.1:${port}` });
    });
  });
}

function stopServer(s: TestServer | undefined): Promise<void> {
  if (!s) return Promise.resolve();
  return new Promise((resolve) => {
    s.server.closeAllConnections?.();
    s.server.close(() => resolve());
  });
}

async function messageOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("expected the request to fail");
}

const realFetch = (url: string, init: RequestInit) => fetch(url, init);

describe("redirect error messages name origins only", () => {
  let entry: TestServer | undefined;
  let other: TestServer | undefined;

  afterEach(async () => {
    await stopServer(entry);
    await stopServer(other);
    entry = undefined;
    other = undefined;
  });

  it("names only the origins of a refused cross-origin redirect", async () => {
    other = await startServer((_req, res) => res.end());
    entry = await startServer((_req, res) => {
      res.writeHead(302, { Location: `${other!.origin}/x?sig=SECRET456#frag` });
      res.end();
    });

    const message = await messageOf(
      fetchWithSameOriginRedirects(realFetch, `${entry.origin}/run?token=SECRET123`, {}),
    );

    expect(message).toContain(entry.origin);
    expect(message).toContain(other.origin);
    expect(message).not.toContain("SECRET123");
    expect(message).not.toContain("SECRET456");
    expect(message).not.toContain("/run");
  });

  it("names only the origin of a request that redirects too many times", async () => {
    let hop = 0;
    entry = await startServer((_req, res) => {
      hop += 1;
      res.writeHead(302, { Location: `/loop-${hop}?sig=SECRET456` });
      res.end();
    });

    const message = await messageOf(
      fetchWithSameOriginRedirects(realFetch, `${entry.origin}/run?token=SECRET123`, {}),
    );

    expect(message).toMatch(/too many redirects/i);
    expect(message).toContain(entry.origin);
    expect(message).not.toContain("SECRET123");
    expect(message).not.toContain("SECRET456");
    expect(message).not.toContain("/run");
  });

  it("names only the origin of a request whose redirect cannot be inspected", async () => {
    entry = await startServer((_req, res) => {
      res.writeHead(302, { Location: "/x?sig=SECRET456" });
      res.end();
    });
    // What a browser returns for redirect: "manual", after a real request.
    const browserLikeFetch = async (url: string, init: RequestInit) => {
      const response = await fetch(url, init);
      Object.defineProperty(response, "type", { value: "opaqueredirect" });
      return response;
    };

    const message = await messageOf(
      fetchWithSameOriginRedirects(
        browserLikeFetch,
        `${entry.origin}/run?token=SECRET123#frag`,
        {},
      ),
    );

    expect(message).toMatch(/cannot be inspected/i);
    expect(message).toContain(entry.origin);
    expect(message).not.toContain("SECRET123");
    expect(message).not.toContain("/run");
  });

  it("does not repeat a URL that cannot be resolved", async () => {
    entry = await startServer((_req, res) => {
      res.writeHead(302, { Location: "/x" });
      res.end();
    });
    // The fetch reaches the server, but the URL has no page to resolve against here.
    const relativeFetch = (url: string, init: RequestInit) => fetch(`${entry!.origin}${url}`, init);

    const message = await messageOf(
      fetchWithSameOriginRedirects(relativeFetch, "/run?token=SECRET123", {}),
    );

    expect(message).toMatch(/not an absolute URL/i);
    expect(message).not.toContain("SECRET123");
    expect(message).not.toContain("/run");
  });

  it("does not repeat the userinfo of a request URL", async () => {
    // fetch refuses URLs with credentials, so this request is answered without a network.
    const fakeFetch = async () => {
      const response = new Response(null, { status: 200 });
      Object.defineProperty(response, "type", { value: "opaqueredirect" });
      return response;
    };

    const message = await messageOf(
      fetchWithSameOriginRedirects(fakeFetch, "http://user:SECRET789@agent.test/run", {}),
    );

    expect(message).toContain("http://agent.test");
    expect(message).not.toContain("SECRET789");
    expect(message).not.toContain("user");
  });
});
