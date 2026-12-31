import type { AbstractAgent } from "./agent";

/**
 * The controller an agent such as HttpAgent aborts in abortRun(). It is read
 * structurally, not declared on AbstractAgent, because subclasses may already
 * have a private field with this name.
 */
export function abortControllerOf(agent: AbstractAgent): AbortController | undefined {
  const controller = "abortController" in agent ? agent.abortController : undefined;
  return controller instanceof AbortController ? controller : undefined;
}
