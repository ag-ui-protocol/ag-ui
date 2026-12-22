import {
  createOpencodeClient,
  type Event,
  type Message,
  type Part,
  type PermissionRequest,
  type QuestionRequest,
  type OpencodeClientConfig,
} from "@opencode-ai/sdk/v2";

export interface OpenCodeTransport {
  create(signal: AbortSignal): Promise<string>;
  subscribe(signal: AbortSignal): Promise<AsyncIterable<Event>>;
  prompt(
    sessionID: string,
    messageID: string,
    text: string,
    signal: AbortSignal,
    system?: string,
  ): Promise<void>;
  messages(
    sessionID: string,
    signal: AbortSignal,
  ): Promise<Array<{ info: Message; parts: Part[] }>>;
  abort(sessionID: string): Promise<void>;
  permissions(signal: AbortSignal): Promise<PermissionRequest[]>;
  questions(signal: AbortSignal): Promise<QuestionRequest[]>;
  replyPermission(
    id: string,
    reply: "once" | "always" | "reject",
    signal: AbortSignal,
  ): Promise<void>;
  replyQuestion(
    id: string,
    answers: string[][] | undefined,
    signal: AbortSignal,
  ): Promise<void>;
}
export interface TransportOptions {
  baseUrl: string;
  directory: string;
  headers?: OpencodeClientConfig["headers"];
  model?: { providerID: string; modelID: string };
}
export function createSdkTransport(
  options: TransportOptions,
): OpenCodeTransport {
  const headers = (() => {
    if (!(options.headers instanceof Headers || Array.isArray(options.headers)))
      return options.headers;
    const normalized: Record<string, string> = {};
    new Headers(options.headers).forEach((value, name) => {
      normalized[name] = value;
    });
    return normalized;
  })();
  const upstream = new URL(options.baseUrl);
  if (
    headers &&
    Object.values(headers).some((value) => value != null) &&
    upstream.protocol !== "https:" &&
    !(
      upstream.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(upstream.hostname)
    )
  )
    throw new Error("Credentialed OpenCode connections require HTTPS");
  const safeFetch: typeof fetch = async (request) => {
    // The SDK sets redirect: follow for REST and SSE requests. Never forward
    // operator-supplied headers to a redirect destination.
    const safeRequest = new Request(request, { redirect: "error" });
    const response = await fetch(safeRequest);
    if (
      !response.ok ||
      !new URL(safeRequest.url).pathname.endsWith("/event") ||
      !response.body
    )
      return response;
    // The pinned SDK does not catch a rejected reader.cancel() during abort.
    // Keep its reader healthy even if the upstream SSE body errors; a clean
    // stream end is reported by the bridge as a failed run.
    const reader = response.body.getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) controller.close();
          else controller.enqueue(value);
        } catch {
          try {
            controller.close();
          } catch {
            // The consumer may have cancelled while the read was pending.
          }
        }
      },
      async cancel() {
        try {
          await reader.cancel();
        } catch {
          // An already errored upstream body cannot be cancelled again.
        }
      },
    });
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
  const client = createOpencodeClient({
    baseUrl: options.baseUrl,
    directory: options.directory,
    headers,
    fetch: safeFetch,
  });
  const directory = options.directory;
  return {
    async create(signal) {
      const result = await client.session.create(
        { directory, title: "AG-UI conversation" },
        { signal, throwOnError: true },
      );
      return result.data.id;
    },
    async subscribe(signal) {
      const request = new AbortController();
      const cancel = () => request.abort(signal.reason);
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) cancel();
      let iterator: AsyncIterator<Event> | undefined;
      try {
        const { stream } = await client.event.subscribe(
          { directory },
          { signal: request.signal, sseMaxRetryAttempts: 1 },
        );
        // The SDK stream is lazy: awaiting subscribe alone does NOT establish a subscription.
        iterator = stream[Symbol.asyncIterator]();
        const first = await iterator.next();
        if (first.done || first.value.type !== "server.connected")
          throw new Error("OpenCode subscription handshake failed");
        const activeIterator = iterator;
        return {
          async *[Symbol.asyncIterator]() {
            try {
              while (true) {
                const next = await activeIterator.next();
                if (next.done) return;
                yield next.value;
              }
            } finally {
              request.abort();
              signal.removeEventListener("abort", cancel);
              try {
                await activeIterator.return?.();
              } catch {
                // The request has already been aborted.
              }
            }
          },
        };
      } catch (error) {
        request.abort();
        signal.removeEventListener("abort", cancel);
        try {
          await iterator?.return?.();
        } catch {
          // The failed handshake is already being reported.
        }
        throw error;
      }
    },
    async prompt(sessionID, messageID, text, signal, system) {
      await client.session.promptAsync(
        {
          directory,
          sessionID,
          messageID,
          model: options.model,
          system,
          parts: [{ type: "text", text }],
        },
        { signal, throwOnError: true },
      );
    },
    async messages(sessionID, signal) {
      return (
        await client.session.messages(
          { directory, sessionID },
          { signal, throwOnError: true },
        )
      ).data;
    },
    async abort(sessionID) {
      await client.session.abort(
        { directory, sessionID },
        { signal: AbortSignal.timeout(5000), throwOnError: true },
      );
    },
    async permissions(signal) {
      return (
        await client.permission.list(
          { directory },
          { signal, throwOnError: true },
        )
      ).data;
    },
    async questions(signal) {
      return (
        await client.question.list(
          { directory },
          { signal, throwOnError: true },
        )
      ).data;
    },
    async replyPermission(requestID, reply, signal) {
      await client.permission.reply(
        { directory, requestID, reply },
        { signal, throwOnError: true },
      );
    },
    async replyQuestion(requestID, answers, signal) {
      if (answers)
        await client.question.reply(
          { directory, requestID, answers },
          { signal, throwOnError: true },
        );
      else
        await client.question.reject(
          { directory, requestID },
          { signal, throwOnError: true },
        );
    },
  };
}
