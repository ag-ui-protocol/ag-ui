import { describe, expect, it, vi } from "vitest";
import { BytePlusRestTransport, ProviderHttpError } from "../transport";
import { AdapterError } from "../validation";

const signal = () => new AbortController().signal;

describe("BytePlus REST/SSE transport", () => {
  it("handles fragmented UTF-8, CRLF and the readiness comment independently of data frames", async () => {
    const encoder = new TextEncoder();
    const bytes = encoder.encode(': ready\r\n\r\ndata: {"type":"agent.message","id":"event-1","content":[{"type":"text","text":"cafe\\u00e9"}]}\r\n\r\n');
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < bytes.length; i += 3) controller.enqueue(bytes.slice(i, i + 3));
      },
    });
    const fetcher = vi.fn<typeof fetch>(async () => new Response(body, { headers: { "content-type": "text/event-stream" } }));
    const transport = new BytePlusRestTransport({ apiKey: "test-key", fetch: fetcher });
    const stream = await transport.openEvents("sesn-test", { signal: signal() });
    await stream.ready;
    const event = await stream.events[Symbol.asyncIterator]().next();
    expect(event.value?.id).toBe("event-1");
    expect(event.value?.content).toEqual([{ type: "text", text: "cafe\u00e9" }]);
    await stream.close();
  });

  it("does not retry failed writes or expose provider response bodies", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response("private upstream detail", { status: 500 }));
    const transport = new BytePlusRestTransport({ apiKey: "test-key", fetch: fetcher });
    await expect(transport.sendEvents("sesn-test", [{ type: "user.message" }], signal())).rejects.toEqual(new ProviderHttpError(500));
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("fails when the stream never becomes ready", async () => {
    const body = new ReadableStream<Uint8Array>({ start() {} });
    const transport = new BytePlusRestTransport({
      apiKey: "test-key", readyTimeoutMs: 10,
      fetch: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
    });
    const stream = await transport.openEvents("sesn-test", { signal: signal() });
    await expect(stream.ready).rejects.toEqual(new AdapterError("STREAM_READY_TIMEOUT"));
    await stream.close();
  });

  it("rejects non-SSE responses, unsafe endpoints and invalid session IDs", async () => {
    expect(() => new BytePlusRestTransport({ apiKey: "test-key", baseUrl: "http://external.example" })).toThrow("INSECURE_BASE_URL");
    const transport = new BytePlusRestTransport({ apiKey: "test-key", fetch: async () => new Response("{}") });
    await expect(transport.openEvents("sesn-test", { signal: signal() })).rejects.toThrow("INVALID_STREAM_RESPONSE");
    await expect(transport.getSession("../another-session", signal())).rejects.toThrow("INVALID_IDENTIFIER");
  });

  it("verifies accepted event counts before treating a write as delivered", async () => {
    const transport = new BytePlusRestTransport({
      apiKey: "test-key", fetch: async () => new Response(JSON.stringify({ data: [] })),
    });
    await expect(transport.sendEvents("sesn-test", [{ type: "user.message" }], signal())).rejects.toThrow("INVALID_ACCEPTANCE_RECEIPT");
  });

  it("rejects multi-event writes before contacting the single-event native endpoint", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const transport = new BytePlusRestTransport({ apiKey: "test-key", fetch: fetcher });
    await expect(transport.sendEvents("sesn-test", [
      { type: "user.message" }, { type: "user.message" },
    ], signal())).rejects.toThrow("INVALID_EVENT_BATCH");
    expect(fetcher).not.toHaveBeenCalled();
  });
});
