import {
  ApiError,
  bearerToken,
  createOmnaraClient,
  openAgentEventStream,
  sdk,
  type Actor,
  type Agent,
  type AgentConfig,
  type AgentEvent,
  type AgentEventStreamFrame,
  type AgentInput,
  type AgentInteraction,
  type CreateAgentInputContentBlock,
  type ExternalActorParams,
  type InteractionAnswer,
  type SubmitToolResultContentBlock,
  type ToolCall,
} from "@omnara/sdk";
// AGUIError comes from @ag-ui/client, the module that throws it, not from
// @ag-ui/core: when core resolves as a separate copy, the class in the client's
// copy is a different class, and `instanceof` would miss the refusal.
import { AGUIError, fetchWithoutRedirects } from "@ag-ui/client";

export type {
  Actor,
  Agent,
  AgentEvent,
  AgentEventStreamFrame,
  AgentInteraction,
  CreateAgentInputContentBlock,
  ExternalActorParams,
  InteractionAnswer,
  SubmitToolResultContentBlock,
  ToolCall,
};

/**
 * The Omnara calls the adapter makes. A narrow seam over `@omnara/sdk` so the
 * run logic can be tested against a fake.
 */
export interface OmnaraApi {
  createConfig(
    source: string,
    format: "yaml" | "json",
  ): Promise<{ id: string }>;
  getConfig(configId: string): Promise<AgentConfig>;
  getProfile(
    idOrName: string,
  ): Promise<{ id: string; current_config_id: string }>;
  /** `created` is false when the idempotency key replayed an existing agent. */
  launch(
    body: { config: string; profile?: string; name: string },
    idempotencyKey: string,
  ): Promise<{ agent: Agent; created: boolean }>;
  getAgent(agentId: string): Promise<Agent>;
  /** All of the agent's unarchived subagents. */
  listChildren(agentId: string): Promise<Agent[]>;
  setConfig(
    agentId: string,
    source: string,
    format: "yaml" | "json",
    expectedCurrentConfigId: string,
  ): Promise<void>;
  /** The whole log, oldest first. */
  listEvents(agentId: string): Promise<AgentEvent[]>;
  /** Whether the log has events after `sequence`. */
  hasEventsAfter(agentId: string, sequence: number): Promise<boolean>;
  /** All inputs stored but not yet started (queued messages, undelivered subagent reports). */
  listBacklog(
    agentId: string,
  ): Promise<Array<{ id: string; input_idempotency_key?: string }>>;
  /** Cancel an input still in the backlog (a 409 once it has started). */
  cancelQueuedInput(agentId: string, inputId: string): Promise<void>;
  postInput(
    agentId: string,
    body: {
      content_blocks: CreateAgentInputContentBlock[];
      actor?: ExternalActorParams;
    },
    idempotencyKey: string,
  ): Promise<void>;
  stream(
    agentId: string,
    afterSequence: number,
    signal: AbortSignal,
    onConnected: () => void,
  ): AsyncIterable<AgentEventStreamFrame>;
  /** Ready custom calls on the agent and its subagents. */
  readyCustomCalls(agentId: string): Promise<ToolCall[]>;
  /** Open interactions on the agent and its subagents. */
  openInteractions(agentId: string): Promise<AgentInteraction[]>;
  submitResult(
    agentId: string,
    toolCallId: string,
    outcome: "succeeded" | "failed",
    content: SubmitToolResultContentBlock[],
  ): Promise<void>;
  resolveInteraction(
    agentId: string,
    interactionId: string,
    answers: InteractionAnswer[],
    actor?: ExternalActorParams,
  ): Promise<void>;
  cancel(agentId: string, actor?: ExternalActorParams): Promise<void>;
  getActor(actorId: string): Promise<Actor>;
}

/** HTTP status of an Omnara API failure, if it was one. */
export function statusOf(error: unknown): number | undefined {
  if (error instanceof ApiError) return error.status;
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : undefined;
}

/** Omnara's error code (e.g. `state_transition_conflict`), if it was an API failure. */
export function codeOf(error: unknown): string | undefined {
  if (error instanceof ApiError) return error.code;
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

const CALL_TIMEOUT_MS = 30_000;
const PAGE_LIMIT = 100;

/**
 * Sends an Omnara request without following redirects: a 3xx fails the call
 * with an AGUIError instead of re-sending the request and its credentials to
 * another URL. Resolved at call time, so a replaced global fetch still applies.
 * `fetchHonorsManualRedirect` is the caller's opt-in (see
 * `OmnaraAgentConfig.fetchHonorsManualRedirect`).
 */
function sendWithoutRedirects(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  fetchHonorsManualRedirect: boolean,
): Promise<Response> {
  return fetchWithoutRedirects(
    (i: RequestInfo | URL, n: RequestInit) => fetch(i, n),
    input,
    init,
    { fetchHonorsManualRedirect },
  );
}

export function createOmnaraApi(options: {
  apiKey: string;
  orgId: string;
  projectId: string;
  baseUrl?: string;
  /** See `OmnaraAgentConfig.fetchHonorsManualRedirect`. */
  fetchHonorsManualRedirect?: boolean;
}): OmnaraApi {
  const auth = bearerToken(options.apiKey);
  const fetchHonorsManualRedirect = options.fetchHonorsManualRedirect ?? false;
  // Every call is bounded. The event stream, which is meant to stay open, uses
  // its own client (see `stream`).
  const client = createOmnaraClient({
    baseUrl: options.baseUrl,
    auth,
    fetch: (input, init) => {
      const timeout = AbortSignal.timeout(CALL_TIMEOUT_MS);
      const signal = init?.signal
        ? AbortSignal.any([init.signal, timeout])
        : timeout;
      return sendWithoutRedirects(
        input,
        { ...init, signal },
        fetchHonorsManualRedirect,
      );
    },
  });
  const project = { orgID: options.orgId, projectID: options.projectId };
  const agent = (agentID: string) => ({ ...project, agentID });

  return {
    async createConfig(source, format) {
      const { data } = await sdk.createAgentConfig({
        client,
        path: project,
        body: { source, source_format: format },
      });
      return { id: data.id };
    },
    async getConfig(configId) {
      const { data } = await sdk.getAgentConfig({
        client,
        path: { ...project, agentConfigID: configId },
      });
      return data;
    },
    async getProfile(idOrName) {
      if (idOrName.startsWith("aprf_")) {
        const { data } = await sdk.getAgentProfile({
          client,
          path: { ...project, agentProfileID: idOrName },
        });
        return data;
      }
      // The filter is a case-insensitive glob, but names are unique only as
      // written: escape the wildcards and pick the exact name.
      const { data } = await sdk.listAgentProfiles({
        client,
        path: project,
        query: { name: idOrName.replace(/[\\*?]/g, "\\$&"), limit: PAGE_LIMIT },
      });
      const found = data.data.find((p) => p.name === idOrName);
      if (!found) throw new Error(`Omnara profile "${idOrName}" not found`);
      return found;
    },
    async launch(body, idempotencyKey) {
      const { data, response } = await sdk.createAgent({
        client,
        path: project,
        body,
        headers: { "Idempotency-Key": idempotencyKey },
      });
      return { agent: data.agent, created: response.status === 201 };
    },
    async getAgent(agentId) {
      const { data } = await sdk.getAgent({ client, path: agent(agentId) });
      return data.agent;
    },
    async listChildren(agentId) {
      const children: Agent[] = [];
      let cursor: string | undefined;
      for (;;) {
        const { data } = await sdk.listAgents({
          client,
          path: project,
          query: { parent_agent_id: agentId, limit: PAGE_LIMIT, cursor },
        });
        children.push(...data.data);
        if (!data.next_cursor || data.data.length === 0) return children;
        cursor = data.next_cursor;
      }
    },
    async setConfig(agentId, source, format, expectedCurrentConfigId) {
      await sdk.updateAgentConfig({
        client,
        path: agent(agentId),
        body: {
          source,
          source_format: format,
          expected_current_config_id: expectedCurrentConfigId,
        },
      });
    },
    async listEvents(agentId) {
      const events: AgentEvent[] = [];
      let after = 0;
      for (;;) {
        const { data } = await sdk.listEvents({
          client,
          path: agent(agentId),
          query: { after_sequence: after, limit: PAGE_LIMIT },
        });
        events.push(...data.data);
        if (!data.has_more || data.data.length === 0) return events;
        after = data.next_after_sequence;
      }
    },
    async hasEventsAfter(agentId, sequence) {
      const { data } = await sdk.listEvents({
        client,
        path: agent(agentId),
        query: { after_sequence: sequence, limit: 1 },
      });
      return data.data.length > 0;
    },
    async listBacklog(agentId) {
      const inputs: AgentInput[] = [];
      let cursor: string | undefined;
      for (;;) {
        const { data } = await sdk.listQueuedBacklogInputs({
          client,
          path: agent(agentId),
          query: { limit: PAGE_LIMIT, cursor },
        });
        inputs.push(...data.data);
        if (!data.next_cursor || data.data.length === 0) return inputs;
        cursor = data.next_cursor;
      }
    },
    async cancelQueuedInput(agentId, inputId) {
      await sdk.cancelQueuedBacklogInput({
        client,
        path: { ...agent(agentId), inputID: inputId },
      });
    },
    async postInput(agentId, body, idempotencyKey) {
      await sdk.createAgentInput({
        client,
        path: agent(agentId),
        body: { ...body, delivery_mode: "queued" },
        headers: { "Idempotency-Key": idempotencyKey },
      });
    },
    stream(agentId, afterSequence, signal, onConnected) {
      // The SDK reconnects after any failed request, a refused redirect
      // included. A redirect is final, so it stops the stream instead, and the
      // stream then fails with it.
      const refusal = new AbortController();
      let refused: AGUIError | undefined;
      const streamClient = createOmnaraClient({
        baseUrl: options.baseUrl,
        auth,
        fetch: async (input, init) => {
          try {
            return await sendWithoutRedirects(
              input,
              init,
              fetchHonorsManualRedirect,
            );
          } catch (error) {
            // Only the redirect refusal is an AGUIError here; a network
            // failure is left to the SDK's reconnect.
            if (error instanceof AGUIError) {
              refused = error;
              refusal.abort(error);
            }
            throw error;
          }
        },
      });
      const frames = openAgentEventStream({
        client: streamClient,
        path: agent(agentId),
        query: { after_sequence: afterSequence, stream_deltas: true },
        signal: AbortSignal.any([signal, refusal.signal]),
        onConnectionStateChange: (state) => {
          if (state.state === "connected") onConnected();
        },
      });
      return (async function* () {
        yield* frames;
        if (refused) throw refused;
      })();
    },
    async readyCustomCalls(agentId) {
      const { data } = await sdk.listToolCalls({
        client,
        path: agent(agentId),
        query: {
          state: "ready",
          type: "custom",
          include_subagents: true,
          limit: PAGE_LIMIT,
        },
      });
      return data.data;
    },
    async openInteractions(agentId) {
      const { data } = await sdk.listAgentInteractions({
        client,
        path: agent(agentId),
        query: { state: "open", include_subagents: true, limit: PAGE_LIMIT },
      });
      return data.data;
    },
    async submitResult(agentId, toolCallId, outcome, content) {
      await sdk.submitToolCallResult({
        client,
        path: { ...agent(agentId), toolCallID: toolCallId },
        body: { outcome, content_blocks: content },
      });
    },
    async resolveInteraction(agentId, interactionId, answers, actor) {
      await sdk.resolveAgentInteraction({
        client,
        path: { ...agent(agentId), interactionID: interactionId },
        body: { answers, actor },
      });
    },
    async cancel(agentId, actor) {
      await sdk.cancelAgent({ client, path: agent(agentId), body: { actor } });
    },
    async getActor(actorId) {
      const { data } = await sdk.getActor({
        client,
        path: { ...project, actorID: actorId },
      });
      return data;
    },
  };
}
