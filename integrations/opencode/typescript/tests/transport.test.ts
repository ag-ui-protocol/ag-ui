import { afterEach, expect, it, vi } from "vitest";
import { createSdkTransport } from "../src/transport";

afterEach(() => vi.unstubAllGlobals());

it.each([
  new Headers({ "X-Api-Key": "secret" }),
  [["X-Api-Key", "secret"]] as [string, string][],
])("preserves named headers from %p", async (headers) => {
  const requests: Request[] = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    requests.push(request);
    return Response.json({ id: "session" });
  });
  const transport = createSdkTransport({
    baseUrl: "http://127.0.0.1:8032",
    directory: "/project",
    headers,
  });
  expect(await transport.create(new AbortController().signal)).toBe("session");
  expect(requests[0].headers.get("x-api-key")).toBe("secret");
  expect(requests[0].redirect).toBe("error");
});

it("rejects credentials on non-loopback cleartext upstreams", () => {
  expect(() =>
    createSdkTransport({
      baseUrl: "http://opencode.example:8032",
      directory: "/project",
      headers: { Authorization: "Basic secret" },
    }),
  ).toThrow(/HTTPS/);
  expect(() =>
    createSdkTransport({
      baseUrl: "http://opencode.example:8032",
      directory: "/project",
    }),
  ).not.toThrow();
});

it("uses redirect rejection on SSE and contains an errored body during abort", async () => {
  let upstream!: ReadableStreamDefaultController<Uint8Array>;
  const requestRedirects: RequestRedirect[] = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    requestRedirects.push(request.redirect);
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          upstream = controller;
          controller.enqueue(
            new TextEncoder().encode(
              'data: {"id":"connected","type":"server.connected","properties":{}}\n\n',
            ),
          );
        },
      }),
      { headers: { "Content-Type": "text/event-stream" } },
    );
  });
  const controller = new AbortController();
  const transport = createSdkTransport({
    baseUrl: "http://127.0.0.1:8032",
    directory: "/project",
  });
  const stream = await transport.subscribe(controller.signal);
  upstream.error(new Error("upstream failed"));
  controller.abort();
  const iterator = stream[Symbol.asyncIterator]();
  expect((await iterator.next()).done).toBe(true);
  expect(requestRedirects).toEqual(["error"]);
});
