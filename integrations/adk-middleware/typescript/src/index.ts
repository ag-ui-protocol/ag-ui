import { HttpAgent } from "@ag-ui/client";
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
    // Enforce redirect: "error" after capabilitiesRequestInit() so a subclass
    // override supplying custom auth headers cannot re-enable redirects.
    const { headers, credentials, ...rest } = this.capabilitiesRequestInit();
    const response = await fetch(url, {
      ...rest,
      headers,
      credentials,
      redirect: "error",
    });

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
