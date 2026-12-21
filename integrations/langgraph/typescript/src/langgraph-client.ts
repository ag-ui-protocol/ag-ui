import { AGUIError, fetchWithoutRedirects } from "@ag-ui/client";
import {
  Client as LangGraphClient,
  ProtocolSseTransportAdapter,
  RunsClient,
  ThreadsClient,
  type ClientConfig,
  type ThreadStream,
  type ThreadStreamOptions,
} from "@langchain/langgraph-sdk/client";
import type { LangGraphAgentConfig } from "./agent";

/**
 * The fetch the SDK would use if it were given none: the in-process fetch a
 * LangGraph server installs, for a client without a deployment URL; else the
 * one set with the SDK's `overrideFetchImplementation`; else the global fetch.
 * Looked up per request, so the fetch is whatever is installed when the
 * request is sent.
 */
function installedFetch(deploymentUrl: string | undefined): typeof fetch {
  const installed = globalThis as {
    [key: symbol]: typeof fetch | undefined;
  };
  const inProcess = deploymentUrl
    ? undefined
    : installed[Symbol.for("langgraph_api:fetch")];
  return inProcess ?? installed[Symbol.for("lg:fetch_implementation")] ?? fetch;
}

/**
 * Sends the SDK's requests through `fetchWithoutRedirects`, and makes a
 * refused one fail the SDK call at once.
 *
 * The SDK retries, with backoff, any error its fetch throws, so a refusal is
 * not thrown from `fetch`. It is handed to the SDK as a failed response, which
 * each kind of request turns into an error in its own way:
 * - an ordinary request, and a command of a thread stream, calls
 *   `onFailedResponse`, which throws the refusal;
 * - an event stream of a thread stream throws an error that contains the
 *   `message` of the response body, and does not reconnect after a 4xx;
 * - a run status check takes the response to mean the run is over, and ends
 *   the run stream normally. `failIfRefused` throws the refusal there.
 */
class RedirectGuard {
  readonly #refusals = new WeakMap<Response, AGUIError>();
  readonly #refusedStreams = new WeakMap<AbortSignal, AGUIError>();
  readonly #deploymentUrl: string | undefined;
  readonly #fetchHonorsManualRedirect: boolean;

  constructor(
    deploymentUrl: string | undefined,
    fetchHonorsManualRedirect: boolean,
  ) {
    this.#deploymentUrl = deploymentUrl;
    this.#fetchHonorsManualRedirect = fetchHonorsManualRedirect;
  }

  readonly fetch = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    try {
      return await fetchWithoutRedirects(
        (target: string | URL | Request, requestInit: RequestInit) =>
          installedFetch(this.#deploymentUrl)(target, requestInit),
        input,
        init,
        { fetchHonorsManualRedirect: this.#fetchHonorsManualRedirect },
      );
    } catch (error) {
      if (!(error instanceof AGUIError)) throw error;
      // 421 is a 4xx, and not one of those the SDK skips the hook for.
      const refused = new Response(JSON.stringify({ message: error.message }), {
        status: 421,
        statusText: "Redirect refused",
      });
      this.#refusals.set(refused, error);
      if (init?.signal) this.#refusedStreams.set(init.signal, error);
      return refused;
    }
  };

  // The SDK ignores the returned value.
  readonly onFailedResponse = async (response?: Response) => {
    const refusal = response && this.#refusals.get(response);
    if (refusal) throw refusal;
    return false;
  };

  /**
   * Runs an SDK stream, and throws when it ends after a refused request.
   *
   * The stream gets an abort signal of its own, which follows the caller's.
   * The SDK passes it on to each request of the stream, so a refusal is
   * matched to the stream it belongs to, also when streams run at the same
   * time or share the caller's signal.
   */
  async *failIfRefused<T>(
    callerSignal: AbortSignal | undefined,
    stream: (signal: AbortSignal) => AsyncGenerator<T>,
  ): AsyncGenerator<T> {
    const controller = new AbortController();
    const abort = () => controller.abort(callerSignal?.reason);
    if (callerSignal?.aborted) abort();
    callerSignal?.addEventListener("abort", abort);
    try {
      yield* stream(controller.signal);
      const refusal = this.#refusedStreams.get(controller.signal);
      if (refusal) throw refusal;
    } finally {
      callerSignal?.removeEventListener("abort", abort);
    }
  }
}

/** What the SDK's `streamWithRetry` yields, and the option used of it here. */
type StreamPart = { id?: string; event: string; data: unknown };
type StreamConfig = { endpoint: string; signal?: AbortSignal };

class GuardedRunsClient extends RunsClient {
  readonly #guard: RedirectGuard;

  constructor(config: ClientConfig, guard: RedirectGuard) {
    super(config);
    this.#guard = guard;
  }

  protected streamWithRetry<T extends StreamPart>(
    config: StreamConfig,
  ): AsyncGenerator<T> {
    return this.#guard.failIfRefused(config.signal, (signal) =>
      super.streamWithRetry<T>({ ...config, signal }),
    );
  }
}

class GuardedThreadsClient extends ThreadsClient {
  readonly #guard: RedirectGuard;

  constructor(config: ClientConfig, guard: RedirectGuard) {
    super(config);
    this.#guard = guard;
  }

  protected streamWithRetry<T extends StreamPart>(
    config: StreamConfig,
  ): AsyncGenerator<T> {
    return this.#guard.failIfRefused(config.signal, (signal) =>
      super.streamWithRetry<T>({ ...config, signal }),
    );
  }

  /**
   * The SDK's own SSE transport sends through the global fetch, not through
   * `callerOptions.fetch`, so it is built here with the guarded one.
   *
   * A `fetch` or a transport object the caller passes is used as it is. The
   * SDK's WebSocket transport is left to the SDK, which refuses to open it for
   * a client with an `onRequest` hook, as this one is.
   */
  stream<TExtensions extends Record<string, unknown> = Record<string, unknown>>(
    options: ThreadStreamOptions,
  ): ThreadStream<TExtensions>;
  stream<TExtensions extends Record<string, unknown> = Record<string, unknown>>(
    threadId: string,
    options: ThreadStreamOptions,
  ): ThreadStream<TExtensions>;
  stream<TExtensions extends Record<string, unknown> = Record<string, unknown>>(
    threadIdOrOptions: string | ThreadStreamOptions,
    options?: ThreadStreamOptions,
  ): ThreadStream<TExtensions> {
    // The SDK binds the transport to the thread ID, given or generated.
    return typeof threadIdOrOptions === "string"
      ? super.stream<TExtensions>(
          threadIdOrOptions,
          this.#withGuardedTransport(options as ThreadStreamOptions),
        )
      : super.stream<TExtensions>(
          this.#withGuardedTransport(threadIdOrOptions ?? options),
        );
  }

  #withGuardedTransport(options: ThreadStreamOptions): ThreadStreamOptions {
    const transport =
      options.transport ??
      (this.streamProtocol === "v2-websocket" ? "websocket" : "sse");
    if (options.fetch || transport !== "sse") return options;
    return {
      ...options,
      transport: new ProtocolSseTransportAdapter({
        apiUrl: this.apiUrl,
        defaultHeaders: this.defaultHeaders,
        onRequest: this.onRequest,
        maxReconnectAttempts: options.maxReconnectAttempts,
        reconnectDelayMs: options.reconnectDelayMs,
        onReconnect: options.onReconnect,
        onConnected: options.onConnected,
        idleReconnect: options.streamIdleReconnect,
        asyncCaller: this.asyncCaller,
        fetch: this.#guard.fetch,
      }),
    };
  }
}

/**
 * Builds the LangGraph SDK client a LangGraphAgent uses when `config.client`
 * is not given.
 *
 * Every request carries the headers from `headerFactory` on top of
 * `propertyHeaders` and the API key, and follows no redirect: following one
 * would re-send those headers (only Authorization is dropped across origins)
 * and the run input to the Location URL. Each request the client sends
 * (plain, streaming, stream reconnects, run status checks and
 * `threads.stream`) goes through `fetchWithoutRedirects` from `@ag-ui/client`:
 * - on a runtime whose fetch follows redirects itself (React Native, or the
 *   whatwg-fetch polyfill), nothing is sent unless
 *   `config.fetchHonorsManualRedirect` is exactly `true`;
 * - every request is sent with `redirect: "manual"`;
 * - a redirect, or a response fetch reached by following one, fails the call
 *   or the stream it belongs to, without a retry.
 * Endpoints behind a redirect must be configured with their final URL.
 *
 * A client given as `config.client` is used as it is: refusing redirects is
 * then up to whoever built it. So is a `fetch` or a transport object passed to
 * `threads.stream`.
 */
export function createLangGraphClient(
  config: Pick<
    LangGraphAgentConfig,
    | "deploymentUrl"
    | "langsmithApiKey"
    | "propertyHeaders"
    | "fetchHonorsManualRedirect"
  >,
  headerFactory: () => Record<string, string>,
) {
  const guard = new RedirectGuard(
    config.deploymentUrl,
    // Only a literal `true` opts in; untyped config can carry "false" or 1.
    config.fetchHonorsManualRedirect === true,
  );
  const clientConfig: ClientConfig = {
    apiUrl: config.deploymentUrl,
    apiKey: config.langsmithApiKey,
    defaultHeaders: { ...(config.propertyHeaders ?? {}) },
    onRequest: (_url, init) => {
      const withoutRedirects: RequestInit = { ...init, redirect: "manual" };
      const dynamicHeaders = headerFactory();
      if (!dynamicHeaders || Object.keys(dynamicHeaders).length === 0) {
        return withoutRedirects;
      }
      return {
        ...withoutRedirects,
        headers: {
          ...(init.headers as Record<string, string>),
          ...dynamicHeaders,
        },
      };
    },
    callerOptions: {
      fetch: guard.fetch,
      onFailedResponseHook: guard.onFailedResponse,
    },
  };
  const client = new LangGraphClient(clientConfig);
  client.runs = new GuardedRunsClient(clientConfig, guard);
  client.threads = new GuardedThreadsClient(clientConfig, guard);
  return client;
}
