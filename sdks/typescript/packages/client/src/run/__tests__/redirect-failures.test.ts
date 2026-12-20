import { createServer, IncomingMessage, Server, ServerResponse } from "node:http";
import { AddressInfo } from "node:net";
import { AGUIError } from "@ag-ui/core";
import { afterEach, describe, expect, it } from "vitest";
import { fetchWithSameOriginRedirects } from "../redirects";

interface RecordedRequest {
  url?: string;
  body: string;
}

interface TestServer {
  server: Server;
  origin: string;
  requests: RecordedRequest[];
}

function startServer(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      requests.push({ url: req.url, body });
      handler(req, res);
    });
  });
  return new Promise<TestServer>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, origin: `http://127.0.0.1:${port}`, requests });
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

/** Redirects /start with the given status and Location; answers anything else with "ok". */
function redirectServer(status: number, location: (origin: string) => string) {
  let origin = "";
  return startServer((req, res) => {
    if (req.url === "/start") {
      res.writeHead(status, { Location: location(origin) });
      res.end("redirect body");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("ok");
  }).then((s) => {
    origin = s.origin;
    return s;
  });
}

const realFetch = (url: string, init: RequestInit) => fetch(url, init);

async function captureError(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return undefined;
}

/** "<class>: <message>", or "no error" when the call succeeded. */
function describeError(error: unknown): string {
  if (error === undefined) return "no error";
  if (error instanceof AGUIError) return `AGUIError: ${error.message}`;
  if (error instanceof Error) return `${error.constructor.name}: ${error.message}`;
  return String(error);
}

describe("fetchWithSameOriginRedirects failure paths", () => {
  let server: TestServer | undefined;

  afterEach(async () => {
    await stopServer(server);
    server = undefined;
  });

  it("fails with AGUIError when the Location header is not a valid URL", async () => {
    server = await redirectServer(302, () => "http://exa mple.test/run");

    const error = await captureError(
      fetchWithSameOriginRedirects(realFetch, `${server.origin}/start`, { method: "GET" }),
    );

    expect(describeError(error)).toMatch(/^AGUIError: .*not a valid URL/);
    expect(describeError(error)).toContain(server.origin);
    expect(server.requests).toHaveLength(1);
  });

  it("fails with AGUIError when the Location carries user credentials", async () => {
    server = await redirectServer(307, (origin) => origin.replace("://", "://user:pass@") + "/run");

    const error = await captureError(
      fetchWithSameOriginRedirects(realFetch, `${server.origin}/start`, {
        method: "POST",
        body: "payload",
      }),
    );

    const message = describeError(error);
    expect(message).toMatch(/^AGUIError: .*credentials/);
    expect(message).not.toContain("user");
    expect(message).not.toContain("pass");
    expect(server.requests).toHaveLength(1);
  });

  it("refuses a 307 when the request body is a ReadableStream", async () => {
    server = await redirectServer(307, () => "/run");
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("streamed payload"));
        controller.close();
      },
    });

    const error = await captureError(
      fetchWithSameOriginRedirects(realFetch, `${server.origin}/start`, {
        method: "POST",
        body,
        duplex: "half",
      } as RequestInit),
    );

    expect({ error: describeError(error), requests: server.requests }).toEqual({
      error: expect.stringMatching(/^AGUIError: .*body cannot be sent again/),
      requests: [{ url: "/start", body: "streamed payload" }],
    });
  });

  it("refuses a 307 when the request body is an async iterable", async () => {
    server = await redirectServer(307, () => "/run");
    async function* chunks() {
      yield new TextEncoder().encode("iterated payload");
    }

    const error = await captureError(
      fetchWithSameOriginRedirects(realFetch, `${server.origin}/start`, {
        method: "POST",
        body: chunks() as unknown as BodyInit,
        duplex: "half",
      } as RequestInit),
    );

    // The second endpoint must never see a request (an empty body would lose the payload).
    expect({ error: describeError(error), requests: server.requests }).toEqual({
      error: expect.stringMatching(/^AGUIError: .*body cannot be sent again/),
      requests: [{ url: "/start", body: "iterated payload" }],
    });
  });

  for (const status of [307, 308]) {
    it(`still re-sends a string body after a same-origin ${status}`, async () => {
      server = await redirectServer(status, () => "/run");

      const response = await fetchWithSameOriginRedirects(realFetch, `${server.origin}/start`, {
        method: "POST",
        body: "string payload",
      });

      expect(await response.text()).toBe("ok");
      expect(server.requests).toEqual([
        { url: "/start", body: "string payload" },
        { url: "/run", body: "string payload" },
      ]);
    });
  }
});
