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
 * reaches the new location. So does a redirect whose target cannot be read
 * (a browser's opaque redirect).
 *
 * A redirect that keeps the body is refused if `init.body` cannot be sent
 * again (a stream or an async iterable). A redirect is also refused if its
 * Location is not a valid URL or carries credentials.
 *
 * The body of every redirect response that is not returned is cancelled, so
 * its connection is released.
 *
 * The caller's `init.redirect` is honored where it is stricter than this
 * policy:
 * - "error": passed to fetch unchanged, so no redirect is followed and fetch
 *   rejects on one.
 * - "manual": passed to fetch unchanged, and the 3xx response (or a browser's
 *   opaque redirect) is returned to the caller untouched, which is what
 *   "manual" means in Fetch. Nothing is followed.
 * - "follow" or unset: replaced by the same-origin handling above.
 */
export async function fetchWithSameOriginRedirects(
  fetchFn: HttpAgentFetchFn,
  url: string,
  init: RequestInit,
): Promise<Response> {
  if (init.redirect === "error" || init.redirect === "manual") {
    return fetchFn(url, init);
  }

  let currentInit: RequestInit = { ...init, redirect: "manual" };
  let current = url;

  for (let hops = 0; ; hops++) {
    const response = await fetchFn(current, currentInit);

    let to: URL;
    let nextInit: RequestInit;
    try {
      // Browsers hide the status and Location of a redirect fetched with
      // redirect: "manual", so the target cannot be checked: fail closed.
      if (response.type === "opaqueredirect") {
        throw new AGUIError(
          `${originForMessage(current)} answered with a redirect whose target cannot be inspected; ` +
            `configure the final URL instead`,
        );
      }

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
