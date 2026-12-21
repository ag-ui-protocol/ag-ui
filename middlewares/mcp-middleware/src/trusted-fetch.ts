/**
 * The fetch an MCP transport sends every request through: bound to one
 * origin, and following no redirect, so the configured headers and the
 * request body never leave that origin.
 *
 * A request to any other origin is rejected before it is sent. Every request
 * is sent with `redirect: "error"`, which also overrides the `"follow"` the
 * SSE transport's event source asks for: fetch then rejects on a redirect
 * instead of re-sending the request to the Location URL.
 */
export function createTrustedFetch(origin: string) {
  return async (target: string | URL | Request, init?: RequestInit) => {
    const url = new URL(
      target instanceof Request ? target.url : String(target),
    );
    if (url.origin !== origin) {
      throw new Error("MCP transport changed origin");
    }
    return fetch(target, { ...init, redirect: "error" });
  };
}
