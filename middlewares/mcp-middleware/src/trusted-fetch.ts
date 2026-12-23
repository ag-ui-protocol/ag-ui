import { fetchWithoutRedirects } from "@ag-ui/client";

export interface TrustedFetchOptions {
  /**
   * Declares that the global fetch does not follow redirects itself: with
   * `redirect: "manual"` it returns the 3xx (or an opaque redirect) instead.
   * Needed only on a runtime whose fetch ignores `redirect: "manual"` (React
   * Native, or the whatwg-fetch polyfill); there, every request is refused
   * before it is sent unless this is exactly `true`.
   */
  fetchHonorsManualRedirect?: boolean;
}

/**
 * The fetch an MCP transport sends every request through: bound to one
 * origin, and following no redirect, so the configured headers and the
 * request body never leave that origin.
 *
 * A request to any other origin is rejected before it is sent. The rest is
 * `fetchWithoutRedirects` from `@ag-ui/client` over the global fetch:
 * - on a runtime whose fetch follows redirects itself (React Native, or the
 *   whatwg-fetch polyfill), nothing is sent unless
 *   `options.fetchHonorsManualRedirect` is exactly `true`;
 * - every request is sent with `redirect: "manual"`, which also overrides the
 *   `"follow"` the SSE transport's event source asks for;
 * - any redirect response is refused with a thrown error, so `connect()`
 *   fails at once.
 *
 * The caller's `redirect` is always replaced by "manual". `redirect: "error"`
 * is never sent: Cloudflare Workers rejects it unless the Worker enables the
 * `fetch_redirect_error` compatibility flag.
 */
export function createTrustedFetch(
  origin: string,
  options: TrustedFetchOptions = {},
) {
  const fetchHonorsManualRedirect = options.fetchHonorsManualRedirect === true;
  return async (target: string | URL | Request, init?: RequestInit) => {
    const url = new URL(
      target instanceof Request ? target.url : String(target),
    );
    if (url.origin !== origin) {
      throw new Error("MCP transport changed origin");
    }
    // Looked up per request, not bound once, so the fetch is whatever the
    // runtime has installed when the request is sent.
    return fetchWithoutRedirects(
      (input: string | URL | Request, requestInit: RequestInit) =>
        fetch(input, requestInit),
      target,
      { ...init, redirect: "manual" },
      { fetchHonorsManualRedirect },
    );
  };
}
