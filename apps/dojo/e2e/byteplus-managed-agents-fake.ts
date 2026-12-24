import type { IncomingMessage, ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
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
const customToolSchema = z.object({
  type: z.literal("custom"),
  name: z.string().min(1),
  description: z.string().min(1),
  input_schema: z.record(z.unknown()),
}).passthrough();
const toolsSchema = z.array(
  z.union([
    builtinToolsetSchema,
    customToolSchema,
  ]),
);
const identifierSchema = z.string().min(1);
const contentSchema = z.array(
  z.object({ type: z.literal("text"), text: z.string() }).strict(),
).min(1);
const userEventSchema = z.discriminatedUnion("type", [
  z.object({
    id: identifierSchema, type: z.literal("user.message"), content: contentSchema,
  }).strict(),
  z.object({
    id: identifierSchema, type: z.literal("user.custom_tool_result"),
    custom_tool_use_id: identifierSchema, content: contentSchema,
    is_error: z.boolean().optional(),
  }).strict(),
  z.object({
    id: identifierSchema, type: z.literal("user.tool_confirmation"),
    tool_use_id: identifierSchema, result: z.enum(["allow", "deny"]),
    deny_message: z.string().optional(),
  }).strict(),
  z.object({ id: identifierSchema, type: z.literal("user.interrupt") }).strict(),
]);
type UserEvent = z.infer<typeof userEventSchema>;
const stateResultSchema = z.object({
  state: z.object({ recipe: z.record(z.unknown()) }).passthrough(),
  revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});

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
  customTools: Map<string, z.infer<typeof customToolSchema>>;
  status: string;
  history: NativeEvent[];
  streams: Set<ServerResponse>;
  userTexts: string[];
  pending: Map<string, {
    name: string;
    resultType: "user.custom_tool_result" | "user.tool_confirmation";
  }>;
  results: Map<string, UserEvent>;
  receipts: Map<string, { input: UserEvent; receipt: NativeEvent }>;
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
 * Demo-only: accepts one text event per POST, not the provider's batch API.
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
    if (!approval && !session.customTools.has(name))
      throw new Error("Fixture requested an unregistered custom tool");
    const event = this.event(
      session,
      approval ? "agent.tool_use" : "agent.custom_tool_use",
      {
        name,
        input,
        ...(approval ? { evaluated_permission: "ask" } : {}),
      },
    );
    session.pending.set(event.id, {
      name,
      resultType: approval ? "user.tool_confirmation" : "user.custom_tool_result",
    });
    this.idle(session, [event.id]);
  }

  private answer(session: Session, event: UserEvent) {
    if (event.type === "user.interrupt") {
      session.pending.clear();
      this.idle(session);
      return;
    }
    this.event(session, "session.status_running");
    if (event.type === "user.message") {
      const text = event.content.map((part) => part.text).join("\n");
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
      const callId = event.type === "user.custom_tool_result"
        ? event.custom_tool_use_id : event.tool_use_id;
      const name = session.pending.get(callId)?.name;
      session.pending.delete(callId);
      if (event.type === "user.custom_tool_result" && event.is_error) {
        this.message(session, "The application tool failed.");
        this.idle(session);
        return;
      }
      if (name === "ag_ui_read_state" && event.type === "user.custom_tool_result") {
        const { state, revision } = stateResultSchema.parse(
          JSON.parse(event.content.map((part) => part.text).join("")),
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
    if (pathname !== BYTEPLUS_FAKE_PREFIX &&
        !pathname.startsWith(`${BYTEPLUS_FAKE_PREFIX}/`)) return false;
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
      const parsed = z.object({
        agent: z.object({
          type: z.literal("agent_with_overrides"),
          id: identifierSchema,
          tools: z.unknown(),
        }),
        environment_id: identifierSchema,
      }).safeParse(body);
      if (!parsed.success)
        return reply(400, { error: "Invalid fake session" });
      const { agent } = parsed.data;
      const feature = Object.entries(BYTEPLUS_FAKE_AGENT_IDS).find(
        ([, id]) => id === agent?.id,
      )?.[0];
      if (!feature)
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
      const customTools = tools.data.filter((tool) => tool.type === "custom");
      if (new Set(customTools.map((tool) => tool.name)).size !== customTools.length)
        return reply(400, { error: "Duplicate fake custom tool" });
      const session: Session = {
        id: `sesn_byteplus_fake_${this.sessions.size + 1}`,
        feature,
        builtinTools: builtinTools[0]!,
        customTools: new Map(customTools.map((tool) => [tool.name, tool])),
        status: "idle",
        history: [],
        streams: new Set(),
        userTexts: [],
        pending: new Map(),
        results: new Map(),
        receipts: new Map(),
      };
      this.sessions.set(session.id, session);
      return reply(200, { id: session.id, status: session.status });
    }
    const match = /^\/([^/]+)(\/events(?:\/stream)?)?$/.exec(suffix);
    let session: Session | undefined;
    try {
      session = match ? this.sessions.get(decodeURIComponent(match[1]!)) : undefined;
    } catch {
      return reply(400, { error: "Invalid session path" });
    }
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
    if (req.method === "POST" && match?.[2] === "/events") {
      // The demo fixtures produce one pending action at a time. Reject whole
      // batches before mutation rather than simulating provider batch semantics.
      if (!Array.isArray(body.events) || body.events.length !== 1)
        return reply(400, { error: "Fake requires exactly one event per POST" });
      const parsed = userEventSchema.safeParse(body.events[0]);
      if (!parsed.success) return reply(400, { error: "Invalid event" });
      const event = parsed.data;
      const known = session.receipts.get(event.id);
      if (known) {
        if (!isDeepStrictEqual(known.input, event))
          return reply(409, { error: "Changed event" });
        return reply(200, { data: [known.receipt] });
      }
      if (session.status === "terminated")
        return reply(409, { error: "Fake session terminated" });
      if (event.type === "user.message" &&
          (session.pending.size > 0 || session.status === "running"))
        return reply(409, {
          error: "Resolve pending actions and wait for end_turn before a new prompt",
        });
      let callId: string | undefined;
      if (event.type === "user.custom_tool_result" || event.type === "user.tool_confirmation") {
        callId = event.type === "user.custom_tool_result"
          ? event.custom_tool_use_id : event.tool_use_id;
        if (session.results.has(callId))
          return reply(409, { error: "Changed result ID" });
        const pending = session.pending.get(callId);
        if (!pending) return reply(400, { error: "Unknown pending call" });
        if (pending.resultType !== event.type)
          return reply(400, { error: "Wrong pending result kind" });
        if (pending.name === "ag_ui_read_state" &&
            event.type === "user.custom_tool_result" && !event.is_error) {
          try {
            stateResultSchema.parse(JSON.parse(event.content.map((part) => part.text).join("")));
          } catch {
            return reply(400, { error: "Invalid fake state result" });
          }
        }
      }
      if (callId) session.results.set(callId, event);
      this.submittedEvents.push(structuredClone(event));
      const receipt = this.event(session, event.type, event);
      session.receipts.set(event.id, { input: event, receipt });
      reply(200, { data: [receipt] });
      queueMicrotask(() => {
        try {
          this.answer(session, event);
        } catch {
          // Never leak fixture contents or leave a deferred exception unhandled.
          session.pending.clear();
          session.status = "terminated";
          this.event(session, "session.error", {
            error: { message: "BytePlus demo fixture failed" },
          });
          this.event(session, "session.status_terminated");
        }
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
