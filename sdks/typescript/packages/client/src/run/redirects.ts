import { AGUIError } from "@ag-ui/core";

type FetchInput = string | URL | Request;

function isRequest(input: FetchInput): input is Request {
  return typeof Request !== "undefined" && input instanceof Request;
}

/**
 * Names the request in an error message by its origin only. The path, query,
 * fragment and userinfo can carry credentials and are left out.
 */
function originForMessage(input: FetchInput): string {
  const url = isRequest(input) ? input.url : String(input);
  const base = (globalThis as { location?: { href?: string } }).location?.href;
  try {
    const origin = new URL(url, base).origin;
    return origin === "null" ? "the request URL" : origin;
  } catch {
    return "the request URL";
  }
}

/**
 * Cancels the body of a response that will not be read, so its connection is
 * released (in Node, returned to or dropped from the pool).
 */
async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch (error) {
    // The caller throws either way; a failed cancel only means this
    // connection may not be released.
    console.warn("Failed to cancel HTTP redirect response body:", error);
  }
}

const NOT_FOLLOWED = "redirects are not followed; configure the final URL instead";

/**
 * Sends a request and follows no redirect.
 *
 * fetch is called once, with `redirect: "manual"`, so it never re-sends the
 * request (with its credentials, and for 307/308 its body) to another URL.
 * The call then fails with an AGUIError, and the response body is cancelled,
 * when the response is:
 * - any 3xx (Node and other runtimes that expose the redirect);
 * - an opaque redirect (what a browser returns for `redirect: "manual"`);
 * - a response that fetch reached by following a redirect itself
 *   (`response.redirected`), which a fetch that ignores `redirect: "manual"`
 *   returns.
 * The error names the status and the origin of the request only, never its
 * path or query.
 *
 * A caller's `redirect: "error"` (in `init`, or on a Request input) is kept:
 * fetch itself then rejects on a redirect. Any other redirect mode is
 * replaced by "manual".
 *
 * Endpoints behind a redirect (http to https, a trailing slash, a moved path)
 * must be configured with their final URL.
 */
export async function fetchWithoutRedirects<Input extends FetchInput>(
  fetchFn: (input: Input, init: RequestInit) => Promise<Response>,
  input: Input,
  init: RequestInit = {},
): Promise<Response> {
  const keepError =
    init.redirect === "error" ||
    (init.redirect === undefined && isRequest(input) && input.redirect === "error");
  const response = await fetchFn(input, { ...init, redirect: keepError ? "error" : "manual" });

  let message: string | undefined;
  if (response.type === "opaqueredirect") {
    message = `Refused a redirect from ${originForMessage(input)}: ${NOT_FOLLOWED}`;
  } else if (response.status >= 300 && response.status < 400) {
    message = `Refused a ${response.status} redirect from ${originForMessage(input)}: ${NOT_FOLLOWED}`;
  } else if (response.redirected) {
    message =
      `Refused a response from ${originForMessage(input)} that fetch reached by following a redirect ` +
      `(the fetch implementation ignored redirect: "manual"); configure the final URL instead`;
  }
  if (message === undefined) return response;

  await discardBody(response);
  throw new AGUIError(message);
}
