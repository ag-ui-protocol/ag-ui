import { AGUIError } from "@ag-ui/core";

type FetchInput = string | URL | Request;

function isRequest(input: FetchInput): input is Request {
  return typeof Request !== "undefined" && input instanceof Request;
}

function requestUrl(input: FetchInput) {
  return isRequest(input) ? input.url : String(input);
}

/** What fetch resolves a relative URL against: the page's URL in a browser. */
function baseUrl() {
  return (globalThis as { location?: { href?: string } }).location?.href;
}

/**
 * Names the request in an error message by its origin only. The path, query,
 * fragment and userinfo can carry credentials and are left out.
 */
function originForMessage(input: FetchInput): string {
  try {
    const origin = new URL(requestUrl(input), baseUrl()).origin;
    return origin === "null" ? "the request URL" : origin;
  } catch {
    return "the request URL";
  }
}

/**
 * `url` resolved as fetch resolves it, without the fragment (which fetch does
 * not send, and `response.url` leaves out). A URL that does not parse is
 * compared as written.
 */
function comparableUrl(url: string) {
  const withoutFragment = url.split("#", 1)[0];
  try {
    return new URL(withoutFragment, baseUrl()).href;
  } catch {
    return withoutFragment;
  }
}

/**
 * Whether fetch reached the response by following a redirect itself. A
 * standard fetch says so in `response.redirected`. A fetch that leaves it
 * unset (whatwg-fetch over XMLHttpRequest, which React Native uses) still
 * reports the final URL in `response.url`, so any URL other than the
 * request's means a redirect was followed.
 */
function followedRedirect(input: FetchInput, response: Response) {
  // Checked at runtime: such a fetch leaves `redirected` undefined whatever
  // the Response type says.
  if (typeof response.redirected === "boolean") return response.redirected;
  if (!response.url) return false;
  return comparableUrl(response.url) !== comparableUrl(requestUrl(input));
}

function warnCancelFailed(error: unknown) {
  // The caller throws either way; a failed cancel only means this
  // connection may not be released.
  console.warn("Failed to cancel HTTP redirect response body:", error);
}

/**
 * Starts cancelling the body of a response that will not be read, so its
 * connection is released (in Node, returned to or dropped from the pool).
 *
 * The cancel is not awaited. When the configured fetch tee'd the body
 * (`response.clone()`) and never reads its copy, the cancel settles only once
 * that copy is cancelled too, which may be never.
 */
function discardBody(response: Response) {
  try {
    void response.body?.cancel().catch(warnCancelFailed);
  } catch (error) {
    // A body that is not a web stream (node-fetch's, say) has no cancel().
    warnCancelFailed(error);
  }
}

const NOT_FOLLOWED = "redirects are not followed; configure the final URL instead";

/**
 * Sends a request and follows no redirect.
 *
 * fetch is called once, with `redirect: "manual"`, so it never re-sends the
 * request (with its credentials, and for 307/308 its body) to another URL.
 * The call then fails with an AGUIError, and cancelling the response body is
 * started (not awaited), when the response is:
 * - any 3xx (Node and other runtimes that expose the redirect);
 * - an opaque redirect (what a browser returns for `redirect: "manual"`);
 * - a response that fetch reached by following a redirect itself, which a
 *   fetch that ignores `redirect: "manual"` returns. It is recognized by
 *   `response.redirected`, or, where fetch leaves `redirected` unset
 *   (whatwg-fetch over XMLHttpRequest, as in React Native), by a
 *   `response.url` other than the request URL (compared without the
 *   fragment). The request was re-sent by then; refusing the response keeps
 *   the caller from using it.
 * The error names the status and the origin of the request only, never its
 * path or query.
 *
 * A fetch wrapper that rebuilds the response with `new Response(...)` cannot
 * be checked this way: the rebuilt response has `redirected: false` and an
 * empty `url`, so a redirect the wrapped fetch followed goes unnoticed. Such a
 * wrapper must not follow redirects itself.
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
  } else if (followedRedirect(input, response)) {
    message =
      `Refused a response from ${originForMessage(input)} that fetch reached by following a redirect ` +
      `(the fetch implementation ignored redirect: "manual"); configure the final URL instead`;
  }
  if (message === undefined) return response;

  discardBody(response);
  throw new AGUIError(message);
}
