import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpAgent } from "@ag-ui/client";
import { InMemoryAgentRunner } from "@copilotkit/runtime/v2";
import { lastValueFrom, toArray } from "rxjs";
import { A2ADojoAgent } from "./a2a-run-guidance";

const settings = {
  token: "edge-credential",
  orchestratorToken: "service-credential",
};
const capability = { "openbot.runGuidance": { version: 1 } };

function request(authorization?: string) {
  return new Request("http://dojo.test/api/copilotkit/a2a", {
    headers: {
      "X-Forwarded-For": "127.0.0.1",
      ...(authorization ? { Authorization: authorization } : {}),
    },
  });
}

test("A2A distinguishes authenticated proxy traffic from caller authority", () => {
  const agent = new A2ADojoAgent({
    agentUrls: [],
    orchestrationAgent: new HttpAgent({ url: "http://orchestrator.test" }),
  });
  const trusted = agent.forRequest(request("bEaReR edge-credential"), settings);
  const anonymous = agent.forRequest(request(), settings);
  const spoofed = request("Bearer service-credential");
  spoofed.headers.set("X-A2A-Guidance-Authority", "trusted");
  const forged = agent.forRequest(spoofed, settings);
  const unconfigured = agent.forRequest(request("Bearer edge-credential"), {
    token: settings.token,
  });
  const restricted = agent.forRequest(request(), {
    orchestratorToken: settings.orchestratorToken,
    trustedIngress: true,
  });
  const tokenRequired = agent.forRequest(request(), {
    ...settings,
    trustedIngress: true,
  });

  for (const candidate of [
    trusted,
    trusted.clone(),
    anonymous,
    forged,
    restricted,
    tokenRequired,
  ]) {
    assert.equal(
      new Headers(candidate.orchestrationAgent.headers).get("authorization"),
      "Bearer service-credential",
    );
  }
  for (const candidate of [trusted, trusted.clone(), restricted]) {
    assert.equal(
      new Headers(candidate.orchestrationAgent.headers).get(
        "x-a2a-guidance-authority",
      ),
      "trusted",
    );
  }
  for (const candidate of [
    agent,
    anonymous,
    forged,
    unconfigured,
    tokenRequired,
  ]) {
    assert.equal(
      new Headers(candidate.orchestrationAgent.headers).get(
        "x-a2a-guidance-authority",
      ),
      null,
    );
  }
  for (const candidate of [agent, unconfigured]) {
    assert.equal(
      new Headers(candidate.orchestrationAgent.headers).get("authorization"),
      null,
    );
  }
  assert.throws(
    () =>
      agent.forRequest(request(), {
        token: settings.token,
        orchestratorToken: settings.token,
      }),
    /credentials must be distinct/,
  );
});

test("A2A preserves configured gateway auth without treating it as a guidance relay", async () => {
  const agent = new A2ADojoAgent({
    agentUrls: [],
    orchestrationAgent: new HttpAgent({
      url: "http://orchestrator.test",
      headers: {
        Authorization: "Bearer gateway-credential",
        "X-A2A-Guidance-Authority": "trusted",
      },
      fetch: async () => assert.fail("gateway auth must not enable discovery"),
    }),
  });

  const gateway = agent.forRequest(request("Bearer caller-credential"), {});
  const headers = new Headers(gateway.clone().orchestrationAgent.headers);
  assert.equal(headers.get("authorization"), "Bearer gateway-credential");
  assert.equal(headers.get("x-a2a-guidance-authority"), null);
  assert.deepEqual(await gateway.getCapabilities(), {});

  const relay = agent.forRequest(request(), settings);
  assert.equal(
    new Headers(relay.orchestrationAgent.headers).get("authorization"),
    "Bearer service-credential",
  );
});

test("A2A exposes v1 when its orchestrator declares v1 over the authenticated relay", async () => {
  const capabilityRequests: Array<[string, string | null]> = [];
  let capabilityResponse: Record<string, unknown> = {
    custom: capability,
    activities: true,
  };
  const agent = new A2ADojoAgent({
    agentUrls: [],
    orchestrationAgent: new HttpAgent({
      url: "http://orchestrator.test/agent/",
      fetch: async (url, init) => {
        capabilityRequests.push([
          String(url),
          new Headers(init?.headers).get("authorization"),
        ]);
        return Response.json(capabilityResponse);
      },
    }),
  });
  const trusted = agent.forRequest(request("Bearer edge-credential"), settings);
  assert.deepEqual(await agent.getCapabilities(), {});
  assert.deepEqual(await trusted.clone().getCapabilities(), {
    custom: capability,
  });
  assert.deepEqual(capabilityRequests, [
    [
      "http://orchestrator.test/agent/capabilities",
      "Bearer service-credential",
    ],
  ]);
  capabilityResponse = { custom: { "openbot.runGuidance": { version: "1" } } };
  assert.deepEqual(await trusted.getCapabilities(), {});
});

test("A2A passes guidance to the orchestrator without putting it in the Dojo replay", async () => {
  const threadId = "a2a-guidance-thread";
  const runId = "a2a-guidance-run";
  const role = "Private role marker";
  const agent = new A2ADojoAgent({
    agentUrls: [],
    orchestrationAgent: new HttpAgent({
      url: "http://orchestrator.test/",
      fetch: async (_url, init) => {
        assert.equal(JSON.parse(String(init?.body)).context[0].value, role);
        const events = [
          { type: "RUN_STARTED", threadId, runId },
          { type: "RUN_FINISHED", threadId, runId },
        ];
        return new Response(
          events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
          {
            headers: { "Content-Type": "text/event-stream" },
          },
        );
      },
    }),
  });
  const input = {
    threadId,
    runId,
    messages: [{ id: "user-1", role: "user" as const, content: "Hello" }],
    context: [
      { description: "OpenBot standing role", value: role },
      { description: "Unrelated context", value: "Safe context marker" },
    ],
    tools: [],
  };
  const runner = new InMemoryAgentRunner();
  const events = await lastValueFrom(
    runner.run({ agent, threadId, input }).pipe(toArray()),
  );
  const recorded = JSON.stringify(events);

  assert.match(recorded, /RUN_FINISHED/);
  assert.match(recorded, /Safe context marker/);
  assert.doesNotMatch(recorded, /Private role marker/);
});
