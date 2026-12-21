/// <reference types="node" />
import {
  createServer,
  IncomingMessage,
  Server,
  ServerResponse,
} from "node:http";
import { AddressInfo } from "node:net";
import { firstValueFrom, toArray } from "rxjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BaseEvent, RunAgentInput } from "@ag-ui/client";
import { WatsonxAgent, WatsonxRunsAgent } from "../index";

interface TestServer {
  server: Server;
  origin: string;
  requests: {
    method?: string;
    url?: string;
    headers: IncomingMessage["headers"];
    body: string;
  }[];
}

function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<TestServer> {
  const requests: TestServer["requests"] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      requests.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body,
      });
      handler(req, res);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, origin: `http://127.0.0.1:${port}`, requests });
    });
  });
}

function stopServer(s: TestServer): Promise<void> {
  return new Promise((resolve) => {
    s.server.closeAllConnections?.();
    s.server.close(() => resolve());
  });
}

const input: RunAgentInput = {
  threadId: "t1",
  runId: "r1",
  messages: [{ id: "m1", role: "user", content: "hello" }],
  tools: [],
  context: [],
  state: {},
  forwardedProps: {},
};

interface AgentOptions {
  bearerToken?: string;
  apiKey?: string;
  fetchHonorsManualRedirect?: boolean;
}

const agents = [
  {
    name: "WatsonxAgent",
    path: "/v1/orchestrate/a1/chat/completions",
    // A chat completions stream that answers "Hi".
    stream: () =>
      `data: ${JSON.stringify({ choices: [{ delta: { content: "Hi" }, finish_reason: null }] })}\n` +
      "data: [DONE]\n",
    create: (baseUrl: string, auth: AgentOptions) =>
      new WatsonxAgent({
        region: "x",
        instanceId: "i",
        agentId: "a1",
        baseUrl,
        ...auth,
      }),
  },
  {
    name: "WatsonxRunsAgent",
    path: "/v1/orchestrate/runs/stream",
    // A runs stream that answers "Hi".
    stream: () =>
      [
        {
          id: "1",
          event: "run.started",
          data: { run_id: "w1", agent_id: "a1", thread_id: "wt1" },
        },
        {
          id: "2",
          event: "message.delta",
          data: {
            delta: {
              role: "assistant",
              content: [{ id: "c1", response_type: "text", text: "Hi" }],
            },
          },
        },
        { id: "3", event: "run.completed", data: {} },
        { id: "4", event: "done", data: {} },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n") + "\n",
    create: (baseUrl: string, auth: AgentOptions) =>
      new WatsonxRunsAgent({
        region: "x",
        instanceId: "i",
        agentId: "a1",
        baseUrl,
        ...auth,
      }),
  },
];

async function runEvents(agent: {
  run(input: RunAgentInput): import("rxjs").Observable<BaseEvent>;
}) {
  return firstValueFrom(agent.run(input).pipe(toArray()));
}

function runError(events: BaseEvent[]): string | undefined {
  const error = events.find((e) => e.type === "RUN_ERROR") as
    | { message?: string }
    | undefined;
  return error?.message;
}

/** Asserts that the run completed and streamed the answer "Hi". */
function expectCompleted(events: BaseEvent[]) {
  const types = events.map((e) => e.type);
  expect(runError(events)).toBeUndefined();
  expect(types[0]).toBe("RUN_STARTED");
  expect(types[types.length - 1]).toBe("RUN_FINISHED");
  const text = events
    .filter((e) => e.type === "TEXT_MESSAGE_CONTENT")
    .map((e) => (e as { delta?: string }).delta)
    .join("");
  expect(text).toBe("Hi");
}

const refusal = (status: number, origin: string) =>
  `watsonx request failed: Refused a ${status} redirect from ${origin}: ` +
  `redirects are not followed; configure the final URL instead`;

const bearer = { bearerToken: "test-token" };

describe.each(agents)(
  "$name run request refuses every redirect",
  ({ path, stream, create }) => {
    const servers: TestServer[] = [];

    afterEach(async () => {
      await Promise.all(servers.splice(0).map(stopServer));
    });

    function sendStream(res: ServerResponse) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(stream());
    }

    for (const status of [301, 302, 303, 307, 308]) {
      it(`reports a run error on a same-origin ${status} after exactly one request`, async () => {
        const entry = await startServer((req, res) => {
          if (!req.url?.startsWith("/moved")) {
            res.writeHead(status, { Location: `/moved${req.url}` });
            res.end();
            return;
          }
          sendStream(res);
        });
        servers.push(entry);

        const events = await runEvents(create(entry.origin, bearer));

        expect(runError(events)).toBe(refusal(status, entry.origin));
        expect(entry.requests).toHaveLength(1);
        expect(entry.requests[0].method).toBe("POST");
        expect(entry.requests[0].url?.startsWith(path)).toBe(true);
      });
    }

    it("sends nothing to another origin", async () => {
      const target = await startServer((_req, res) => sendStream(res));
      const entry = await startServer((req, res) => {
        res.writeHead(307, { Location: `${target.origin}${req.url}` });
        res.end();
      });
      servers.push(target, entry);

      const events = await runEvents(create(entry.origin, bearer));

      expect(runError(events)).toBe(refusal(307, entry.origin));
      expect(entry.requests).toHaveLength(1);
      expect(target.requests).toHaveLength(0);
    });

    it("still completes a run that is not redirected", async () => {
      const entry = await startServer((_req, res) => sendStream(res));
      servers.push(entry);

      const events = await runEvents(create(entry.origin, bearer));

      expectCompleted(events);
      expect(entry.requests).toHaveLength(1);
    });
  },
);

describe.each(agents)(
  "$name IAM token request refuses every redirect",
  ({ path, stream, create }) => {
    const servers: TestServer[] = [];
    const realFetch = globalThis.fetch;
    const IAM = "https://iam.cloud.ibm.com";

    afterEach(async () => {
      vi.unstubAllGlobals();
      await Promise.all(servers.splice(0).map(stopServer));
    });

    const apiKey = { apiKey: "test-api-key" };

    /**
     * Serves the IAM token endpoint, answered by `iam`, and the run endpoint.
     * The IAM URL is fixed, so its requests are sent to this server instead.
     */
    async function startIam(
      iam: (req: IncomingMessage, res: ServerResponse) => void,
    ) {
      const s = await startServer((req, res) => {
        if (req.url?.startsWith("/identity/")) {
          iam(req, res);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(stream());
      });
      servers.push(s);
      vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
        realFetch(url.replace(IAM, s.origin), init),
      );
      return s;
    }

    function sendToken(res: ServerResponse) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          access_token: "iam-token",
          expiration: Math.floor(Date.now() / 1000) + 3600,
        }),
      );
    }

    for (const status of [301, 302, 303, 307, 308]) {
      it(`reports a run error on a ${status}, after one token request and no run request`, async () => {
        const s = await startIam((req, res) => {
          if (req.url === "/identity/token") {
            res.writeHead(status, { Location: "/identity/token-moved" });
            res.end();
            return;
          }
          sendToken(res);
        });

        const events = await runEvents(create(s.origin, apiKey));

        expect(runError(events)).toBe(refusal(status, IAM));
        expect(s.requests.map((r) => `${r.method} ${r.url}`)).toEqual([
          "POST /identity/token",
        ]);
        expect(s.requests[0].body).toContain("apikey=test-api-key");
      });
    }

    it("still completes a run when IAM answers directly", async () => {
      const s = await startIam((_req, res) => sendToken(res));

      const events = await runEvents(create(s.origin, apiKey));

      expectCompleted(events);
      const run = s.requests.find((r) => r.url?.startsWith(path));
      expect(run?.headers.authorization).toBe("Bearer iam-token");
    });
  },
);

describe.each(agents)(
  "$name on React Native",
  ({ path, stream, create }) => {
    const servers: TestServer[] = [];
    const realFetch = globalThis.fetch;
    const IAM = "https://iam.cloud.ibm.com";

    afterEach(async () => {
      vi.unstubAllGlobals();
      await Promise.all(servers.splice(0).map(stopServer));
    });

    function sendStream(res: ServerResponse) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(stream());
    }

    /**
     * React Native, with the global fetch replaced by one that does not follow
     * redirects (as over a native HTTP client with redirects turned off).
     * Requests to the fixed IAM URL go to `iam` instead.
     */
    function stubReactNative(iam?: TestServer) {
      vi.stubGlobal("navigator", { product: "ReactNative" });
      vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
        realFetch(iam ? url.replace(IAM, iam.origin) : url, {
          ...init,
          redirect: "manual",
        }),
      );
    }

    /** An origin that answers 307 to `target`, and the target that records. */
    async function redirectToAnotherOrigin() {
      const target = await startServer((_req, res) => sendStream(res));
      const entry = await startServer((req, res) => {
        res.writeHead(307, { Location: `${target.origin}${req.url}` });
        res.end();
      });
      servers.push(target, entry);
      return { target, entry };
    }

    it("sends nothing without fetchHonorsManualRedirect", async () => {
      const { target, entry } = await redirectToAnotherOrigin();
      stubReactNative();

      const events = await runEvents(create(entry.origin, bearer));

      expect(runError(events)).toContain(
        `watsonx request failed: Refused to send a request to ${entry.origin}`,
      );
      expect(entry.requests).toHaveLength(0);
      expect(target.requests).toHaveLength(0);
    });

    it("sends the run once with fetchHonorsManualRedirect", async () => {
      const { target, entry } = await redirectToAnotherOrigin();
      stubReactNative();

      const events = await runEvents(
        create(entry.origin, { ...bearer, fetchHonorsManualRedirect: true }),
      );

      expect(runError(events)).toBe(refusal(307, entry.origin));
      expect(entry.requests).toHaveLength(1);
      expect(entry.requests[0].url?.startsWith(path)).toBe(true);
      expect(target.requests).toHaveLength(0);
    });

    it("exchanges the API key and completes a run with fetchHonorsManualRedirect", async () => {
      const s = await startServer((req, res) => {
        if (req.url === "/identity/token") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              access_token: "iam-token",
              expiration: Math.floor(Date.now() / 1000) + 3600,
            }),
          );
          return;
        }
        sendStream(res);
      });
      servers.push(s);
      stubReactNative(s);

      const events = await runEvents(
        create(s.origin, {
          apiKey: "test-api-key",
          fetchHonorsManualRedirect: true,
        }),
      );

      expectCompleted(events);
      expect(s.requests.map((r) => r.method)).toEqual(["POST", "POST"]);
      expect(s.requests[0].url).toBe("/identity/token");
      expect(s.requests[1].headers.authorization).toBe("Bearer iam-token");
    });
  },
);
