import {
  A2A_PROTOCOL_VERSION,
  A2A_VERSION_HEADER,
  AGENT_CARD_PATH,
  type AgentCard,
} from "@a2a-js/sdk";
import {
  ClientFactory,
  ClientFactoryOptions,
  DefaultAgentCardResolver,
  JsonRpcTransportFactory,
  RestTransportFactory,
  type AgentCardResolver,
  type ClientConfig,
} from "@a2a-js/sdk/client";
import { fetchWithoutRedirects } from "@ag-ui/client";

const LEGACY_AGENT_CARD_PATH = ".well-known/agent.json";

const isV1ProtocolVersion = (version: unknown): boolean =>
  typeof version === "string" && /^1(?:\.|$)/.test(version.trim());

/**
 * Resolves an Agent Card URL against `baseUrl` without dropping the final path
 * segment when `baseUrl` has no trailing slash (e.g. `https://gw/agents/foo` +
 * `.well-known/agent-card.json` -> `https://gw/agents/foo/.well-known/agent-card.json`).
 */
export function buildAgentCardUrl(baseUrl: string, cardPath: string): URL {
  if (cardPath === "") {
    return new URL(baseUrl);
  }
  if (/^https?:\/\//i.test(cardPath)) {
    return new URL(cardPath);
  }
  const base = new URL(baseUrl);
  if (cardPath.startsWith("/")) {
    return new URL(cardPath, base);
  }
  if (!base.pathname.endsWith("/")) {
    base.pathname = `${base.pathname}/`;
  }
  base.search = "";
  base.hash = "";
  return new URL(cardPath, base);
}

/**
 * Wraps `fetchImpl` (or global `fetch`, resolved at call time) with
 * `fetchWithoutRedirects` from `@ag-ui/client` so forwarded headers and prompt
 * bodies cannot be leaked across HTTP redirects.
 */
export function createRedirectSafeFetch(
  fetchImpl?: typeof fetch,
  fetchHonorsManualRedirect?: boolean,
): typeof fetch {
  const baseFetch = (
    input: string | URL | Request,
    init: RequestInit,
  ): Promise<Response> =>
    fetchImpl ? fetchImpl(input, init) : fetch(input, init);
  const options =
    fetchHonorsManualRedirect === true
      ? { fetchHonorsManualRedirect: true }
      : undefined;
  return (input, init) =>
    fetchWithoutRedirects(baseFetch, input, init, options);
}

export interface CreateA2AClientFactoryOptions {
  /**
   * Enable A2A v0.3 protocol compatibility (Agent Card normalization, legacy
   * JSON-RPC / REST transports, and `/.well-known/agent.json` 404 fallback).
   * Defaults to `true` so v1.0 and v0.3 peers both work during migration.
   */
  legacyCompat?: boolean;
  /** Optional custom Agent Card path (e.g. `".well-known/agent-card.json"`). */
  cardPath?: string;
  /** Optional custom `fetch` implementation used for card discovery and requests. */
  fetchImpl?: typeof fetch;
  /**
   * Opt in on React Native / `whatwg-fetch` runtimes once a `fetchImpl` that
   * honors `redirect: "manual"` has been supplied.
   */
  fetchHonorsManualRedirect?: boolean;
  /** Optional `ClientConfig` passed to `ClientFactoryOptions`. */
  clientConfig?: ClientConfig;
  /** Optional preferred transports order overriding Agent Card preferences. */
  preferredTransports?: ClientFactoryOptions["preferredTransports"];
}

/**
 * Wraps `DefaultAgentCardResolver` to:
 * 1. Preserve subpath segments on `baseUrl` values without trailing slashes.
 * 2. Fall back from `.well-known/agent-card.json` (HTTP 404) to
 *    `.well-known/agent.json` when `legacyCompat` is enabled and no explicit
 *    card path was supplied.
 * 3. Filter out non-v1.x interfaces when `legacyCompat` is `false` so strict
 *    v1.0 clients never send v1.0 payloads to a v0.3 interface URL.
 * 4. Guard against double-normalizing an already-normalized card (which would
 *    otherwise strip protobuf `securitySchemes`).
 */
class LegacyFallbackAgentCardResolver implements AgentCardResolver {
  private readonly inner: DefaultAgentCardResolver;
  private readonly legacyCompat: boolean;
  private readonly configuredPath?: string;
  private readonly allowLegacyPathFallback: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly normalizedCards = new WeakSet<object>();

  constructor(options: {
    legacyCompat: boolean;
    cardPath?: string;
    fetchImpl: typeof fetch;
  }) {
    this.inner = new DefaultAgentCardResolver({
      ...(options.cardPath !== undefined ? { path: options.cardPath } : {}),
      fetchImpl: options.fetchImpl,
      ...(options.legacyCompat ? { legacyCompat: { enabled: true } } : {}),
    });
    this.legacyCompat = options.legacyCompat;
    this.configuredPath = options.cardPath;
    this.allowLegacyPathFallback =
      options.legacyCompat && options.cardPath === undefined;
    this.fetchImpl = options.fetchImpl;
  }

  private enforceStrictInterfaces(card: AgentCard): AgentCard {
    if (this.legacyCompat) {
      return card;
    }
    const supportedInterfaces = Array.isArray(card.supportedInterfaces)
      ? card.supportedInterfaces.filter((iface) =>
          isV1ProtocolVersion(iface?.protocolVersion),
        )
      : [];
    return {
      ...card,
      supportedInterfaces,
    };
  }

  async resolve(baseUrl: string, path?: string): Promise<AgentCard> {
    const requestedPath = path ?? this.configuredPath ?? AGENT_CARD_PATH;
    const primaryUrl = buildAgentCardUrl(baseUrl, requestedPath);
    const headers = { [A2A_VERSION_HEADER]: A2A_PROTOCOL_VERSION };

    let response = await this.fetchImpl(primaryUrl, { headers });
    let finalUrl = primaryUrl;

    if (
      response.status === 404 &&
      this.allowLegacyPathFallback &&
      path === undefined
    ) {
      await response.body?.cancel().catch(() => {});
      finalUrl = buildAgentCardUrl(baseUrl, LEGACY_AGENT_CARD_PATH);
      response = await this.fetchImpl(finalUrl, { headers });
    }

    if (!response.ok) {
      throw new Error(
        `Failed to fetch Agent Card from ${finalUrl}: ${response.status}`,
      );
    }

    const rawCard = await response.json();
    return this.normalizeAgentCard(rawCard);
  }

  normalizeAgentCard(card: unknown): AgentCard {
    if (card && typeof card === "object" && this.normalizedCards.has(card)) {
      return card as AgentCard;
    }
    const normalized = this.enforceStrictInterfaces(
      this.inner.normalizeAgentCard(card),
    );
    if (normalized && typeof normalized === "object") {
      this.normalizedCards.add(normalized);
    }
    return normalized;
  }
}

/**
 * Creates a `ClientFactory` configured for A2A v1.0 with optional v0.3
 * compatibility (enabled by default) over JSON-RPC and HTTP+JSON/REST,
 * using redirect-safe fetch by default.
 */
export function createA2AClientFactory(
  options: CreateA2AClientFactoryOptions = {},
): ClientFactory {
  const legacyCompat = options.legacyCompat ?? true;
  const compatOption = legacyCompat ? { enabled: true } : undefined;
  const safeFetch = createRedirectSafeFetch(
    options.fetchImpl,
    options.fetchHonorsManualRedirect,
  );

  return new ClientFactory(
    ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
      cardResolver: new LegacyFallbackAgentCardResolver({
        legacyCompat,
        cardPath: options.cardPath,
        fetchImpl: safeFetch,
      }),
      transports: [
        new JsonRpcTransportFactory({
          fetchImpl: safeFetch,
          ...(compatOption ? { legacyCompat: compatOption } : {}),
        }),
        new RestTransportFactory({
          fetchImpl: safeFetch,
          ...(compatOption ? { legacyCompat: compatOption } : {}),
        }),
      ],
      ...(options.clientConfig !== undefined
        ? { clientConfig: options.clientConfig }
        : {}),
      ...(options.preferredTransports !== undefined
        ? { preferredTransports: options.preferredTransports }
        : {}),
    }),
  );
}
