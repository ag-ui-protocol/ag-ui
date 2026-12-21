import { Client as LangGraphClient } from "@langchain/langgraph-sdk";
import type { LangGraphAgentConfig } from "./agent";

const NOT_FOLLOWED =
  "redirects are not followed; configure the final URL instead";

/**
 * Names a request in an error message by its origin only. The path and query
 * can carry credentials and are left out.
 */
function originForMessage(url: string) {
  try {
    const origin = new URL(url).origin;
    return origin === "null" ? "the LangGraph deployment" : origin;
  } catch {
    return "the LangGraph deployment";
  }
}

/**
 * Fails, at once, a request that was answered with a redirect.
 *
 * The request was sent with `redirect: "manual"`, so a redirect comes back as
 * a 3xx response (an opaque redirect in a browser) and nothing was re-sent.
 * The SDK turns that response into an HTTP error and, as it is not a status
 * the SDK gives up on, would retry it with backoff. It calls this hook first:
 * an error thrown here ends the call without a retry. Any other failed
 * response is left to the SDK; the SDK ignores the returned value.
 */
async function refuseRedirect(response?: Response) {
  // The SDK always passes the response; its callback type has it optional.
  if (response === undefined) return false;
  if (response.type === "opaqueredirect") {
    throw new Error(
      `Refused a redirect from ${originForMessage(response.url)}: ${NOT_FOLLOWED}`,
    );
  }
  const isRedirect = response.status >= 300 && response.status < 400;
  if (isRedirect) {
    throw new Error(
      `Refused a ${response.status} redirect from ${originForMessage(response.url)}: ${NOT_FOLLOWED}`,
    );
  }
  return false;
}

/**
 * Builds the LangGraph SDK client a LangGraphAgent uses when `config.client`
 * is not given.
 *
 * Every request carries the headers from `headerFactory` on top of
 * `propertyHeaders` and the API key, and follows no redirect: following one
 * would re-send those headers (only Authorization is dropped across origins)
 * and the run input to the Location URL. Each request the client sends
 * (plain, streaming, stream reconnects and run status checks) passes through
 * `onRequest`, which sets `redirect: "manual"`; a redirect then fails the
 * call, without a retry. Endpoints behind a redirect must be configured with
 * their final URL.
 *
 * A client given as `config.client` is used as it is: refusing redirects is
 * then up to whoever built it.
 */
export function createLangGraphClient(
  config: Pick<
    LangGraphAgentConfig,
    "deploymentUrl" | "langsmithApiKey" | "propertyHeaders"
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
    callerOptions: { onFailedResponseHook: refuseRedirect },
  });
}
