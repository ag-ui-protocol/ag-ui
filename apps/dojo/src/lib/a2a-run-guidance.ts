import { timingSafeEqual } from "node:crypto";
import { A2AMiddlewareAgent, type A2AAgentConfig } from "@ag-ui/a2a-middleware";
import {
  EventType,
  type AbstractAgent,
  type AgentCapabilities,
  type HttpAgent,
  type RunAgentInput,
  type RunStartedEvent,
} from "@ag-ui/client";
import { map } from "rxjs";

const authorityHeader = "x-a2a-guidance-authority";
const guidanceCapability = "openbot.runGuidance";

function withoutRunGuidance(input: RunAgentInput): RunAgentInput {
  const inputContext = input.context ?? [];
  const context = inputContext.filter(
    ({ description }) =>
      description !== "OpenBot standing role" &&
      description !== "OpenBot granted tools guidance",
  );
  const messages = input.messages.filter(
    ({ role, id }) =>
      role !== "system" ||
      (!id.startsWith("standing-role:") && !id.startsWith("granted-tools:")),
  );
  return context.length === inputContext.length &&
    messages.length === input.messages.length
    ? input
    : { ...input, context, messages };
}

function matchesBearer(authorization: string | null, token: string): boolean {
  const credential = /^Bearer +([^,\s]+)$/i.exec(authorization ?? "")?.[1];
  if (!credential) return false;
  const offered = Buffer.from(credential);
  const expected = Buffer.from(token);
  return (
    offered.length === expected.length && timingSafeEqual(offered, expected)
  );
}

type GuidanceSettings = {
  token?: string;
  orchestratorToken?: string;
  trustedIngress?: boolean;
};

export class A2ADojoAgent extends A2AMiddlewareAgent {
  declare orchestrationAgent: HttpAgent;
  private hasGuidanceRelay = false;

  constructor(config: A2AAgentConfig & { orchestrationAgent: HttpAgent }) {
    super(config);
  }

  override clone(): this {
    const agent = super.clone() as this;
    agent.hasGuidanceRelay = this.hasGuidanceRelay;
    return agent;
  }

  override run(input: RunAgentInput) {
    const replayInput = withoutRunGuidance(input);
    return super.run(input).pipe(
      map((event) => {
        if (event.type !== EventType.RUN_STARTED) return event;
        const started = event as RunStartedEvent;
        // The runtime fills a missing input from the request before recording it.
        // Supply a safe snapshot while leaving the orchestrator's input intact.
        const safeInput = started.input
          ? withoutRunGuidance(started.input)
          : replayInput;
        return safeInput === input ? event : { ...started, input: safeInput };
      }),
    );
  }

  forRequest(request: Request, settings: GuidanceSettings): A2ADojoAgent {
    const agent = this.clone();
    const headers = new Headers(agent.orchestrationAgent.headers);
    headers.delete(authorityHeader);
    const { token, orchestratorToken, trustedIngress } = settings;
    if (token && token === orchestratorToken) {
      throw new Error(
        "The A2A caller and orchestrator credentials must be distinct",
      );
    }
    if (orchestratorToken) {
      headers.set("authorization", `Bearer ${orchestratorToken}`);
      if (
        token
          ? matchesBearer(request.headers.get("authorization"), token)
          : trustedIngress
      ) {
        headers.set(authorityHeader, "trusted");
      }
    }
    agent.orchestrationAgent.headers = Object.fromEntries(headers);
    agent.hasGuidanceRelay = Boolean(orchestratorToken);
    return agent;
  }

  override async getCapabilities(): Promise<AgentCapabilities> {
    if (!this.hasGuidanceRelay) return {};
    const { headers, url, fetch } = this.orchestrationAgent;
    const capabilityUrl = new URL(url);
    capabilityUrl.pathname = capabilityUrl.pathname.replace(
      /\/?$/,
      "/capabilities",
    );
    capabilityUrl.search = "";
    const response = await fetch(capabilityUrl.toString(), {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) return {};
    const capabilities = (await response.json()) as AgentCapabilities | null;
    const guidance = capabilities?.custom?.[guidanceCapability];
    if (
      !guidance ||
      typeof guidance !== "object" ||
      !("version" in guidance) ||
      guidance.version !== 1
    ) {
      return {};
    }
    return { custom: { [guidanceCapability]: { version: 1 } } };
  }
}

export function a2aAgentsForRequest(
  agents: Record<string, AbstractAgent>,
  request: Request,
) {
  const settings = {
    token: process.env.A2A_MIDDLEWARE_GUIDANCE_TOKEN?.trim(),
    orchestratorToken:
      process.env.A2A_MIDDLEWARE_ORCHESTRATOR_GUIDANCE_TOKEN?.trim(),
    trustedIngress:
      process.env.A2A_MIDDLEWARE_GUIDANCE_TRUSTED_INGRESS === "true",
  };
  return Object.fromEntries(
    Object.entries(agents).map(([id, agent]) => [
      id,
      agent instanceof A2ADojoAgent
        ? agent.forRequest(request, settings)
        : agent,
    ]),
  );
}
