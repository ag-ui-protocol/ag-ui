import { AGUIError, fetchWithoutRedirects } from "@ag-ui/client";
import { Client as LangGraphClient } from "@langchain/langgraph-sdk";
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
 * The SDK caller options that send every request through
 * `fetchWithoutRedirects` and fail a refused one at once.
 *
 * The SDK retries, with backoff, any error its fetch throws. It gives up on a
 * failed response when `onFailedResponseHook` throws, so a refusal is handed
 * to the SDK as a failed response and the hook throws the refusal itself. Any
 * other error or failed response is left to the SDK.
 */
function refuseRedirects(
  deploymentUrl: string | undefined,
  fetchHonorsManualRedirect: boolean,
) {
  const refusals = new WeakMap<Response, AGUIError>();
  return {
    fetch: async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      try {
        return await fetchWithoutRedirects(
          (target: string | URL | Request, requestInit: RequestInit) =>
            installedFetch(deploymentUrl)(target, requestInit),
          input,
          init,
          { fetchHonorsManualRedirect },
        );
      } catch (error) {
        if (!(error instanceof AGUIError)) throw error;
        // Never seen by a caller. The status only has to be a failure that
        // the SDK passes to the hook; it skips the hook for common 4xx ones.
        const refused = new Response(null, { status: 421 });
        refusals.set(refused, error);
        return refused;
      }
    },
    // The SDK ignores the returned value.
    onFailedResponseHook: async (response?: Response) => {
      const refusal = response && refusals.get(response);
      if (refusal) throw refusal;
      return false;
    },
  };
}

/**
 * Builds the LangGraph SDK client a LangGraphAgent uses when `config.client`
 * is not given.
 *
 * Every request carries the headers from `headerFactory` on top of
 * `propertyHeaders` and the API key, and follows no redirect: following one
 * would re-send those headers (only Authorization is dropped across origins)
 * and the run input to the Location URL. Each request the client sends
 * (plain, streaming, stream reconnects and run status checks) goes through
 * `fetchWithoutRedirects` from `@ag-ui/client`:
 * - on a runtime whose fetch follows redirects itself (React Native, or the
 *   whatwg-fetch polyfill), nothing is sent unless
 *   `config.fetchHonorsManualRedirect` is exactly `true`;
 * - every request is sent with `redirect: "manual"`;
 * - a redirect, or a response fetch reached by following one, fails the call,
 *   without a retry.
 * Endpoints behind a redirect must be configured with their final URL.
 *
 * A client given as `config.client` is used as it is: refusing redirects is
 * then up to whoever built it.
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
  return new LangGraphClient({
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
    callerOptions: refuseRedirects(
      config.deploymentUrl,
      // Only a literal `true` opts in; untyped config can carry "false" or 1.
      config.fetchHonorsManualRedirect === true,
    ),
  });
}
