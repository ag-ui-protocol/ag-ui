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
  servers: Server[];
  port: number;
  origin: string;
  requests: {
    method?: string;
    url?: string;
    headers: IncomingMessage["headers"];
    body: string;
  }[];
}

/**
 * Starts a server on 127.0.0.1, and on ::1 with the same port where it can,
 * so it answers as localhost too. Each address is bound on its own: a server
 * on every address could share its port with another test's 127.0.0.1 server.
 */
function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<TestServer> {
  const requests: TestServer["requests"] = [];
  const listener = (req: IncomingMessage, res: ServerResponse) => {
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
  };
  const ipv4 = createServer(listener);
  return new Promise((resolve) => {
    ipv4.listen(0, "127.0.0.1", () => {
      const { port } = ipv4.address() as AddressInfo;
      const origin = `http://127.0.0.1:${port}`;
      const ipv6 = createServer(listener);
      ipv6.once("error", () =>
        resolve({ servers: [ipv4], port, origin, requests }),
      );
      ipv6.listen(port, "::1", () =>
        resolve({ servers: [ipv4, ipv6], port, origin, requests }),
      );
    });
  });
}

async function stopServer(s: TestServer): Promise<void> {
  await Promise.all(
    s.servers.map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        }),
    ),
  );
}

/**
 * Copies a response, so it reports no URL (as a proxy's response would not).
 * The body is read in full, so the connection is free for the next request.
 */
async function copy(response: Response): Promise<Response> {
  return new Response(await response.arrayBuffer(), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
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

const agents = [
  {
    name: "WatsonxAgent",
    path: "/v1/orchestrate/a1/chat/completions",
    // A chat completions stream that answers "Hi".
    stream: () =>
      `data: ${JSON.stringify({ choices: [{ delta: { content: "Hi" }, finish_reason: null }] })}\n` +
      "data: [DONE]\n",
    create: (
      baseUrl: string,
      auth: { bearerToken?: string; apiKey?: string },
    ) =>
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
    create: (
      baseUrl: string,
      auth: { bearerToken?: string; apiKey?: string },
    ) =>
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

const refusal = (from: string, to: string) =>
  `watsonx request failed: Refused cross-origin redirect from ${from} to ${to}; ` +
  `configure the final URL instead`;

const bearer = { bearerToken: "test-token" };

describe.each(agents)(
  "$name run request redirects",
  ({ path, stream, create }) => {
    const servers: TestServer[] = [];

    afterEach(async () => {
      vi.unstubAllGlobals();
      await Promise.all(servers.splice(0).map(stopServer));
    });

    function sendStream(res: ServerResponse) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(stream());
    }

    for (const status of [301, 302, 303, 307, 308]) {
      it(`sends nothing to another origin after a ${status} and reports a run error`, async () => {
        const target = await startServer((_req, res) => sendStream(res));
        const entry = await startServer((req, res) => {
          res.writeHead(status, { Location: `${target.origin}${req.url}` });
          res.end();
        });
        servers.push(target, entry);

        const events = await runEvents(create(entry.origin, bearer));

        expect(entry.requests).toHaveLength(1);
        expect(entry.requests[0].url?.startsWith(path)).toBe(true);
        expect(entry.requests[0].headers.authorization).toBe(
          "Bearer test-token",
        );
        expect(target.requests).toHaveLength(0);
        expect(runError(events)).toBe(refusal(entry.origin, target.origin));
      });
    }

    const refusedTargets: [
      string,
      (port: number) => string,
      (port: number) => string,
    ][] = [
      [
        "another host name on the same port",
        (port) => `http://127.0.0.1:${port}`,
        (port) => `http://localhost:${port}`,
      ],
      [
        "https on another host",
        (port) => `http://127.0.0.1:${port}`,
        (port) => `https://localhost:${port}`,
      ],
      [
        "https on a subdomain of the host",
        (port) => `http://localhost:${port}`,
        (port) => `https://api.localhost:${port}`,
      ],
    ];

    for (const [name, from, to] of refusedTargets) {
      it(`refuses a redirect to ${name}`, async () => {
        const entry = await startServer((req, res) => {
          if (req.url?.startsWith(path)) {
            res.writeHead(307, {
              Location: `${to(entry.port)}/moved${req.url}`,
            });
            res.end();
            return;
          }
          sendStream(res);
        });
        servers.push(entry);

        const events = await runEvents(create(from(entry.port), bearer));

        expect(entry.requests).toHaveLength(1);
        expect(runError(events)).toBe(
          refusal(from(entry.port), to(entry.port)),
        );
      });
    }

    /** A server that redirects the run once with `status`, then streams it. */
    async function movedOnce(status: number) {
      const entry = await startServer((req, res) => {
        if (!req.url?.startsWith("/moved")) {
          res.writeHead(status, { Location: `/moved${req.url}` });
          res.end();
          return;
        }
        sendStream(res);
      });
      servers.push(entry);
      return entry;
    }

    for (const status of [307, 308]) {
      it(`follows a same-origin ${status} with the token and body, and completes the run`, async () => {
        const entry = await movedOnce(status);

        const events = await runEvents(create(entry.origin, bearer));

        expectCompleted(events);
        expect(entry.requests.map((r) => r.method)).toEqual(["POST", "POST"]);
        expect(entry.requests[1].url).toBe(`/moved${entry.requests[0].url}`);
        expect(entry.requests[1].headers.authorization).toBe(
          "Bearer test-token",
        );
        expect(entry.requests[1].body).toBe(entry.requests[0].body);
        expect(entry.requests[1].body).toContain("hello");
      });
    }

    for (const status of [301, 302, 303]) {
      it(`follows a same-origin ${status} with a GET and no body`, async () => {
        const entry = await movedOnce(status);

        const events = await runEvents(create(entry.origin, bearer));

        expectCompleted(events);
        expect(entry.requests.map((r) => r.method)).toEqual(["POST", "GET"]);
        expect(entry.requests[0].body).toContain("hello");
        expect(entry.requests[1].body).toBe("");
        expect(entry.requests[1].headers["content-type"]).toBeUndefined();
        expect(entry.requests[1].headers.authorization).toBe(
          "Bearer test-token",
        );
      });
    }

    it("reports a run error after 5 same-origin redirects", async () => {
      const entry = await startServer((_req, res) => {
        res.writeHead(307, { Location: `/loop-${entry.requests.length}` });
        res.end();
      });
      servers.push(entry);

      const events = await runEvents(create(entry.origin, bearer));

      expect(runError(events)).toBe(
        `watsonx request failed: Too many redirects (more than 5) starting at ${entry.origin}`,
      );
      // The request and 5 followed redirects.
      expect(entry.requests).toHaveLength(6);
    });

    it("follows an http to https upgrade on the same host and port", async () => {
      const entry = await startServer((req, res) => {
        if (req.url?.startsWith(path)) {
          res.writeHead(308, {
            Location: `https://127.0.0.1:${entry.port}/moved${req.url}`,
          });
          res.end();
          return;
        }
        sendStream(res);
      });
      servers.push(entry);
      const calls: string[] = [];
      const realFetch = globalThis.fetch;
      // Stands in for a TLS-terminating proxy: https requests reach the same
      // server over plain http.
      vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
        calls.push(url.replace(/\?.*$/, ""));
        return copy(await realFetch(url.replace(/^https:/, "http:"), init));
      });

      const events = await runEvents(create(entry.origin, bearer));

      expectCompleted(events);
      expect(calls).toEqual([
        `${entry.origin}${path}`,
        `https://127.0.0.1:${entry.port}/moved${path}`,
      ]);
      expect(entry.requests[1].body).toBe(entry.requests[0].body);
    });
  },
);

describe.each(agents)(
  "$name IAM token request redirects",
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
      // The response is copied so it does not report the local server's URL:
      // the redirect helper refuses a response from another origin than the
      // one it asked for.
      vi.stubGlobal("fetch", async (url: string, init: RequestInit) =>
        copy(await realFetch(url.replace(IAM, s.origin), init)),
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

    /** IAM redirects its token request once with `status`, then answers. */
    function movedOnce(status: number) {
      return startIam((req, res) => {
        if (req.url === "/identity/token") {
          res.writeHead(status, { Location: "/identity/token-moved" });
          res.end();
          return;
        }
        sendToken(res);
      });
    }

    for (const status of [301, 302, 303]) {
      it(`does not re-send the API key after a ${status}`, async () => {
        const s = await movedOnce(status);

        const events = await runEvents(create(s.origin, apiKey));

        expectCompleted(events);
        const iam = s.requests.filter((r) => r.url?.startsWith("/identity/"));
        expect(iam.map((r) => `${r.method} ${r.url}`)).toEqual([
          "POST /identity/token",
          "GET /identity/token-moved",
        ]);
        expect(iam[0].body).toContain("apikey=test-api-key");
        expect(iam[1].body).toBe("");
        expect(iam[1].headers["content-type"]).toBeUndefined();
        const run = s.requests.find((r) => r.url?.startsWith(path));
        expect(run?.headers.authorization).toBe("Bearer iam-token");
      });
    }

    for (const status of [307, 308]) {
      it(`re-sends the token request on a ${status}`, async () => {
        const s = await movedOnce(status);

        const events = await runEvents(create(s.origin, apiKey));

        expectCompleted(events);
        const iam = s.requests.filter((r) => r.url?.startsWith("/identity/"));
        expect(iam.map((r) => r.method)).toEqual(["POST", "POST"]);
        expect(iam[1].body).toBe(iam[0].body);
      });
    }

    for (const status of [302, 307]) {
      it(`sends nothing to another origin after a ${status} and reports a run error`, async () => {
        const other = await startServer((_req, res) => sendToken(res));
        servers.push(other);
        const s = await startIam((_req, res) => {
          res.writeHead(status, { Location: `${other.origin}/identity/token` });
          res.end();
        });

        const events = await runEvents(create(s.origin, apiKey));

        expect(other.requests).toHaveLength(0);
        expect(s.requests.map((r) => r.url)).toEqual(["/identity/token"]);
        expect(runError(events)).toBe(refusal(IAM, other.origin));
      });
    }

    it("reports a run error after 5 redirects", async () => {
      const s = await startIam((_req, res) => {
        res.writeHead(307, { Location: `/identity/loop-${s.requests.length}` });
        res.end();
      });

      const events = await runEvents(create(s.origin, apiKey));

      expect(runError(events)).toBe(
        `watsonx request failed: Too many redirects (more than 5) starting at ${IAM}`,
      );
      // The token request and 5 followed redirects; no run request.
      expect(s.requests).toHaveLength(6);
      expect(s.requests.every((r) => r.url?.startsWith("/identity/"))).toBe(
        true,
      );
    });
  },
);
