import {
  CopilotRuntime,
  InMemoryAgentRunner,
  createCopilotEndpoint,
  createCopilotEndpointSingleRoute,
} from "@copilotkit/runtime/v2";
import { handle } from "hono/vercel";
import type { NextRequest } from "next/server";
import type { AbstractAgent } from "@ag-ui/client";

import {
  agentsIntegrations,
  ADK_A2UI_INJECT_AGENTS,
  STRANDS_A2UI_INJECT_AGENTS,
  CREWAI_A2UI_INJECT_AGENTS,
} from "@/agents";
import { IntegrationId } from "@/menu";
import { getPostHogClient } from "@/lib/posthog-server";
import { ensureSseUtf8 } from "@/lib/ensure-sse-utf8";
import { a2aAgentsForRequest } from "@/lib/a2a-run-guidance";
import {
  BytePlusIdentityError,
  bytePlusIdentity,
  bytePlusRequestThreadId,
  createBytePlusDojoRuntime,
} from "@/lib/byteplus-managed-agents";
import getEnvVars from "@/env";

type RouteParams = {
  params: Promise<{
    integrationId: string;
    slug?: string[];
  }>;
};

const handlerCache = new Map<string, ReturnType<typeof handle>>();
const byteplusHandlers = new Map<
  string,
  { handler: ReturnType<typeof handle>; expires: number }
>();

async function getHandler(
  integrationId: string,
  identity?: { principal: string; token: string; expires: number },
) {
  const isBytePlus = integrationId === "byteplus-managed-agents-typescript";
  if (isBytePlus) {
    for (const [key, entry] of byteplusHandlers) {
      if (entry.expires <= Date.now()) byteplusHandlers.delete(key);
    }
  }
  const cached =
    isBytePlus && identity
      ? byteplusHandlers.get(identity.principal)?.handler
      : handlerCache.get(integrationId);
  if (cached) {
    return cached;
  }

  const getAgents = agentsIntegrations[integrationId as IntegrationId];
  if (!getAgents) {
    return null;
  }

  const agents = (isBytePlus ? {} : await getAgents()) as Record<
    string,
    AbstractAgent
  >;

  // The LangGraph a2ui demos rely on the runtime forwarding `injectA2UITool`
  // integration-wide (their tools are defined in-backend but the dojo demos
  // expect injection). The AWS Strands integrations no longer inject here:
  // their dynamic/recovery demos apply per-agent A2UIMiddleware (with
  // injectA2UITool) in agents.ts via STRANDS_A2UI_INJECT_AGENTS, while
  // `a2ui_fixed_schema` wires its OWN backend tools and must NOT get
  // `generate_a2ui` injected alongside them.
  // LangGraph + Mastra + MAF-python rely on the runtime forwarding
  // `injectA2UITool`: their demos wire NO A2UI tool and the adapter/bridge
  // auto-injects `generate_a2ui` when it sees the flag (Mastra via
  // @ag-ui/mastra planA2UIInjection in the bridge; MAF-python via the adapter's
  // plan_a2ui_injection, server-side). Strands/ADK apply their OWN per-agent
  // middleware instead.
  const injectsA2UITool =
    integrationId.includes("langgraph") ||
    integrationId === "mastra-agent-local" ||
    integrationId === "microsoft-agent-framework-python";

  // Agents whose A2UI rendering the runtime auto-applies A2UIMiddleware for.
  // Inject-whitelisted agents (ADK_A2UI_INJECT_AGENTS / STRANDS_A2UI_INJECT_AGENTS)
  // apply their OWN per-agent A2UIMiddleware (with injectA2UITool) in agents.ts,
  // so they're excluded here — otherwise the middleware would be applied twice
  // (the per-request clone preserves the construction-time `.use()`).
  const allA2UIAgents = [
    "a2ui_fixed_schema",
    "a2ui_dynamic_schema",
    "a2ui_advanced",
    "a2ui_recovery",
  ];
  const perAgentInjectIds =
    integrationId === "adk-middleware"
      ? ADK_A2UI_INJECT_AGENTS
      : integrationId === "aws-strands" ||
          integrationId === "aws-strands-typescript"
        ? STRANDS_A2UI_INJECT_AGENTS
        : integrationId === "crewai" ||
            integrationId === "crewai-conversational-flows"
          ? CREWAI_A2UI_INJECT_AGENTS
          : [];
  const a2uiAgents = allA2UIAgents.filter(
    (id) =>
      !perAgentInjectIds.includes(id) &&
      // This journey explicitly exercises the workspace A2UI middleware.
      !(integrationId === "langgraph-typescript" && id === "a2ui_recovery"),
  );

  const runtime =
    isBytePlus && identity
      ? createBytePlusDojoRuntime(
          getEnvVars().byteplusManagedAgentsTypescriptUrl,
          identity,
        )
      : new CopilotRuntime({
          agents:
            integrationId === "a2a"
              ? ({ request }) => a2aAgentsForRequest(agents, request)
              : agents,
          runner: new InMemoryAgentRunner(),
          // The generative UI tool demo gets the render_ui tool; the markdown demo
          // needs none (the agent writes ```a2ui fences).
          generativeUI: { agents: ["generative_ui_tool"] },
          a2ui: {
            agents: a2uiAgents,
            // Catalog used when creating a surface from a STREAMED render_a2ui call.
            // Only the dynamic (subagent) agents stream; fixed_schema uses direct
            // tools that carry their own catalog in the result envelope, so a single
            // catalog id here is correct for every streaming agent.
            defaultCatalogId:
              "https://a2ui.org/demos/dojo/dynamic_catalog.json",
            ...(injectsA2UITool ? { injectA2UITool: true } : {}),
            // Antigravity's harness parks every client-side tool until a later run
            // answers it, so an injected render_a2ui would never resolve. Its A2UI
            // demos render from a backend generate_a2ui tool instead. Explicit,
            // because a page that provides a catalog turns injection on by default.
            ...(integrationId === "antigravity"
              ? { injectA2UITool: false }
              : {}),
          },
        });

  const app = createCopilotEndpointSingleRoute({
    runtime,
    basePath: `/api/copilotkit/${integrationId}`,
  });

  const singleHandler = handle(app);
  const multiHandler = isBytePlus
    ? handle(
        createCopilotEndpoint({
          runtime,
          basePath: `/api/copilotkit/${integrationId}`,
        }),
      )
    : undefined;
  // V1 pages post envelopes to the root; V2 pages negotiate resource URLs.
  const handler: ReturnType<typeof handle> = multiHandler
    ? (request, ...args) =>
        new URL(request.url).pathname.replace(/\/$/, "") ===
        `/api/copilotkit/${integrationId}`
          ? singleHandler(request, ...args)
          : multiHandler(request, ...args)
    : singleHandler;
  if (isBytePlus && identity) {
    if (byteplusHandlers.size >= 128) return null;
    // Cache signed agents per caller, independently of runner thread ownership.
    byteplusHandlers.set(identity.principal, {
      handler,
      expires: identity.expires,
    });
  } else {
    handlerCache.set(integrationId, handler);
  }
  return handler;
}

export async function POST(request: NextRequest, context: RouteParams) {
  const { integrationId } = await context.params;
  let identity: ReturnType<typeof bytePlusIdentity> | undefined;
  if (integrationId === "byteplus-managed-agents-typescript") {
    const origin = request.headers.get("origin");
    if (origin && origin !== new URL(request.url).origin)
      return new Response("Origin not allowed", { status: 403 });
    try {
      identity = bytePlusIdentity(
        request,
        await bytePlusRequestThreadId(request),
      );
    } catch (error) {
      if (error instanceof BytePlusIdentityError)
        return new Response(error.message, { status: error.status });
      return new Response(
        "BytePlus application authentication is not configured",
        { status: 503 },
      );
    }
  }
  const handler = await getHandler(integrationId, identity);
  if (!handler) {
    return integrationId === "byteplus-managed-agents-typescript"
      ? new Response("BytePlus handler capacity reached", { status: 503 })
      : new Response("Integration not found", { status: 404 });
  }
  const distinctId =
    request.headers.get("x-posthog-distinct-id") || "anonymous";
  const posthog = getPostHogClient();
  posthog?.capture({
    distinctId,
    event: "agent_api_request",
    properties: {
      integration_id: integrationId,
    },
  });
  const response = ensureSseUtf8(await handler(request));
  if (identity) {
    response.headers.set("Cache-Control", "no-store");
    for (const cookie of identity.clearCookies)
      response.headers.append("Set-Cookie", cookie);
  }
  if (identity?.setCookie)
    response.headers.append("Set-Cookie", identity.setCookie);
  return response;
}

export async function GET(request: NextRequest, context: RouteParams) {
  const { integrationId } = await context.params;
  if (integrationId !== "byteplus-managed-agents-typescript")
    return new Response("Method not allowed", { status: 405 });
  return POST(request, context);
}
