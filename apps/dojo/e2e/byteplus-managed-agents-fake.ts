import type { IncomingMessage, ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const builtinConfigSchema = z
  .object({
    enabled: z.boolean(),
    permission_policy: z.object({ type: z.literal("always_ask") }).strict(),
  })
  .strict();
const builtinToolsetSchema = z
  .object({
    type: z.literal("agent_toolset_20260916"),
    default_config: builtinConfigSchema.extend({ enabled: z.literal(false) }),
    configs: z
      .array(builtinConfigSchema.extend({ name: z.literal("bash") }))
      .max(1)
      .optional(),
  })
  .strict();
const toolsSchema = z.array(
  z.union([
    builtinToolsetSchema,
    z.object({ type: z.literal("custom") }).passthrough(),
  ]),
);

type NativeEvent = {
  id: string;
  type: string;
  created_at: string;
  [key: string]: unknown;
};
interface Session {
  id: string;
  feature: string;
  builtinTools: z.infer<typeof builtinToolsetSchema>;
  status: string;
  history: NativeEvent[];
  streams: Set<ServerResponse>;
  userTexts: string[];
  pending: Map<string, string>;
  results: Map<string, NativeEvent>;
}
interface MountTarget {
  mount(
    path: string,
    handler: {
      handleRequest(
        req: IncomingMessage,
        res: ServerResponse,
        pathname: string,
      ): Promise<boolean>;
    },
  ): unknown;
}

export const BYTEPLUS_FAKE_PREFIX = "/byteplus/api/v3/sessions";
export const BYTEPLUS_FAKE_AGENT_IDS = Object.fromEntries(
  [
    "agentic_chat",
    "tool_based_generative_ui",
    "backend_tool_rendering",
    "human_in_the_loop",
    "shared_state",
  ].map((feature) => [feature, `agent_byteplus_fake_${feature}`]),
);

/**
 * Native Session HTTP fake, not a model-completion fake. Runs the real REST/SSE
 * transport without a BytePlus account, credentials, sandbox or billable call.
 */
export class BytePlusManagedAgentsFake {
  private sessions = new Map<string, Session>();
  private sequence = 0;
  readonly submittedEvents: Record<string, unknown>[] = [];
  get sessionsCreated() {
    return this.sessions.size;
  }

  private event(
    session: Session,
    type: string,
    fields: Record<string, unknown> = {},
  ): NativeEvent {
    const sequence = ++this.sequence;
    const event = {
      id: `evt_byteplus_${sequence}`,
      type,
      created_at: new Date(Date.UTC(2026, 11, 8) + sequence).toISOString(),
      ...fields,
    };
    session.history.push(event);
    if (type === "session.status_running") session.status = "running";
    if (type === "session.status_idle") session.status = "idle";
    for (const stream of session.streams)
      stream.write(`data: ${JSON.stringify(event)}\n\n`);
    return event;
  }

  private idle(session: Session, eventIds?: string[]) {
    this.event(session, "session.status_idle", {
      stop_reason: eventIds
        ? { type: "requires_action", event_ids: eventIds }
        : { type: "end_turn" },
    });
  }

  private message(session: Session, text: string) {
    this.event(session, "agent.message", { content: [{ type: "text", text }] });
  }

  private call(
    session: Session,
    name: string,
    input: unknown,
    approval = false,
  ) {
    const event = this.event(
      session,
      approval ? "agent.tool_use" : "agent.custom_tool_use",
      {
        name,
        input,
        ...(approval ? { evaluated_permission: "ask" } : {}),
      },
    );
    session.pending.set(event.id, name);
    this.idle(session, [event.id]);
  }

  private answer(session: Session, event: NativeEvent) {
    if (event.type === "user.interrupt") {
      session.pending.clear();
      this.idle(session);
      return;
    }
    this.event(session, "session.status_running");
    if (event.type === "user.message") {
      const content = event.content as { text?: string }[];
      const text = content.map((part) => part.text ?? "").join("\n");
      session.userTexts.push(text);
      if (/keep running until i stop/i.test(text)) {
        this.message(session, "Running until you explicitly stop.");
        return;
      }
      switch (session.feature) {
        case "backend_tool_rendering":
          this.call(session, "get_weather", { location: "San Francisco" });
          return;
        case "tool_based_generative_ui": {
          const fixtures = JSON.parse(
            readFileSync(
              fileURLToPath(
                new URL(
                  "./fixtures/openai/tool-based-gen-ui.json",
                  import.meta.url,
                ),
              ),
              "utf8",
            ),
          ) as {
            fixtures: {
              match: { userMessage: string };
              response: { toolCalls: { arguments: string }[] };
            }[];
          };
          const fixture =
            fixtures.fixtures.find((item) =>
              text.toLowerCase().includes(item.match.userMessage.toLowerCase()),
            ) ?? fixtures.fixtures[0]!;
          this.call(
            session,
            "generate_haiku",
            JSON.parse(fixture.response.toolCalls[0]!.arguments),
          );
          return;
        }
        case "human_in_the_loop": {
          const bash =
            session.builtinTools.configs?.find(
              (config) => config.name === "bash",
            ) ?? session.builtinTools.default_config;
          if (!bash.enabled) {
            this.message(session, "Bash is disabled. No command was executed.");
            this.idle(session);
            return;
          }
          if (bash.permission_policy.type === "always_ask")
            this.call(
              session,
              "bash",
              { command: "printf AGUI_APPROVAL_PROBE" },
              true,
            );
          return;
        }
        case "shared_state":
          this.call(session, "ag_ui_read_state", {});
          return;
        default:
          if (/background/i.test(text)) {
            this.call(session, "change_background", { background: "blue" });
            return;
          }
          if (/what is my name/i.test(text)) {
            const name = session.userTexts
              .join("\n")
              .match(/my name is ([a-z]+)/i)?.[1];
            this.message(
              session,
              name
                ? `Your name is ${name}.`
                : "You have not told me your name.",
            );
          } else {
            this.message(session, "Hello from BytePlus Managed Agents.");
          }
      }
    } else {
      const callId = String(event.custom_tool_use_id ?? event.tool_use_id);
      const name = session.pending.get(callId);
      session.pending.delete(callId);
      if (name === "ag_ui_read_state") {
        const content = event.content as { text: string }[];
        const { state, revision } = JSON.parse(
          content.map((part) => part.text).join(""),
        );
        this.call(session, "ag_ui_commit_state", {
          revision,
          state: {
            ...state,
            recipe: { ...state.recipe, title: "BytePlus Garden Pasta" },
          },
        });
        return;
      }
      if (event.type === "user.tool_confirmation") {
        this.event(session, "agent.tool_result", {
          tool_use_id: callId,
          content: [
            {
              type: "text",
              text:
                event.result === "allow"
                  ? "AGUI_APPROVAL_PROBE"
                  : "Permission denied by user",
            },
          ],
        });
        this.message(
          session,
          event.result === "allow"
            ? "The explicitly approved command finished."
            : "Permission denied. No command was executed.",
        );
      } else {
        this.message(
          session,
          name === "get_weather"
            ? "Example weather is sunny, 21 Celsius."
            : name === "ag_ui_commit_state"
              ? "The recipe state was committed."
              : "Frontend result accepted.",
        );
      }
    }
    this.idle(session);
  }

  async handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
  ): Promise<boolean> {
    if (!pathname.startsWith(BYTEPLUS_FAKE_PREFIX)) return false;
    const suffix = pathname.slice(BYTEPLUS_FAKE_PREFIX.length);
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
      return true;
    };
    let body: Record<string, unknown> = {};
    if (req.method === "POST") {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        const bytes = Buffer.from(chunk);
        size += bytes.length;
        if (size > 1024 * 1024) return reply(413, { error: "Fake body limit" });
        chunks.push(bytes);
      }
      try {
        const value: unknown = JSON.parse(
          Buffer.concat(chunks).toString("utf8"),
        );
        if (!value || typeof value !== "object" || Array.isArray(value))
          return reply(400, { error: "Invalid JSON object" });
        body = value as Record<string, unknown>;
      } catch {
        return reply(400, { error: "Invalid JSON" });
      }
    }
    if (req.method === "POST" && !suffix) {
      const agent = body.agent as {
        type?: string;
        id?: string;
        tools?: unknown;
      };
      const feature = Object.entries(BYTEPLUS_FAKE_AGENT_IDS).find(
        ([, id]) => id === agent?.id,
      )?.[0];
      if (
        !feature ||
        agent.type !== "agent_with_overrides" ||
        !body.environment_id
      )
        return reply(400, { error: "Invalid fake session" });
      // Inherited tools, automatic permissions and other built-ins cannot be
      // modeled by this fake. Reject them instead of fabricating approval.
      const tools = toolsSchema.safeParse(agent.tools);
      if (!tools.success)
        return reply(400, { error: "Unsupported fake tool policy" });
      const builtinTools = tools.data.filter(
        (tool) => tool.type === "agent_toolset_20260916",
      );
      if (builtinTools.length !== 1)
        return reply(400, { error: "Unsupported fake tool policy" });
      const session: Session = {
        id: `sesn_byteplus_fake_${this.sessions.size + 1}`,
        feature,
        builtinTools: builtinTools[0]!,
        status: "idle",
        history: [],
        streams: new Set(),
        userTexts: [],
        pending: new Map(),
        results: new Map(),
      };
      this.sessions.set(session.id, session);
      return reply(200, { id: session.id, status: session.status });
    }
    const match = /^\/([^/]+)(\/events(?:\/stream)?)?$/.exec(suffix);
    const session = match
      ? this.sessions.get(decodeURIComponent(match[1]!))
      : undefined;
    if (!session) return reply(404, { error: "Session not found" });
    if (req.method === "GET" && !match?.[2])
      return reply(200, { id: session.id, status: session.status });
    if (req.method === "GET" && match?.[2] === "/events/stream") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
      });
      // Native readiness is a comment, and native events need no event: field.
      res.write(": ready\n\n");
      session.streams.add(res);
      res.once("close", () => session.streams.delete(res));
      return true;
    }
    if (req.method === "GET" && match?.[2] === "/events") {
      const query = new URL(req.url ?? "/", "http://fake.invalid").searchParams;
      const events = session.history.filter(
        (event) =>
          !query.get("created_at[gte]") ||
          event.created_at >= query.get("created_at[gte]")!,
      );
      const offset = Number(query.get("page") ?? 0);
      if (!Number.isInteger(offset) || offset < 0)
        return reply(400, { error: "Invalid page" });
      // Small pages exercise real adapter backfill, including inclusive windows.
      return reply(200, {
        data: events.slice(offset, offset + 3),
        ...(offset + 3 < events.length
          ? { next_page: String(offset + 3) }
          : {}),
      });
    }
    if (
      req.method === "POST" &&
      match?.[2] === "/events" &&
      Array.isArray(body.events) &&
      body.events.length
    ) {
      const events = body.events as NativeEvent[];
      for (const event of events) {
        if (
          !event.id ||
          ![
            "user.message",
            "user.custom_tool_result",
            "user.tool_confirmation",
            "user.interrupt",
          ].includes(event.type)
        ) {
          return reply(400, { error: "Invalid event" });
        }
        if (
          event.type === "user.message" &&
          !session.history.some((item) => item.id === event.id) &&
          (session.pending.size > 0 || session.status === "running")
        ) {
          return reply(409, {
            error: "Resolve pending actions and wait for end_turn before a new prompt",
          });
        }
        if (
          event.type === "user.custom_tool_result" ||
          event.type === "user.tool_confirmation"
        ) {
          const callId = String(event.custom_tool_use_id ?? event.tool_use_id);
          const prior = session.results.get(callId);
          if (prior) {
            if (
              JSON.stringify(prior.content ?? prior.result) !==
              JSON.stringify(event.content ?? event.result)
            )
              return reply(400, { error: "Changed result" });
            if (prior.id !== event.id)
              return reply(409, { error: "Changed result ID" });
          } else if (!session.pending.has(callId))
            return reply(400, { error: "Unknown pending call" });
        }
      }
      const fresh = events.filter(
        (event) => !session.history.some((item) => item.id === event.id),
      );
      const receipts = events.map((event) => {
        const known = session.history.find((item) => item.id === event.id);
        if (known) return known;
        if (event.custom_tool_use_id || event.tool_use_id)
          session.results.set(
            String(event.custom_tool_use_id ?? event.tool_use_id),
            event,
          );
        this.submittedEvents.push(structuredClone(event));
        return this.event(session, event.type, event);
      });
      reply(200, { data: receipts });
      queueMicrotask(() => {
        for (const event of fresh) this.answer(session, event);
      });
      return true;
    }
    return reply(404, { error: "Unsupported fake operation" });
  }
}

export function registerBytePlusManagedAgentsFake(
  target: MountTarget,
): BytePlusManagedAgentsFake {
  const fake = new BytePlusManagedAgentsFake();
  target.mount(BYTEPLUS_FAKE_PREFIX, {
    handleRequest: (req, res, subPath) => fake.handleRequest(
      req, res, `${BYTEPLUS_FAKE_PREFIX}${subPath === "/" ? "" : subPath}`,
    ),
  });
  return fake;
}
