import { AGUIError } from "@ag-ui/core";
import type { HttpAgentFetchFn } from "@/agent/types";

/** The most redirects followed for one request. */
export const MAX_SAME_ORIGIN_REDIRECTS = 5;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * A redirect may be followed only to the same origin, or from http to https
 * on the same host and the same (or both default) port.
 */
function isAllowedRedirect(from: URL, to: URL): boolean {
  if (from.origin === to.origin) return true;
  return (
    from.protocol === "http:" &&
    to.protocol === "https:" &&
    from.hostname === to.hostname &&
    from.port === to.port
  );
}

/** Resolves a possibly relative URL the way fetch would: against the page, if there is one. */
function resolveUrl(url: string): URL {
  const base = (globalThis as { location?: { href?: string } }).location?.href;
  try {
    return new URL(url, base);
  } catch {
    throw new AGUIError(
      `Cannot check a redirect from ${JSON.stringify(url)}: it is not an absolute URL`,
    );
  }
}

/**
 * Sends a request that carries credentials and follows redirects only within
 * the request's own origin.
 *
 * fetch's own redirect handling is disabled: it would re-send the request's
 * headers (and, for 307/308, its body) to any URL a response names. A
 * same-origin redirect, or an http to https upgrade on the same host and
 * port, is followed by re-sending the original request unchanged, up to
 * MAX_SAME_ORIGIN_REDIRECTS times. Any other redirect throws before a request
 * reaches the new location. So does a redirect whose target cannot be read
 * (a browser's opaque redirect).
 *
 * `init.body` must be replayable (a string or similar), as it may be sent again.
 */
export async function fetchWithSameOriginRedirects(
  fetchFn: HttpAgentFetchFn,
  url: string,
  init: RequestInit,
): Promise<Response> {
  const manualInit: RequestInit = { ...init, redirect: "manual" };
  let current = url;

  for (let hops = 0; ; hops++) {
    const response = await fetchFn(current, manualInit);

    let to: URL;
    try {
      // Browsers hide the status and Location of a redirect fetched with
      // redirect: "manual", so the target cannot be checked: fail closed.
      if (response.type === "opaqueredirect") {
        throw new AGUIError(
          `${current} answered with a redirect whose target cannot be inspected; ` +
            `configure the final URL instead`,
        );
      }

      const location = REDIRECT_STATUSES.has(response.status)
        ? response.headers.get("location")
        : null;
      if (location === null) return response;

      const from = resolveUrl(current);
      to = new URL(location, from);
      if (!isAllowedRedirect(from, to)) {
        throw new AGUIError(
          `Refused cross-origin redirect from ${from.origin} to ${to.origin}; ` +
            `configure the final URL instead`,
        );
      }
      if (hops >= MAX_SAME_ORIGIN_REDIRECTS) {
        throw new AGUIError(
          `Too many redirects (more than ${MAX_SAME_ORIGIN_REDIRECTS}) starting at ${url}`,
        );
      }
    } catch (error) {
      await discardBody(response);
      throw error;
    }

    await discardBody(response);
    current = to.href;
  }
}

/**
 * Cancels the body of a redirect response that will not be read, so the
 * connection is released (in Node, returned to or dropped from the pool).
 */
async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch (error) {
    // The caller goes on to throw or to send the next request either way;
    // a failed cancel only means this connection may not be released.
    console.warn("Failed to cancel HTTP redirect response body:", error);
  }
}
