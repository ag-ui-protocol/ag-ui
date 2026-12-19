import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { isIntegrationAvailable } from "./integration-availability";

const CAO = "cli-agent-orchestrator";

test("outside development, CAO is served only when CAO_URL is set", () => {
  for (const NODE_ENV of ["production", "test", undefined]) {
    assert.equal(isIntegrationAvailable(CAO, { NODE_ENV }), false, `${NODE_ENV}: unset`);
    assert.equal(isIntegrationAvailable(CAO, { NODE_ENV, CAO_URL: "" }), false, `${NODE_ENV}: empty`);
    assert.equal(isIntegrationAvailable(CAO, { NODE_ENV, CAO_URL: "  " }), false, `${NODE_ENV}: blank`);
    assert.equal(
      isIntegrationAvailable(CAO, { NODE_ENV, CAO_URL: "http://127.0.0.1:8032" }),
      true,
      `${NODE_ENV}: set (CI's Dojo end-to-end run sets it for its stub)`,
    );
  }
});

test("in development, CAO is served with or without CAO_URL (its default is the loopback port)", () => {
  assert.equal(isIntegrationAvailable(CAO, { NODE_ENV: "development" }), true);
  assert.equal(isIntegrationAvailable(CAO, { NODE_ENV: "development", CAO_URL: "http://127.0.0.1:9898" }), true);
});

test("every other integration is unaffected, whatever the environment", () => {
  for (const id of ["a2a", "langgraph", "mastra", "toString", "constructor", "__proto__"]) {
    assert.equal(isIntegrationAvailable(id, { NODE_ENV: "production" }), true, id);
  }
});

test("it reads the process environment when none is passed", () => {
  const saved = { ...process.env };
  try {
    delete process.env.CAO_URL;
    Object.assign(process.env, { NODE_ENV: "production" });
    assert.equal(isIntegrationAvailable(CAO), false);
    process.env.CAO_URL = "http://127.0.0.1:8032";
    assert.equal(isIntegrationAvailable(CAO), true);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
});

// The routes are Next handlers that import server-only modules, so a unit test cannot call them.
// This keeps the guard from being dropped from either one.
function routeSource(route: string) {
  return readFileSync(
    join(__dirname, "..", "app", "api", route, "[integrationId]", "[[...slug]]", "route.ts"),
    "utf8",
  );
}

test("/api/copilotkit does not build the agents of an integration that is not available", () => {
  const source = routeSource("copilotkit");
  assert.match(source, /import \{ isIntegrationAvailable \} from "@\/lib\/integration-availability"/);
  const guard = source.indexOf("!isIntegrationAvailable(integrationId)");
  assert.ok(guard > 0, "no guard");
  assert.ok(guard < source.indexOf("await getAgents()"), "the guard comes after the agents are built");
  assert.match(source.slice(guard, guard + 80), /return null/);
});

test("/api/copilotkitnext answers 404 for an integration that is not available, in GET and POST", () => {
  const source = routeSource("copilotkitnext");
  assert.match(source, /import \{ isIntegrationAvailable \} from "@\/lib\/integration-availability"/);
  for (const method of ["GET", "POST"]) {
    const body = source.slice(source.indexOf(`export async function ${method}(`));
    const guard = body.indexOf("!isIntegrationAvailable(integrationId)");
    assert.ok(guard > 0, `${method}: no guard`);
    assert.ok(guard < body.indexOf("getHandler(integrationId)"), `${method}: guard comes after getHandler`);
    assert.match(body.slice(guard, guard + 160), /status: 404/);
  }
});
