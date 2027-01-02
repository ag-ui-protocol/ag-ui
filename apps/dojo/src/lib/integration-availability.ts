// Which integrations the Dojo's runtime routes may serve in this process.
//
// The picker hides local-only integrations outside development (`localOnly` in menu.ts), but a
// hidden entry is not a closed route: `/api/copilotkit/<id>` answered for any id in agents.ts.
// CLI Agent Orchestrator is the one integration whose agent has a loopback default
// (http://127.0.0.1:9898), so a hosted or production Dojo with no CAO_URL would forward to
// whatever listens on port 9898 of the machine it runs on. Outside development the route is
// therefore served only when CAO_URL is set on purpose, as CI's Dojo end-to-end run does for its stub.

type Env = { NODE_ENV?: string; CAO_URL?: string };

const availability: Record<string, (env: Env) => boolean> = {
  "cli-agent-orchestrator": (env) =>
    env.NODE_ENV === "development" || (env.CAO_URL ?? "").trim() !== "",
};

/** Whether the runtime routes may build agents for `integrationId` in this process. */
export function isIntegrationAvailable(
  integrationId: string,
  env: Env = process.env as Env,
): boolean {
  const check = Object.hasOwn(availability, integrationId)
    ? availability[integrationId]
    : undefined;
  return check ? check(env) : true;
}
