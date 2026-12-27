import type { ManagedAgentsTransport, NativeEvent, NativeStream } from "../src";

export const FAKE_AGENT_IDS = Object.fromEntries(
  [
    "agentic_chat",
    "tool_based_generative_ui",
    "backend_tool_rendering",
    "human_in_the_loop",
    "shared_state",
  ].map((feature) => [feature, `agent_example_fake_${feature}`]),
);

interface Session {
  id: string;
  feature: string;
  history: NativeEvent[];
  pending: Map<string, string>;
  queue: NativeEvent[];
  wake?: () => void;
}

/** Local unit fixture. Browser tests separately exercise the native HTTP fake. */
export class ExampleTestSession implements ManagedAgentsTransport {
  private sessions = new Map<string, Session>();
  private sequence = 0;
  readonly submittedEvents: NativeEvent[] = [];
  get sessionsCreated() {
    return this.sessions.size;
  }

  private emit(session: Session, event: NativeEvent) {
    const value = {
      id: `evt_${++this.sequence}`,
      created_at: "2026-12-08T00:00:00Z",
      ...event,
    };
    session.history.push(value);
    session.queue.push(value);
    session.wake?.();
    return value;
  }

  private call(
    session: Session,
    name: string,
    input: unknown,
    approval = false,
  ) {
    const call = this.emit(session, {
      type: approval ? "agent.tool_use" : "agent.custom_tool_use",
      name,
      input,
      ...(approval ? { evaluated_permission: "ask" } : {}),
    });
    session.pending.set(call.id!, name);
    this.emit(session, {
      type: "session.status_idle",
      stop_reason: { type: "requires_action", event_ids: [call.id] },
    });
  }

  async createSession(body: Record<string, unknown>) {
    const id = `sesn_${this.sessions.size + 1}`;
    const agent = body.agent as { id: string };
    const feature = Object.entries(FAKE_AGENT_IDS).find(
      ([, value]) => value === agent.id,
    )![0];
    this.sessions.set(id, {
      id,
      feature,
      history: [],
      pending: new Map(),
      queue: [],
    });
    return { id, status: "idle" };
  }
  async getSession(id: string) {
    return { id, status: "idle" };
  }
  async listEvents(id: string) {
    return { data: structuredClone(this.sessions.get(id)!.history) };
  }
  async openEvents(
    id: string,
    options: { signal: AbortSignal },
  ): Promise<NativeStream> {
    const session = this.sessions.get(id)!;
    let closed = false;
    session.queue = [];
    const abort = () => session.wake?.();
    options.signal.addEventListener("abort", abort);
    return {
      ready: Promise.resolve(),
      events: (async function* () {
        while (!closed && !options.signal.aborted) {
          const event = session.queue.shift();
          if (event) yield event;
          else
            await new Promise<void>((resolve) => {
              session.wake = resolve;
            });
        }
      })(),
      close: async () => {
        closed = true;
        session.wake?.();
        options.signal.removeEventListener("abort", abort);
      },
    };
  }
  async sendEvents(id: string, events: NativeEvent[]) {
    const session = this.sessions.get(id)!;
    this.submittedEvents.push(...structuredClone(events));
    const receipts = events.map((event) => this.emit(session, event));
    for (const event of events) {
      const text = JSON.stringify(event.content);
      if (event.type === "user.message") {
        this.emit(session, { type: "session.status_running" });
        if (/keep running until i stop/i.test(text)) continue;
        if (session.feature === "human_in_the_loop") {
          this.call(session, "bash", {}, true);
          continue;
        }
        if (session.feature === "backend_tool_rendering") {
          this.call(session, "get_weather", { location: "San Francisco" });
          continue;
        }
        if (session.feature === "shared_state") {
          this.call(session, "ag_ui_read_state", {});
          continue;
        }
        if (/background/i.test(text)) {
          this.call(session, "change_background", { background: "blue" });
          continue;
        }
        const history = JSON.stringify(session.history);
        this.emit(session, {
          type: "agent.message",
          content: [
            {
              type: "text",
              text:
                /what is my name/i.test(text) &&
                /my name is Alex/i.test(history)
                  ? "Your name is Alex."
                  : "Hello.",
            },
          ],
        });
      } else if (event.type === "user.custom_tool_result") {
        const name = session.pending.get(String(event.custom_tool_use_id));
        if (name === "ag_ui_read_state") {
          const { state, revision } = JSON.parse(
            (event.content as { text: string }[])
              .map((part) => part.text)
              .join(""),
          );
          this.call(session, "ag_ui_commit_state", {
            revision,
            state: {
              ...state,
              recipe: { ...state.recipe, title: "BytePlus Garden Pasta" },
            },
          });
          continue;
        }
      } else if (event.type === "user.tool_confirmation") {
        this.emit(session, {
          type: "agent.message",
          content: [{ type: "text", text: "No command was executed." }],
        });
      }
      this.emit(session, {
        type: "session.status_idle",
        stop_reason: { type: "end_turn" },
      });
    }
    return receipts;
  }
}
