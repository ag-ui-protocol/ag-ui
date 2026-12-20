import { AGUIError } from "@ag-ui/core";
import type { HttpAgentFetchFn } from "@/agent/types";

/** The most redirects followed for one request. */
export const MAX_SAME_ORIGIN_REDIRECTS = 5;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** True for an http or https URL. Any other scheme has an opaque origin. */
function hasTupleOrigin(url: URL): boolean {
  return url.protocol === "http:" || url.protocol === "https:";
}

/** The origin for an error message: an opaque origin is named by its scheme. */
function describeOrigin(url: URL): string {
  return hasTupleOrigin(url) ? url.origin : `an opaque ${url.protocol} origin`;
}

/**
 * A redirect may be followed only to the same origin, or from http to https
 * on the same host and the same (or both default) port.
 *
 * An opaque origin (any scheme other than http or https, whose `origin` is
 * the string "null") is never the same as any other origin, so a redirect
 * from or to one is never followed.
 */
function isAllowedRedirect(from: URL, to: URL): boolean {
  if (!hasTupleOrigin(from) || !hasTupleOrigin(to)) return false;
  if (from.origin === to.origin) return true;
  return (
    from.protocol === "http:" &&
    to.protocol === "https:" &&
    from.hostname === to.hostname &&
    from.port === to.port
  );
}

/** Headers that describe a request body; the Fetch standard drops them with the body. */
const REQUEST_BODY_HEADERS = [
  "content-encoding",
  "content-language",
  "content-location",
  "content-type",
  "content-length",
];

/**
 * Returns the request to send to a redirect's target, by the Fetch standard's
 * rules: a 303 (for any method other than GET or HEAD), or a 301 or 302 after
 * a POST, becomes a GET with no body and no body headers. Any other redirect
 * (including every 307 and 308) keeps the method and body.
 */
function initForRedirect(status: number, init: RequestInit): RequestInit {
  const method = (init.method ?? "GET").toUpperCase();
  const toGet =
    ((status === 301 || status === 302) && method === "POST") ||
    (status === 303 && method !== "GET" && method !== "HEAD");
  if (!toGet) return init;

  const headers = new Headers(init.headers);
  for (const name of REQUEST_BODY_HEADERS) headers.delete(name);
  const { body: _body, ...rest } = init;
  return { ...rest, method: "GET", headers };
}

/**
 * True when a request body can be sent a second time with the same content:
 * no body, a string, an ArrayBuffer or view, a Blob, URLSearchParams or
 * FormData. A stream or async iterable is consumed by the first request.
 */
function isReplayableBody(body: RequestInit["body"]): boolean {
  if (body === undefined || body === null) return true;
  return (
    typeof body === "string" ||
    body instanceof ArrayBuffer ||
    ArrayBuffer.isView(body) ||
    (typeof Blob !== "undefined" && body instanceof Blob) ||
    (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) ||
    (typeof FormData !== "undefined" && body instanceof FormData)
  );
}

/** Resolves a possibly relative URL the way fetch would: against the page, if there is one. */
function parseUrl(url: string): URL | undefined {
  const base = (globalThis as { location?: { href?: string } }).location?.href;
  try {
    return new URL(url, base);
  } catch {
    return undefined;
  }
}

function resolveUrl(url: string): URL {
  const parsed = parseUrl(url);
  if (parsed === undefined) {
    throw new AGUIError("Cannot check a redirect from the request URL: it is not an absolute URL");
  }
  return parsed;
}

/**
 * Names a URL in an error message by its origin only. The path, query,
 * fragment and userinfo can carry credentials and are left out.
 */
function originForMessage(url: string): string {
  const origin = parseUrl(url)?.origin;
  return origin === undefined || origin === "null" ? "the request URL" : origin;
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
  let from: URL | undefined;
  let to: URL | undefined;
  if (response.url) {
    from = parseUrl(sentTo);
    try {
      to = new URL(response.url);
    } catch {
      to = undefined;
    }
  }
  if (from && to) {
    // A response that was not redirected reports the request URL without its
    // fragment. Only a different URL means fetch followed a redirect.
    from.hash = "";
    if (to.href !== from.href && !isAllowedRedirect(from, to)) {
      await discardBody(response);
      throw new AGUIError(
        `Refused cross-origin redirect from ${describeOrigin(from)} to ${describeOrigin(to)}; ` +
          `configure the final URL instead`,
      );
    }
  }
  if (response.redirected && !allowFollowed) {
    await discardBody(response);
    throw new AGUIError(
      `${originForMessage(sentTo)} answered with a redirect that fetch followed without ` +
        `checking it (the fetch implementation ignored redirect: "manual"); ` +
        `configure the final URL instead`,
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
 * port, is followed up to MAX_SAME_ORIGIN_REDIRECTS times. It keeps the
 * request's headers. It changes the method and body as fetch does: a 303 (or
 * a 301 or 302 after a POST) is followed with a GET and no body; a 307 or 308
 * re-sends the same method and body. Any other redirect throws before a request
 * reaches the new location.
 *
 * A redirect that keeps the body is refused if `init.body` cannot be sent
 * again (a stream or an async iterable). A redirect is also refused if its
 * Location is not a valid URL or carries credentials.
 *
 * The body of every redirect response that is not returned is cancelled, so
 * its connection is released.
 *
 * Every response is also checked after fetch returns: if fetch followed a
 * redirect itself (`response.redirected`, or a `response.url` on another
 * origin), the call fails. This covers fetch implementations that ignore
 * `redirect: "manual"`.
 *
 * Browsers hide the target of a redirect fetched with `redirect: "manual"`
 * (an opaque redirect). So in a browser window, when the request URL is on
 * the page's own origin, the request is sent once with `mode: "same-origin"`
 * and `redirect: "follow"`: the browser then follows only same-origin
 * redirects and fails with a network error, before it sends anything, on a
 * hop to another origin. We do not use `redirect: "follow"` with the default
 * CORS mode: there the browser would re-send custom headers (and, for
 * 307/308, the body) to any origin that accepts the CORS preflight, before
 * any check after the response could run. So an opaque redirect from a URL
 * on another origin than the page fails closed.
 *
 * The caller's `init.redirect` is honored where it is stricter than this
 * policy:
 * - "error": passed to fetch unchanged, so no redirect is followed and fetch
 *   rejects on one.
 * - "manual": passed to fetch unchanged, and the 3xx response (or a browser's
 *   opaque redirect) is returned to the caller untouched, which is what
 *   "manual" means in Fetch. Nothing is followed.
 * - "follow" or unset: replaced by the same-origin handling above.
 * In the first two cases the response is still checked after fetch returns,
 * in case the fetch implementation followed a redirect anyway.
 */
export async function fetchWithSameOriginRedirects(
  fetchFn: HttpAgentFetchFn,
  url: string,
  init: RequestInit,
): Promise<Response> {
  if (init.redirect === "error" || init.redirect === "manual") {
    const response = await fetchFn(url, init);
    await assertNotFollowedElsewhere(response, url, false);
    return response;
  }

  // In a browser window, a request on the page's own origin is sent once, in
  // same-origin mode. Sending it first with redirect: "manual" would only
  // return an opaque redirect, and the request would have to be sent again.
  const pageOrigin = windowOrigin();
  if (pageOrigin !== undefined) {
    const target = parseUrl(url);
    if (target !== undefined && hasTupleOrigin(target) && target.origin === pageOrigin) {
      return fetchWithinPageOrigin(fetchFn, target, init);
    }
  }

  let currentInit: RequestInit = { ...init, redirect: "manual" };
  let current = url;

  for (let hops = 0; ; hops++) {
    const response = await fetchFn(current, currentInit);

    // Browsers hide the status and Location of a redirect fetched with
    // redirect: "manual", so the target cannot be checked: fail closed.
    if (response.type === "opaqueredirect") {
      await discardBody(response);
      throw new AGUIError(
        `${originForMessage(current)} answered with a redirect whose target cannot be inspected; ` +
          `configure the final URL instead`,
      );
    }

    await assertNotFollowedElsewhere(response, current, false);

    let to: URL;
    let nextInit: RequestInit;
    try {
      const location = REDIRECT_STATUSES.has(response.status)
        ? response.headers.get("location")
        : null;
      if (location === null) return response;

      const from = resolveUrl(current);
      try {
        to = new URL(location, from);
      } catch {
        throw new AGUIError(
          `Cannot follow a ${response.status} redirect from ${describeOrigin(from)}: ` +
            `its Location header is not a valid URL`,
        );
      }
      if (!isAllowedRedirect(from, to)) {
        throw new AGUIError(
          `Refused cross-origin redirect from ${describeOrigin(from)} to ${describeOrigin(to)}; ` +
            `configure the final URL instead`,
        );
      }
      // fetch rejects a URL with userinfo; name only the origins, never the credentials.
      if (to.username !== "" || to.password !== "") {
        throw new AGUIError(
          `Refused redirect from ${from.origin} to ${to.origin}: ` +
            `the target URL contains credentials`,
        );
      }
      if (hops >= MAX_SAME_ORIGIN_REDIRECTS) {
        throw new AGUIError(
          `Too many redirects (more than ${MAX_SAME_ORIGIN_REDIRECTS}) starting at ${originForMessage(url)}`,
        );
      }
      // A 307 or 308 sends the body again: never send a consumed body. A redirect
      // that becomes a GET drops the body, so there is nothing to replay.
      nextInit = initForRedirect(response.status, currentInit);
      if (!isReplayableBody(nextInit.body)) {
        throw new AGUIError(
          `Cannot follow a ${response.status} redirect from ${from.origin} to ${to.origin}: ` +
            `the request body cannot be sent again; use a string, ArrayBuffer, Blob, ` +
            `URLSearchParams or FormData body, or configure the final URL instead`,
        );
      }
    } catch (error) {
      await discardBody(response);
      throw error;
    }

    await discardBody(response);
    current = to.href;
    currentInit = nextInit;
  }
}

/**
 * Sends a request whose URL is on the page's origin and lets the browser
 * follow its redirects, restricted to that origin by `mode: "same-origin"`.
 * The browser applies its own redirect limit and method rules here, and
 * fails with a network error before it sends anything to another origin.
 */
async function fetchWithinPageOrigin(
  fetchFn: HttpAgentFetchFn,
  from: URL,
  init: RequestInit,
): Promise<Response> {
  let response: Response;
  try {
    response = await fetchFn(from.href, { ...init, mode: "same-origin", redirect: "follow" });
  } catch (error) {
    if ((error as { name?: unknown } | null)?.name === "AbortError") throw error;
    // The browser reports a refused cross-origin hop and any other network
    // failure the same way, so the message names both.
    throw new AGUIError(
      `Request to ${from.origin} failed; only redirects within ${from.origin} are ` +
        `followed, so configure the final URL if it redirects elsewhere (${String(error)})`,
    );
  }
  if (response.type === "opaqueredirect") {
    await discardBody(response);
    throw new AGUIError(
      `${from.origin} answered with a redirect whose target cannot be inspected; ` +
        `configure the final URL instead`,
    );
  }
  await assertNotFollowedElsewhere(response, from.href, true);
  return response;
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
