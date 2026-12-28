import { HttpAgent, fetchWithoutRedirects } from "@ag-ui/client";
import type { AgentCapabilities } from "@ag-ui/core";
import { AgentCapabilitiesSchema } from "@ag-ui/core/schemas";

/**
 * Thin client for an Antigravity-backed AG-UI endpoint.
 *
 * The Python side owns the whole translation, so this is an `HttpAgent` plus
 * capability discovery against `<url>/capabilities`.
 */
export class AntigravityAgent extends HttpAgent {
  /**
   * Builds the URL for the capabilities endpoint.
   * Override this to customize the capabilities URL construction.
   *
   * `this.url` may be relative (a common browser setup — `run()` lets fetch
   * resolve it against the page origin), so resolve against `location` when
   * there is one rather than letting `new URL` throw a bare `TypeError`.
   */
  protected capabilitiesUrl(): string {
    const base =
      typeof globalThis !== "undefined"
        ? (globalThis as { location?: { href?: string } }).location?.href
        : undefined;
    let parsed: URL;
    try {
      parsed = new URL(this.url, base);
    } catch {
      throw new Error(
        `Cannot derive a capabilities URL from ${JSON.stringify(this.url)}: it is not ` +
          `absolute and there is no document origin to resolve it against.`,
      );
    }
    parsed.pathname = parsed.pathname.replace(/\/+$/, "") + "/capabilities";
    return parsed.toString();
  }

  /**
   * Returns the fetch config for capabilities requests.
   * Override this to customize auth, headers, or credentials.
   */
  protected capabilitiesRequestInit(): RequestInit {
    return {
      method: "GET",
      headers: {
        ...this.headers,
        Accept: "application/json",
      },
      // Refuse redirects so auth headers from this.headers are never forwarded
      // to a server-chosen redirect target.
      redirect: "error",
    };
  }

  async getCapabilities(): Promise<AgentCapabilities> {
    const url = this.capabilitiesUrl();
    // `headers` and `credentials` are read by name, so an override that returns
    // an object with inherited getters keeps them. "manual" is set last, so an
    // override cannot re-enable redirects, and "error", which Cloudflare Workers
    // rejects by default, is never sent: fetchWithoutRedirects refuses the 3xx.
    const { headers, credentials, ...rest } = this.capabilitiesRequestInit();
    const init: RequestInit = { ...rest, headers, credentials, redirect: "manual" };
    // Through `this.fetch` — not the global — so an injected fetch (auth,
    // proxy, retry, a Node polyfill) applies to capability discovery as well as
    // to run(). Like run(), it follows no redirect, and it takes run()'s
    // fetchHonorsManualRedirect opt-in (needed on React Native).
    const response = await fetchWithoutRedirects(
      (input: string, init: RequestInit) => this.fetch(input, init),
      url,
      init,
      { fetchHonorsManualRedirect: this.fetchHonorsManualRedirect },
    );

    if (!response.ok) {
      let body: string;
      try {
        body = await response.text();
      } catch {
        body = response.statusText || "(unable to read response body)";
      }
      throw new Error(`Failed to fetch capabilities from ${url}: HTTP ${response.status}: ${body}`);
    }

    let data: unknown;
    try {
      data = await response.json();
    } catch (e) {
      throw new Error(
        `Failed to parse capabilities response from ${url}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }

    const result = AgentCapabilitiesSchema.safeParse(data);
    if (!result.success) {
      throw new Error(`Invalid capabilities response from ${url}: ${result.error.message}`);
    }
    return result.data;
  }
}
