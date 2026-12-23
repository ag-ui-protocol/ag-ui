import Anthropic from "@anthropic-ai/sdk";
import { AGUIError, fetchWithoutRedirects } from "@ag-ui/client";

/**
 * Sends a request through `fetchWithoutRedirects`, and makes the SDK fail a
 * refused one at once.
 *
 * The SDK retries any error its fetch throws, so a refusal is handed to it as
 * a failed response instead: it throws an APIError that contains the message,
 * and `x-should-retry: false` stops it from trying again. Any other error is
 * left to the SDK.
 */
async function fetchRefusingRedirects(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  try {
    return await fetchWithoutRedirects(
      // Resolved at call time, so a replaced global fetch still applies.
      (target: string | URL | Request, requestInit: RequestInit) =>
        fetch(target, requestInit),
      input,
      init,
    );
  } catch (error) {
    if (!(error instanceof AGUIError)) throw error;
    return Response.json(
      { error: { type: "redirect_refused", message: error.message } },
      { status: 421, headers: { "x-should-retry": "false" } },
    );
  }
}

/**
 * The Anthropic client an agent uses when the caller passes none. It reads the
 * same environment as `new Anthropic()`, and follows no redirect: following
 * one would re-send the API key (fetch drops only Authorization across
 * origins) and the run input to the Location URL. `ANTHROPIC_BASE_URL` must be
 * the final URL of the API.
 */
export function createDefaultClient(): Anthropic {
  return new Anthropic({ fetch: fetchRefusingRedirects });
}
