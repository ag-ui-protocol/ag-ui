import type { AgentCard } from "@a2a-js/sdk";
import {
  ClientFactory,
  ClientFactoryOptions,
  DefaultAgentCardResolver,
  JsonRpcTransportFactory,
  RestTransportFactory,
  type AgentCardResolver,
  type ClientConfig,
} from "@a2a-js/sdk/client";

const LEGACY_AGENT_CARD_PATH = ".well-known/agent.json";

const isV1ProtocolVersion = (version: unknown): boolean =>
  typeof version === "string" && /^1(?:\.|$)/.test(version.trim());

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
  /** Optional `ClientConfig` passed to `ClientFactoryOptions`. */
  clientConfig?: ClientConfig;
  /** Optional preferred transports order overriding Agent Card preferences. */
  preferredTransports?: ClientFactoryOptions["preferredTransports"];
}

/**
 * Wraps `DefaultAgentCardResolver` to:
 * 1. Fall back from `/.well-known/agent-card.json` (404) to `/.well-known/agent.json`
 *    when `legacyCompat` is enabled and no explicit card path was supplied.
 * 2. Filter out non-v1.x interfaces when `legacyCompat` is `false` so strict v1.0
 *    clients never send v1.0 payloads to a v0.3 interface URL.
 */
class LegacyFallbackAgentCardResolver implements AgentCardResolver {
  private readonly inner: DefaultAgentCardResolver;
  private readonly legacyCompat: boolean;
  private readonly allowLegacyPathFallback: boolean;

  constructor(options: {
    legacyCompat: boolean;
    cardPath?: string;
    fetchImpl?: typeof fetch;
  }) {
    this.inner = new DefaultAgentCardResolver({
      ...(options.cardPath !== undefined ? { path: options.cardPath } : {}),
      ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.legacyCompat ? { legacyCompat: { enabled: true } } : {}),
    });
    this.legacyCompat = options.legacyCompat;
    this.allowLegacyPathFallback =
      options.legacyCompat && options.cardPath === undefined;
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
    try {
      const card = await this.inner.resolve(baseUrl, path);
      return this.enforceStrictInterfaces(card);
    } catch (error) {
      const isNotFound =
        error instanceof Error && /:\s*404\b/.test(error.message);
      if (this.allowLegacyPathFallback && path === undefined && isNotFound) {
        const card = await this.inner.resolve(baseUrl, LEGACY_AGENT_CARD_PATH);
        return this.enforceStrictInterfaces(card);
      }
      throw error;
    }
  }

  normalizeAgentCard(card: unknown): AgentCard {
    return this.enforceStrictInterfaces(this.inner.normalizeAgentCard(card));
  }
}

/**
 * Creates a `ClientFactory` configured for A2A v1.0 with optional v0.3
 * compatibility (enabled by default) over JSON-RPC and HTTP+JSON/REST.
 */
export function createA2AClientFactory(
  options: CreateA2AClientFactoryOptions = {},
): ClientFactory {
  const legacyCompat = options.legacyCompat ?? true;
  const compatOption = legacyCompat ? { enabled: true } : undefined;

  return new ClientFactory(
    ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
      cardResolver: new LegacyFallbackAgentCardResolver({
        legacyCompat,
        cardPath: options.cardPath,
        fetchImpl: options.fetchImpl,
      }),
      transports: [
        new JsonRpcTransportFactory({
          ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
          ...(compatOption ? { legacyCompat: compatOption } : {}),
        }),
        new RestTransportFactory({
          ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
          ...(compatOption ? { legacyCompat: compatOption } : {}),
        }),
      ],
      ...(options.clientConfig !== undefined ? { clientConfig: options.clientConfig } : {}),
      ...(options.preferredTransports !== undefined
        ? { preferredTransports: options.preferredTransports }
        : {}),
    }),
  );
}
