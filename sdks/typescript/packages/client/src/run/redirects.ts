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
 * port, is followed up to MAX_SAME_ORIGIN_REDIRECTS times. It keeps the
 * request's headers. It changes the method and body as fetch does: a 303 (or
 * a 301 or 302 after a POST) is followed with a GET and no body; a 307 or 308
 * re-sends the same method and body. Any other redirect throws before a request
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
  let currentInit: RequestInit = { ...init, redirect: "manual" };
  let current = url;

  for (let hops = 0; ; hops++) {
    const response = await fetchFn(current, currentInit);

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

    await response.body?.cancel().catch(() => {});
    current = to.href;
    currentInit = initForRedirect(response.status, currentInit);
  }
}
