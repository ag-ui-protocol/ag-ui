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

/** Releases a response that will not be returned to the caller. */
async function discard(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => {});
}

/**
 * The origin of the page, in a browser window only. There the browser itself
 * enforces `mode: "same-origin"` on every redirect hop.
 */
function windowOrigin(): string | undefined {
  const scope = globalThis as { document?: unknown; location?: { origin?: string } };
  if (scope.document === undefined) return undefined;
  return scope.location?.origin;
}

/**
 * Checks the response that fetch returned against the URL it was sent to.
 * This holds even when a fetch implementation ignored `redirect: "manual"`
 * and followed a redirect itself: such a response is refused, and no data
 * from it reaches the caller.
 */
async function assertNotFollowedElsewhere(
  response: Response,
  sentTo: string,
  allowFollowed: boolean,
): Promise<void> {
  // A URL that cannot be resolved here (relative, with no page to resolve it
  // against) has nothing to compare with; the `redirected` check still applies.
  const base = (globalThis as { location?: { href?: string } }).location?.href;
  let from: URL | undefined;
  let to: URL | undefined;
  if (response.url) {
    try {
      from = new URL(sentTo, base);
      to = new URL(response.url);
    } catch {
      from = to = undefined;
    }
  }
  if (from && to && !isAllowedRedirect(from, to)) {
    await discard(response);
    throw new AGUIError(
      `Refused cross-origin redirect from ${from.origin} to ${to.origin}; ` +
        `configure the final URL instead`,
    );
  }
  if (response.redirected && !allowFollowed) {
    await discard(response);
    throw new AGUIError(
      `${sentTo} answered with a redirect that fetch followed without checking it ` +
        `(the fetch implementation ignored redirect: "manual"); configure the final URL instead`,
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
 * reaches the new location.
 *
 * Every response is also checked after fetch returns: if fetch followed a
 * redirect itself (`response.redirected`, or a `response.url` on another
 * origin), the call fails. This covers fetch implementations that ignore
 * `redirect: "manual"`.
 *
 * Browsers hide the target of a redirect fetched with `redirect: "manual"`
 * (an opaque redirect). In a browser window, when the request URL is on the
 * page's own origin, the request is sent again with `mode: "same-origin"`
 * and `redirect: "follow"`: the browser then follows only same-origin
 * redirects and fails with a network error, before it sends anything, on a
 * hop to another origin. We do not use `redirect: "follow"` with the default
 * CORS mode: there the browser would re-send custom headers (and, for
 * 307/308, the body) to any origin that accepts the CORS preflight, before
 * any check after the response could run. So an opaque redirect from a URL
 * on another origin than the page still fails closed.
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

    if (response.type === "opaqueredirect") {
      await discard(response);
      const from = resolveUrl(current);
      if (from.origin === windowOrigin()) {
        return fetchFollowingSameOriginOnly(fetchFn, from, init);
      }
      throw new AGUIError(
        `${current} answered with a redirect whose target cannot be inspected; ` +
          `configure the final URL instead`,
      );
    }

    await assertNotFollowedElsewhere(response, current, false);

    const location = REDIRECT_STATUSES.has(response.status)
      ? response.headers.get("location")
      : null;
    if (location === null) return response;

    const from = resolveUrl(current);
    const to = new URL(location, from);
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

    await discard(response);
    current = to.href;
  }
}

/**
 * Re-sends a request whose URL is on the page's origin and lets the browser
 * follow its redirects, restricted to that origin by `mode: "same-origin"`.
 * The browser applies its own redirect limit here.
 */
async function fetchFollowingSameOriginOnly(
  fetchFn: HttpAgentFetchFn,
  from: URL,
  init: RequestInit,
): Promise<Response> {
  let response: Response;
  try {
    response = await fetchFn(from.href, { ...init, mode: "same-origin", redirect: "follow" });
  } catch (error) {
    if ((error as { name?: unknown } | null)?.name === "AbortError") throw error;
    throw new AGUIError(
      `${from.href} answered with a redirect that could not be followed within ` +
        `${from.origin}; configure the final URL instead (${String(error)})`,
    );
  }
  if (response.type === "opaqueredirect") {
    await discard(response);
    throw new AGUIError(
      `${from.href} answered with a redirect whose target cannot be inspected; ` +
        `configure the final URL instead`,
    );
  }
  await assertNotFollowedElsewhere(response, from.href, true);
  return response;
}
