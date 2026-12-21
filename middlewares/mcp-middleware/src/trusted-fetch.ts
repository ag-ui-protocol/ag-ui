/**
 * The fetch an MCP transport sends every request through: bound to one
 * origin, and following no redirect, so the configured headers and the
 * request body never leave that origin.
 *
 * A request to any other origin is rejected before it is sent. Every request
 * is sent with `redirect: "manual"`, which also overrides the `"follow"` the
 * SSE transport's event source asks for, and any redirect response is refused
 * with a thrown error (so `connect()` fails at once). `redirect: "error"` is
 * never sent: Cloudflare Workers rejects it unless the Worker enables the
 * `fetch_redirect_error` compatibility flag.
 *
 * The redirect checks mirror `fetchWithoutRedirects` in `@ag-ui/client`
 * (`sdks/typescript/packages/client/src/run/redirects.ts`), with the same
 * error wording. It is not imported: this package's `@ag-ui/client` peer range
 * includes published clients that do not export it. The one difference is
 * that a caller's `redirect: "error"` is replaced by "manual" too.
 */
export function createTrustedFetch(origin: string) {
  return async (target: string | URL | Request, init?: RequestInit) => {
    const url = new URL(
      target instanceof Request ? target.url : String(target),
    );
    if (url.origin !== origin) {
      throw new Error("MCP transport changed origin");
    }
    const response = await fetch(target, { ...init, redirect: "manual" });

    let message: string | undefined;
    if (response.type === "opaqueredirect") {
      message = `Refused a redirect from ${url.origin}: ${NOT_FOLLOWED}`;
    } else if (response.status >= 300 && response.status < 400) {
      message = `Refused a ${response.status} redirect from ${url.origin}: ${NOT_FOLLOWED}`;
    } else if (followedRedirect(url, response)) {
      message =
        `Refused a response from ${url.origin} that fetch reached by following a redirect ` +
        `(the fetch implementation ignored redirect: "manual"); configure the final URL instead`;
    }
    if (message === undefined) return response;

    discardBody(response);
    throw new Error(message);
  };
}

const NOT_FOLLOWED =
  "redirects are not followed; configure the final URL instead";

/** `url` without the fragment, which fetch does not send. */
function withoutFragment(url: string) {
  return url.split("#", 1)[0];
}

/**
 * Whether fetch reached the response by following a redirect itself. A
 * standard fetch says so in `response.redirected`. A fetch that leaves it
 * unset still reports the final URL in `response.url`, so any URL other than
 * the request's means a redirect was followed.
 */
function followedRedirect(requestUrl: URL, response: Response) {
  // Checked at runtime: such a fetch leaves `redirected` undefined whatever
  // the Response type says.
  if (typeof response.redirected === "boolean") return response.redirected;
  if (!response.url) return false;
  return withoutFragment(response.url) !== withoutFragment(requestUrl.href);
}

function warnCancelFailed(error: unknown) {
  // The caller throws either way; a failed cancel only means this
  // connection may not be released.
  console.warn("Failed to cancel HTTP redirect response body:", error);
}

/**
 * Starts cancelling the body of a response that will not be read, so its
 * connection is released. The cancel is not awaited: a body tee'd by the
 * fetch may settle its cancel only once the other copy is cancelled too.
 */
function discardBody(response: Response) {
  try {
    void response.body?.cancel().catch(warnCancelFailed);
  } catch (error) {
    // A body that is not a web stream (node-fetch's, say) has no cancel().
    warnCancelFailed(error);
  }
}
