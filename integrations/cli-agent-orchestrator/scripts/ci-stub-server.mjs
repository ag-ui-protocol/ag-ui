#!/usr/bin/env node
// A stub of cao-server's AG-UI run endpoint for the Dojo end-to-end tests.
//
// CI has no CAO, tmux or coding CLI, so this plays the part of
// `POST /agui/v1/run` with the shapes CAO's run plane sends: a run that finds a
// terminal waiting at a permission prompt ends with RUN_FINISHED and an
// `interrupt` outcome, and a later run that answers it through `resume[]` ends
// with a `success` outcome. The interrupt is the shape pinned in
// apps/dojo/src/tool-approval.cao-contract.test.ts.
//
// It tests the Dojo page against CAO's contract. The live check against a real
// cao-server and Claude Code is scripts/e2e-local.sh.
//
//   HOST  default 0.0.0.0
//   PORT  default 8032
//
// A user message containing "nothing pending" gets a run with no interrupt, to
// show the page with no approval waiting. Any other message gets the interrupt.
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

const HOST = process.env.HOST || "0.0.0.0";
const PORT = Number(process.env.PORT) || 8032;

const INTERRUPT = {
  id: "cao-stub-interrupt-1",
  reason: "claude-code:permission_request",
  message: "",
  metadata: {
    provider: "claude_code",
    terminalId: "stub0001",
    sessionName: "cao-stub-session",
    options: ["approve", "deny"],
  },
  responseSchema: {
    type: "object",
    properties: {
      approved: { type: "boolean", description: "true=approve, false=deny" },
    },
    required: ["approved"],
  },
};

let counter = 0;
const nextId = (prefix) => `${prefix}-${Date.now()}-${++counter}`;

const frame = (event) => `data: ${JSON.stringify(event)}\n\n`;

function text(text) {
  const messageId = nextId("msg");
  return [
    { type: "TEXT_MESSAGE_START", messageId, role: "assistant" },
    { type: "TEXT_MESSAGE_CONTENT", messageId, delta: text },
    { type: "TEXT_MESSAGE_END", messageId },
  ];
}

function lastUserText(messages) {
  const user = [...(Array.isArray(messages) ? messages : [])]
    .reverse()
    .find((message) => message?.role === "user");
  if (typeof user?.content === "string") return user.content;
  if (Array.isArray(user?.content))
    return user.content.map((part) => part?.text ?? "").join(" ");
  return "";
}

// The events of one run, from the request body.
export function runEvents(input) {
  const threadId = input.threadId ?? nextId("thread");
  const runId = input.runId ?? nextId("run");
  const started = { type: "RUN_STARTED", threadId, runId };
  const finished = (outcome, extra = {}) => ({
    type: "RUN_FINISHED",
    threadId,
    runId,
    ...extra,
    outcome,
  });

  if (Array.isArray(input.resume) && input.resume.length > 0) {
    // CAO reads `{ approved: boolean }` and nothing else for every interrupt.
    const entries = input.resume;
    const badIndex = entries.findIndex(
      (entry) =>
        entry?.interruptId !== INTERRUPT.id ||
        (entry.status !== "cancelled" &&
          (entry.status !== "resolved" ||
            typeof entry.payload?.approved !== "boolean")),
    );
    if (badIndex !== -1)
      return [
        started,
        {
          type: "RUN_ERROR",
          message: `cannot resume ${JSON.stringify(entries[badIndex])}`,
          code: "invalid_resume",
        },
      ];
    const approved =
      entries[0].status === "resolved" && entries[0].payload.approved;
    return [
      started,
      ...text(
        approved
          ? "Approved: the agent continues."
          : "Rejected: the agent was denied.",
      ),
      finished({ type: "success" }),
    ];
  }

  if (/nothing pending/i.test(lastUserText(input.messages)))
    return [
      started,
      ...text("No agents are waiting on an approval."),
      finished({ type: "success" }),
    ];

  return [started, finished({ type: "interrupt", interrupts: [INTERRUPT] })];
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 1_000_000) {
        reject(new Error("body too large"));
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export const server = createServer(async (req, res) => {
  const { pathname } = new URL(req.url ?? "/", "http://localhost");
  if (req.method === "GET" && pathname === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end('{"status":"ok"}');
    return;
  }
  if (req.method !== "POST" || pathname !== "/agui/v1/run") {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end('{"detail":"Not Found"}');
    return;
  }
  let input;
  try {
    input = JSON.parse(await readBody(req));
  } catch {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end('{"detail":"invalid JSON body"}');
    return;
  }
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  // The body ends after RUN_FINISHED / RUN_ERROR, as CAO's run plane does.
  for (const event of runEvents(input ?? {})) res.write(frame(event));
  res.end();
});

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  server.listen(PORT, HOST, () =>
    console.log(
      `CAO AG-UI stub listening on http://${HOST}:${PORT}/agui/v1/run`,
    ),
  );
}
