import { HttpAgent, fetchWithoutRedirects } from "@ag-ui/client";
import type { AgentCapabilities } from "@ag-ui/core";
import { AgentCapabilitiesSchema } from "@ag-ui/core/schemas";

export class ADKAgent extends HttpAgent {
  /**
   * Builds the URL for the capabilities endpoint.
   * Override this to customize the capabilities URL construction.
   */
  protected capabilitiesUrl(): string {
    const parsed = new URL(this.url);
    parsed.pathname = parsed.pathname.replace(/\/+$/, "") + "/capabilities";
    return parsed.toString();
  }

  /**
   * Returns the fetch config for capabilities requests.
   * Override this to customize auth, headers, or credentials for capability discovery.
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
    // Through the global fetch, not `this.fetch`: a configured fetch is
    // written for the run's POST. Like run(), it follows no redirect. The
    // arrow looks `fetch` up at call time and calls it as a plain function,
    // as a browser's fetch requires.
    //
    // With fetchHonorsManualRedirect (needed on React Native, where the
    // global fetch follows redirects itself), the request goes through
    // `this.fetch` instead: the opt-in declares that fetch, not the global
    // one, does not follow redirects. Only a literal `true` opts in: the
    // public field can be set to an untyped value after construction.
    const response =
      this.fetchHonorsManualRedirect === true
        ? await fetchWithoutRedirects(
            (input: string, init: RequestInit) => this.fetch(input, init),
            url,
            init,
            { fetchHonorsManualRedirect: true },
          )
        : await fetchWithoutRedirects(
            (input: string, init: RequestInit) => fetch(input, init),
            url,
            init,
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
      throw new Error(
        `Invalid capabilities response from ${url}: ${result.error.message}`,
      );
    }
    // The server's capabilities win, but a server that leaves the type out
    // (the Python endpoint can return `{}`) is still an ADK agent. Fill in
    // only the missing type, and keep everything else the server declared.
    const capabilities = result.data;
    if (capabilities.identity?.type) return capabilities;
    return {
      ...capabilities,
      identity: { ...capabilities.identity, type: "adk" },
    };
  }
}
