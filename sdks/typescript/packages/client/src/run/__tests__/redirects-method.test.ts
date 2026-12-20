import { createServer, IncomingMessage, Server, ServerResponse } from "node:http";
import { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { fetchWithSameOriginRedirects } from "../redirects";

interface RecordedRequest {
  method?: string;
  url?: string;
  headers: IncomingMessage["headers"];
  body: string;
}

interface TestServer {
  server: Server;
  origin: string;
  requests: RecordedRequest[];
}

/** Answers each path in `redirects` with its status and Location; any other path with 200. */
function startServer(redirects: Record<string, [number, string]>): Promise<TestServer> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      const redirect = redirects[req.url ?? ""];
      if (redirect) {
        res.writeHead(redirect[0], { Location: redirect[1] });
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("ok");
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

const realFetch = (url: string, init: RequestInit) => fetch(url, init);
const jsonBody = JSON.stringify({ runId: "r1" });

describe("fetchWithSameOriginRedirects method and body rules", () => {
  const servers: TestServer[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map(stopServer));
  });

  async function send(status: number, method: string, body?: string) {
    const s = await startServer({ "/a": [status, "/b"] });
    servers.push(s);
    const response = await fetchWithSameOriginRedirects(realFetch, `${s.origin}/a`, {
      method,
      headers: {
        "Content-Type": "application/json",
        "Content-Language": "en",
        Authorization: "Bearer t",
      },
      body,
    });
    expect(response.status).toBe(200);
    expect(s.requests).toHaveLength(2);
    return s.requests[1];
  }

  for (const status of [301, 302, 303]) {
    it(`turns a POST into a GET with no body or body headers on ${status}`, async () => {
      const followed = await send(status, "POST", jsonBody);
      expect(followed.method).toBe("GET");
      expect(followed.url).toBe("/b");
      expect(followed.body).toBe("");
      expect(followed.headers["content-type"]).toBeUndefined();
      expect(followed.headers["content-language"]).toBeUndefined();
      expect(followed.headers["content-length"]).toBeUndefined();
      expect(followed.headers.authorization).toBe("Bearer t");
    });
  }

  for (const status of [307, 308]) {
    it(`re-sends a POST with its body and headers on ${status}`, async () => {
      const followed = await send(status, "POST", jsonBody);
      expect(followed.method).toBe("POST");
      expect(followed.body).toBe(jsonBody);
      expect(followed.headers["content-type"]).toBe("application/json");
      expect(followed.headers.authorization).toBe("Bearer t");
    });
  }

  it("turns a PUT into a GET on 303", async () => {
    const followed = await send(303, "PUT", jsonBody);
    expect(followed.method).toBe("GET");
    expect(followed.body).toBe("");
  });

  for (const status of [301, 302]) {
    it(`keeps a PUT and its body on ${status}`, async () => {
      const followed = await send(status, "PUT", jsonBody);
      expect(followed.method).toBe("PUT");
      expect(followed.body).toBe(jsonBody);
    });
  }

  it("keeps a GET a GET on 303", async () => {
    const followed = await send(303, "GET");
    expect(followed.method).toBe("GET");
  });

  it("sends no body after a 303 that follows a 307", async () => {
    const s = await startServer({ "/a": [307, "/b"], "/b": [303, "/c"] });
    servers.push(s);
    await fetchWithSameOriginRedirects(realFetch, `${s.origin}/a`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: jsonBody,
    });
    expect(s.requests.map((r) => `${r.method} ${r.url} ${r.body.length > 0}`)).toEqual([
      "POST /a true",
      "POST /b true",
      "GET /c false",
    ]);
  });
});
