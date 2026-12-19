import { afterEach, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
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

it("contains an SSE failure while prompt_async is in flight", async () => {
  let upstream!: ReadableStreamDefaultController<Uint8Array>;
  let promptStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    promptStarted = resolve;
  });
  vi.stubGlobal("fetch", async (request: Request) => {
    if (new URL(request.url).pathname.endsWith("/event")) {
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
    }
    if (new URL(request.url).pathname.endsWith("/prompt_async")) {
      promptStarted();
      return new Promise<Response>((_resolve, reject) => {
        request.signal.addEventListener(
          "abort",
          () => reject(request.signal.reason),
          { once: true },
        );
      });
    }
    throw new Error(`Unexpected request: ${request.url}`);
  });
  const controller = new AbortController();
  const transport = createSdkTransport({
    baseUrl: "http://127.0.0.1:8032",
    directory: "/project",
  });
  const stream = await transport.subscribe(controller.signal);
  const prompt = transport.prompt(
    "session",
    "message",
    "hello",
    controller.signal,
  );
  const rejectedPrompt = expect(prompt).rejects.toThrow();
  await started;
  upstream.error(new Error("upstream stream dropped"));
  controller.abort(new Error("run cancelled"));
  expect((await stream[Symbol.asyncIterator]().next()).done).toBe(true);
  await rejectedPrompt;
});

it("aborts the SSE request when the first event is not the handshake", async () => {
  let requestSignal: AbortSignal | undefined;
  vi.stubGlobal("fetch", async (request: Request) => {
    requestSignal = request.signal;
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              'data: {"id":"unexpected","type":"session.idle","properties":{"sessionID":"other"}}\n\n',
            ),
          );
        },
      }),
      { headers: { "Content-Type": "text/event-stream" } },
    );
  });
  const transport = createSdkTransport({
    baseUrl: "http://127.0.0.1:8032",
    directory: "/project",
  });
  await expect(
    transport.subscribe(new AbortController().signal),
  ).rejects.toThrow("OpenCode subscription handshake failed");
  expect(requestSignal?.aborted).toBe(true);
});

it("closes the upstream connection after a failed SSE handshake", async () => {
  let closed = false;
  const server = createServer((_request, response) => {
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.on("close", () => {
      closed = true;
    });
    response.write(
      'data: {"id":"unexpected","type":"session.idle","properties":{"sessionID":"other"}}\n\n',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const transport = createSdkTransport({
      baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      directory: "/project",
    });
    await expect(
      transport.subscribe(new AbortController().signal),
    ).rejects.toThrow("OpenCode subscription handshake failed");
    await expect.poll(() => closed).toBe(true);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
