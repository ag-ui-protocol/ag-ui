import { createHash, randomUUID } from "node:crypto";
import {
  Middleware,
  RunAgentInput,
  AbstractAgent,
  BaseEvent,
  EventType,
  Message,
  ToolCall,
  ActivityDeltaEvent,
  ActivitySnapshotEvent,
  ToolCallResultEvent,
  RunFinishedEvent,
  RunStartedEvent,
  ToolCallStartEvent,
  ToolCallArgsEvent,
  MessagesSnapshotEvent,
  TextMessageStartEvent,
  TextMessageContentEvent,
  TextMessageEndEvent,
  Tool,
  contentToText,
} from "@ag-ui/client";
import { Observable, Subscription } from "rxjs";

import { A2UIMiddlewareConfig, A2UIForwardedProps } from "./types";
import {
  renderA2UITool,
  RENDER_A2UI_TOOL_NAME,
  RENDER_A2UI_TOOL_GUIDELINES,
  LOG_A2UI_EVENT_TOOL_NAME,
} from "./tools";
import {
  getOperationSurfaceId,
  isRecord,
  tryParseA2UIOperations,
  A2UI_OPERATIONS_KEY,
  extractCompleteItemsWithStatus,
  extractCompleteObject,
  extractDataArrayItems,
  extractStringField,
} from "./schema";
import {
  validateA2UIComponents,
  MAX_A2UI_ATTEMPTS,
  type A2UIValidateHook,
  type A2UIValidationCatalog,
  type A2UIValidationError,
} from "@ag-ui/a2ui-toolkit";
import {
  basicCatalogId,
  catalogProtocolVersion,
  detectProtocolMarkers,
  protocolMismatchErrors,
  type A2UIProtocolVersion,
} from "./protocol";
import {
  mergeSurfaceOperations,
  readPaintedActivity,
  sameOperations,
  type A2UIOperationRecord,
  type PaintedActivity,
} from "./activity-snapshots";

// The run-correlated name is a reserved transport marker, independent of IDs,
// roles rewritten by adapters, content encoding, and optional provider artifacts.
// Initial caller assistant/tool history stays public; adapters must clear this
// name when constructing independent public outputs rather than echoing context.
const USER_ACTION_CONTEXT_NAME_PREFIX = "a2ui_action_context_";
const USER_ACTION_CONTEXT_NAME = /^a2ui_action_context_[A-Za-z0-9_-]{43}$/;
const USER_ACTION_CONTEXT_PREFIX = "A2UI user action:\n";

function isUserActionContextName(name: unknown): boolean {
  return typeof name === "string" && USER_ACTION_CONTEXT_NAME.test(name);
}

/**
 * Detect a structured hard-failure envelope produced by the toolkit's recovery
 * loop when it exhausts its retries, so the middleware can surface a (client-
 * rendered) failure instead of silently dropping it.
 */
function tryParseRecoveryFailure(
  content: unknown,
): { error: string; attempts: unknown } | null {
  if (typeof content !== "string") return null;
  try {
    const parsed = JSON.parse(content);
    if (
      parsed &&
      typeof parsed === "object" &&
      (parsed as any).code === "a2ui_recovery_exhausted"
    ) {
      return {
        error: String((parsed as any).error ?? "A2UI generation failed"),
        attempts: (parsed as any).attempts ?? [],
      };
    }
  } catch {
    // not JSON — nothing to surface
  }
  return null;
}

// Re-exports
export * from "./types";
export * from "./tools";
export * from "./schema";
export {
  A2UI_PROTOCOL_V0_9,
  A2UI_PROTOCOL_V1_0,
  catalogProtocolVersion,
  normalizeProtocolVersion,
  type A2UIProtocolVersion,
} from "./protocol";

/**
 * Activity type for A2UI surface events
 */
export const A2UIActivityType = "a2ui-surface";

/**
 * Context description used to identify the A2UI component schema in RunAgentInput.context.
 * The LangGraph connector uses this to extract the schema from context and inject it
 * into the agent's key/value state instead of the system prompt.
 */
export const A2UI_SCHEMA_CONTEXT_DESCRIPTION =
  "A2UI Component Schema — available components for generating UI surfaces. Use these component names and properties when creating A2UI operations.";

/**
 * Read the catalog id the frontend registered, from the A2UI schema context
 * entry it ships on every run.
 *
 * The renderer sends `{ description: A2UI_SCHEMA_CONTEXT_DESCRIPTION, value:
 * JSON.stringify({ catalogId, components }) }` as agent context (so the model
 * knows the available components). The `catalogId` in that payload is, by
 * construction, the id of the catalog the renderer actually registered — so a
 * `createSurface` stamped with it provably resolves on the client.
 *
 * Used as the catalog fallback when the host did NOT configure an explicit
 * `defaultCatalogId`, so a zero-config app whose only catalog declaration is the
 * frontend `<CopilotKit a2ui={{ catalog }}>` never hits "Catalog not found".
 *
 * Returns undefined when the entry is absent or unparseable (the caller then
 * falls back to the streamed/basic catalog as before).
 */
function extractFrontendCatalogId(input: RunAgentInput): string | undefined {
  const entry = (input.context || []).find(
    (c) => c.description === A2UI_SCHEMA_CONTEXT_DESCRIPTION,
  );
  if (!entry || typeof entry.value !== "string") return undefined;
  try {
    const parsed = JSON.parse(entry.value);
    const id = (parsed as { catalogId?: unknown } | null)?.catalogId;
    return typeof id === "string" && id.length > 0 ? id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Extract EventWithState type from Middleware.runNextWithState return type
 */
type ExtractObservableType<T> = T extends Observable<infer U> ? U : never;
type RunNextWithStateReturn = ReturnType<Middleware["runNextWithState"]>;
type EventWithState = ExtractObservableType<RunNextWithStateReturn>;

/**
 * Derive the repeated-data array key from a component set.
 *
 * A2UI "list" surfaces repeat one template component over an array in the data
 * model via structural children: `children: { componentId, path: "/items" }`.
 * The data key is that path with its leading slash stripped (e.g. "items").
 *
 * Returns the first such key found, or null when no structural repeat exists
 * (e.g. a form or static composition), in which case the caller falls back to
 * a sensible default and/or the final whole-object data emit.
 */
function deriveRepeatedDataKey(
  components: Array<Record<string, unknown>>,
): string | null {
  for (const comp of components) {
    const children = (comp as any)?.children;
    if (
      children &&
      typeof children === "object" &&
      !Array.isArray(children) &&
      typeof children.path === "string" &&
      children.path.length > 0
    ) {
      return children.path.replace(/^\//, "");
    }
  }
  return null;
}

/**
 * A2UI Middleware - Enables AG-UI agents to render A2UI surfaces
 * and handles bidirectional communication of user actions.
 */
export class A2UIMiddleware extends Middleware {
  private config: A2UIMiddlewareConfig;

  constructor(config: A2UIMiddlewareConfig = {}) {
    super();
    this.config = config;
  }

  /**
   * The run's catalog: the inline catalog (component name → JSON Schema with
   * `required`) for semantic validation, and the protocol it declares.
   *
   * A configured non-empty `schema` is the catalog (injectSchemaContext has
   * replaced the frontend entry with it); otherwise the frontend's schema
   * context entry is parsed once for both answers. The legacy array form or no
   * schema yields no validation catalog (structural-only validation) and the
   * v0.9 default.
   */
  private resolveCatalog(input: RunAgentInput): {
    validation: A2UIValidationCatalog | undefined;
    protocolVersion: A2UIProtocolVersion;
  } {
    const configured = this.config.schema;
    const configuredIsCatalog =
      !!configured &&
      (Array.isArray(configured)
        ? configured.length > 0
        : Object.keys(configured.components ?? {}).length > 0);
    let schema: unknown = configuredIsCatalog ? configured : undefined;
    if (!configuredIsCatalog) {
      const context = (input.context ?? []).find(
        (entry) => entry.description === A2UI_SCHEMA_CONTEXT_DESCRIPTION,
      );
      if (context) {
        try {
          schema = JSON.parse(context.value);
        } catch {
          /* No usable inline catalog. */
        }
      }
    }
    const inline = isRecord(schema) ? schema : undefined;
    const components = inline?.components;
    const validation =
      isRecord(components) && Object.keys(components).length > 0
        ? { components: components as A2UIValidationCatalog["components"] }
        : undefined;
    return { validation, protocolVersion: catalogProtocolVersion(inline) };
  }

  /**
   * Build a pre-paint lifecycle snapshot for the `a2ui-surface` activity (OSS-162).
   *
   * The WHOLE generative-UI lifecycle rides ONE stable messageId
   * (`a2ui-surface-${key}`, key = outer call): `status: "building" | "retrying" |
   * "failed"` pre-paint, then `a2ui_operations` on paint. Because every state
   * `replace`s the same messageId, the painted surface supersedes the skeleton in
   * place — no separate "resolved" signal, and never more than one loader.
   *
   * The lifecycle metadata lives on the AG-UI activity-content WRAPPER, never
   * inside an A2UI envelope (the `a2ui_operations` elements stay strictly
   * `{ version, <one op> }`, per the v0.9 envelope spec).
   *
   * `debugExposure` is stamped from server config so the client renderer honors
   * it; applies to all wrapped agents (Python + TS) since this middleware is the
   * single emitter.
   */
  private buildLifecycleActivity(
    key: string,
    content: Record<string, unknown>,
  ): ActivitySnapshotEvent {
    const debugExposure = this.config.recovery?.debugExposure;
    return {
      type: EventType.ACTIVITY_SNAPSHOT,
      messageId: `a2ui-surface-${key}`,
      activityType: A2UIActivityType,
      content: debugExposure ? { ...content, debugExposure } : content,
      replace: true,
    };
  }

  /**
   * Main middleware run method
   */
  run(input: RunAgentInput, next: AbstractAgent): Observable<BaseEvent> {
    // Capture the frontend-registered catalog id BEFORE injectSchemaContext may
    // replace the frontend schema entry with a server-side one — we want the id
    // of the catalog the renderer actually registered, used as the zero-config
    // catalog fallback when no `defaultCatalogId` is configured (see
    // extractFrontendCatalogId and the catalogId resolution in processStream).
    const frontendCatalogId = extractFrontendCatalogId(input);

    // Process user action from forwardedProps as user input
    const recovery = this.recoverUnansweredCalls(input);
    const enhancedInput = this.processUserAction(recovery.input);

    // Inject A2UI component schema as context so agents know what components are available
    const withSchema = this.injectSchemaContext(enhancedInput);
    const catalog = this.resolveCatalog(withSchema);

    // Conditionally inject the render_a2ui tool and its usage guidelines,
    // written for the protocol the catalog declares.
    const finalInput = this.config.injectA2UITool
      ? this.injectToolGuidelines(
          this.injectToolAndFlag(withSchema, catalog.protocolVersion),
          catalog.protocolVersion,
        )
      : withSchema;

    return new Observable((subscriber) => {
      // First observation fixes ownership for this subscription. Later optional
      // fields cannot publish private context or hide a proven public message.
      const visibility = new Map<string, "public" | "private">();
      const projectMessages = (
        messages: Message[],
        initialInput = false,
      ): Message[] => {
        for (const message of messages) {
          if (!visibility.has(message.id)) {
            visibility.set(
              message.id,
              isUserActionContextName(
                "name" in message ? message.name : undefined,
              ) &&
                (!initialInput || message.role === "user")
                ? "private"
                : "public",
            );
          }
        }
        return messages.filter(
          (message) => visibility.get(message.id) !== "private",
        );
      };
      projectMessages(finalInput.messages, true);

      // Keep the model's complete context inside private stream bookkeeping.
      // Project only the two canonical history-bearing events the SDK applies.
      const stream = this.processStream(
        this.runNextWithState(finalInput, next),
        frontendCatalogId,
        catalog.validation,
        catalog.protocolVersion,
        { input: finalInput, next, rounds: 0 },
      );
      return stream.subscribe({
        next: (event) => {
          let outwardEvent = event;
          if (event.type === EventType.MESSAGES_SNAPSHOT) {
            const snapshot = event as MessagesSnapshotEvent;
            outwardEvent = {
              ...snapshot,
              messages: projectMessages(snapshot.messages),
            } as MessagesSnapshotEvent;
          } else if (event.type === EventType.RUN_STARTED) {
            const started = event as RunStartedEvent;
            if (started.input?.messages) {
              outwardEvent = {
                ...started,
                input: {
                  ...started.input,
                  messages: projectMessages(started.input.messages),
                },
              } as RunStartedEvent;
            }
          } else if (
            event.type === EventType.TEXT_MESSAGE_START ||
            event.type === EventType.TEXT_MESSAGE_CONTENT ||
            event.type === EventType.TEXT_MESSAGE_END
          ) {
            const text = event as
              | TextMessageStartEvent
              | TextMessageContentEvent
              | TextMessageEndEvent;
            if (
              event.type === EventType.TEXT_MESSAGE_START &&
              !visibility.has(text.messageId)
            ) {
              const start = text as TextMessageStartEvent;
              visibility.set(
                start.messageId,
                isUserActionContextName(start.name) ? "private" : "public",
              );
            }
            if (visibility.get(text.messageId) === "private") {
              return;
            }
          }
          subscriber.next(outwardEvent);
          if (event.type === EventType.RUN_STARTED) {
            for (const result of recovery.results) {
              subscriber.next(result);
              subscriber.next(
                this.buildLifecycleActivity(result.toolCallId, {
                  status: "failed",
                  error:
                    "The previous interface did not finish. Please try again.",
                }),
              );
            }
          }
        },
        error: (error) => subscriber.error(error),
        complete: () => subscriber.complete(),
      });
    });
  }

  /**
   * Inject the A2UI component schema into RunAgentInput.context.
   * This makes the schema available to agents as a context entry,
   * similar to how useAgentContext propagates application context.
   *
   * If the frontend already provided a schema context entry (via includeSchema),
   * the server-side schema replaces it.
   */
  private injectSchemaContext(input: RunAgentInput): RunAgentInput {
    if (!this.config.schema) {
      return input;
    }
    // Empty check: array → length, inline catalog → no components
    const isEmpty = Array.isArray(this.config.schema)
      ? this.config.schema.length === 0
      : Object.keys(this.config.schema.components ?? {}).length === 0;
    if (isEmpty) {
      return input;
    }

    const schemaContext = {
      description: A2UI_SCHEMA_CONTEXT_DESCRIPTION,
      value: JSON.stringify(this.config.schema),
    };

    // Replace any existing entry with the same description (e.g. from the frontend)
    const filtered = (input.context || []).filter(
      (c) => c.description !== A2UI_SCHEMA_CONTEXT_DESCRIPTION,
    );

    return {
      ...input,
      context: [...filtered, schemaContext],
    };
  }

  /**
   * Append UI actions as user input, preserving the model's original tool history.
   */
  private processUserAction(input: RunAgentInput): RunAgentInput {
    const forwardedProps = input.forwardedProps as
      | A2UIForwardedProps
      | undefined;
    const userAction = forwardedProps?.a2uiAction?.userAction;

    if (!userAction) {
      return input;
    }

    // A retry keeps its identity; a separate click gets a new run ID even when
    // its payload is identical. Hashing also bounds the resulting message ID.
    const actionHash = createHash("sha256").update(input.runId).digest();
    const messageId = `a2ui-action-user-${actionHash.toString("hex")}`;
    // 20-character prefix + 43-character unpadded digest fits provider names.
    const contextName = `${USER_ACTION_CONTEXT_NAME_PREFIX}${actionHash.toString("base64url")}`;
    const messages = input.messages || [];
    if (
      messages.some(
        (message) =>
          message.role === "user" &&
          (message.id === messageId || message.name === contextName),
      )
    ) {
      return input;
    }

    return {
      ...input,
      messages: [
        ...messages,
        {
          id: messageId,
          role: "user",
          name: contextName,
          content: `${USER_ACTION_CONTEXT_PREFIX}${JSON.stringify(userAction)}`,
        },
      ],
    };
  }

  /**
   * Inject the A2UI rendering tool + the "injectA2UITool" flag into the input.
   * Uses the configured name from `injectA2UITool` (string) or defaults to "render_a2ui".
   * Always replaces the tool if it already exists to ensure the correct parameter schema.
   */
  private injectToolAndFlag(
    input: RunAgentInput,
    protocolVersion: A2UIProtocolVersion,
  ): RunAgentInput {
    const toolName =
      typeof this.config.injectA2UITool === "string"
        ? this.config.injectA2UITool
        : RENDER_A2UI_TOOL_NAME;
    const tool: Tool = { ...renderA2UITool(protocolVersion), name: toolName };
    // Guard against undefined ``input.tools`` — the AG-UI shape allows it.
    const filteredTools = (input.tools ?? []).filter(
      (t) => t.name !== toolName,
    );
    return {
      ...input,
      forwardedProps: {
        ...(input.forwardedProps ?? {}),
        injectA2UITool: this.config.injectA2UITool,
      },
      tools: [...filteredTools, tool],
    };
  }

  /**
   * Inject usage guidelines for the render_a2ui tool as a context entry.
   * Provides the LLM with protocol instructions and a minimal example so it
   * can produce valid A2UI without agent-specific prompting.
   */
  private injectToolGuidelines(
    input: RunAgentInput,
    protocolVersion: A2UIProtocolVersion,
  ): RunAgentInput {
    const toolName =
      typeof this.config.injectA2UITool === "string"
        ? this.config.injectA2UITool
        : RENDER_A2UI_TOOL_NAME;

    const guidelinesDescription = `A2UI render tool usage guide — how to call ${toolName} with valid arguments.`;

    // Remove any existing guidelines entry to avoid duplication
    const filtered = (input.context || []).filter(
      (c) => c.description !== guidelinesDescription,
    );

    return {
      ...input,
      context: [
        ...filtered,
        {
          description: guidelinesDescription,
          value: RENDER_A2UI_TOOL_GUIDELINES(toolName, protocolVersion),
        },
      ],
    };
  }

  /**
   * Process the event stream, holding back RUN_FINISHED to process pending A2UI tool calls.
   * Uses runNextWithState for automatic message tracking.
   */
  private processStream(
    source: Observable<EventWithState>,
    frontendCatalogId: string | undefined,
    catalog: A2UIValidationCatalog | undefined,
    protocolVersion: A2UIProtocolVersion,
    continuation?: {
      input: RunAgentInput;
      next: AbstractAgent;
      rounds: number;
    },
  ): Observable<BaseEvent> {
    const a2uiToolNames = this.getA2UIToolNames();

    return new Observable<BaseEvent>((subscriber) => {
      let heldRunFinished: EventWithState | null = null;
      let errored = false;
      const subscriptions = new Subscription();

      // Streaming tracker for dynamic render_a2ui tool calls.
      //
      // Progressive emission strategy ("components atomic, data incremental"):
      //  1. createSurface rides into the FIRST snapshot together with components
      //     (never on its own — an empty surface makes the renderer try to
      //     resolve a not-yet-present root component and throw).
      //  2. updateComponents is computed ONCE, only after the components array
      //     is fully closed and every component carries a `component` type. It
      //     IS re-included in every subsequent cumulative snapshot for
      //     idempotency (the host filters duplicates by component id), but the
      //     components payload is the same byte-for-byte across snapshots.
      //  3. updateDataModel is emitted INCREMENTALLY: as each item in the
      //     repeated data array (e.g. `data.items`) closes, a new snapshot
      //     carries the items-so-far. Because the repeated card reuses one
      //     already-emitted template component, growing the data array adds no
      //     new component references — so cards paint one-by-one with no throw.
      //
      // Each emitted snapshot is cumulative (createSurface + updateComponents +
      // updateDataModel-so-far) with replace:true, so any single snapshot is
      // self-sufficient even if the frontend coalesces renders.
      const streamingToolCalls = new Map<
        string,
        {
          schema: {
            surfaceId: string;
            catalogId: string;
            components: Array<Record<string, unknown>>;
          } | null;
          args: string;
          outerCallId: string | null; // the outer tool call this streaming inner was started inside (null if direct)
          componentsEmitted: boolean; // updateComponents sent (atomic)
          componentsRejected: boolean; // components closed but failed semantic validation (OSS-162) — never paint
          rejectedErrors?: A2UIValidationError[]; // paint-time validation errors (e.g. from the `validate` hook)
          dataItemsKey: string; // repeated-array key derived from components
          dataItemsCount: number; // number of data items emitted so far
          dataComplete: boolean; // full (closed) data model emitted
        }
      >();

      // OSS-162 generation-lifecycle config (server-side; covers Python + TS).
      const showProgressTokens =
        this.config.recovery?.showProgressTokens !== false; // default true
      const maxAttempts =
        this.config.recovery?.maxAttempts ?? MAX_A2UI_ATTEMPTS;
      const TOKEN_EMIT_STEP = 20; // throttle: re-emit progressTokens per ~20 tokens of growth

      // Per outer-call lifecycle bookkeeping, keyed by `outerCallId ?? toolCallId`
      // (the same key the surface messageId uses, so states swap in place):
      //  - retriedOuterKeys: keys that have entered "retrying" (a prior attempt's
      //    components were rejected) — so the building skeleton becomes the
      //    retrying skeleton and stays there until paint or hard-failure.
      //  - attemptCountByKey: number of render attempts seen (1 per render_a2ui call).
      //  - lastTokenEmitByKey: token count at the last throttled progress emit.
      const retriedOuterKeys = new Set<string>();
      const attemptCountByKey = new Map<string, number>();
      const lastTokenEmitByKey = new Map<string, number>();
      const estimateTokens = (args: string) => Math.round(args.length / 4);

      // Painted ``a2ui-surface`` activities this run, keyed by messageId: the
      // operations each one currently shows plus the wrapper keys around them.
      // Covers paints this middleware streamed AND paints the wrapped agent
      // emitted itself (the ADK Express path paints its own complete activity
      // before returning the canonical envelope as the tool result). A final
      // envelope (TOOL_CALL_RESULT carrying ``a2ui_operations``) is resolved
      // against this map: identical content is a redundant re-paint and is
      // dropped; different content is folded onto the retained creation so the
      // activity stays independently replayable. A lifecycle state or delta on
      // the same messageId supersedes the paint and clears the entry.
      const paintedActivities = new Map<string, PaintedActivity>();
      // surfaceId → messageId of the streaming paint that owns it this run.
      // The final envelope can arrive under a different call id than the
      // streamed render (``injectA2UITool`` makes ``generate_a2ui`` an A2UI tool
      // name, so the inner render never links to it); the owner lookup still
      // routes that envelope to the painted activity instead of a second anchor.
      const streamedSurfaceOwners = new Map<string, string>();
      const trackActivity = (event: BaseEvent) => {
        if (event.type === EventType.ACTIVITY_SNAPSHOT) {
          const snapshot = event as ActivitySnapshotEvent;
          if (snapshot.activityType !== A2UIActivityType) return;
          const painted = readPaintedActivity(snapshot.content);
          if (painted) {
            // replace:false leaves an existing activity's content untouched.
            if (
              snapshot.replace === false &&
              paintedActivities.has(snapshot.messageId)
            )
              return;
            paintedActivities.set(snapshot.messageId, painted);
          } else if (snapshot.replace !== false) {
            paintedActivities.delete(snapshot.messageId);
          }
        } else if (event.type === EventType.ACTIVITY_DELTA) {
          paintedActivities.delete((event as ActivityDeltaEvent).messageId);
        }
      };
      const emit = (event: BaseEvent) => {
        trackActivity(event);
        subscriber.next(event);
      };
      const paintsSurface = (messageId: string, surfaceId: string) =>
        !!paintedActivities
          .get(messageId)
          ?.operations.some((op) => getOperationSurfaceId(op) === surfaceId);
      // The painted activity a final envelope's surface resolves to, for the
      // call keyed `activityKey`: that call's own activity (its lifecycle slot
      // or the per-surface id a multi-surface result uses), else the streamed
      // paint that owns the surface. (With ``injectA2UITool`` the inner render
      // streams under its own id and the envelope arrives under the outer
      // call, which never painted.) A call whose own attempt was rejected —
      // its slot shows "retrying" — resolves that slot instead of folding into
      // another call's activity and leaving the skeleton behind.
      const findPaintOwner = (
        surfaceId: string,
        activityKey: string,
      ): string | undefined => {
        for (const id of [
          `a2ui-surface-${activityKey}`,
          `a2ui-surface-${surfaceId}-${activityKey}`,
        ]) {
          if (paintsSurface(id, surfaceId)) return id;
        }
        if (retriedOuterKeys.has(activityKey)) return undefined;
        const streamed = streamedSurfaceOwners.get(surfaceId);
        return streamed && paintsSurface(streamed, surfaceId)
          ? streamed
          : undefined;
      };
      // The creation this run streamed for a surface, so a result that lacks
      // one can still paint a self-contained activity.
      const streamedCreation = (
        surfaceId: string,
      ): A2UIOperationRecord | undefined => {
        const streamed = streamedSurfaceOwners.get(surfaceId);
        return streamed
          ? paintedActivities
              .get(streamed)
              ?.operations.find(
                (op) =>
                  "createSurface" in op &&
                  getOperationSurfaceId(op) === surfaceId,
              )
          : undefined;
      };
      const streamedOps = (
        surfaceId: string,
        catalogId: string,
        components: Array<Record<string, unknown>>,
        data?: { path: string; value: unknown },
      ): A2UIOperationRecord[] => [
        { version: protocolVersion, createSurface: { surfaceId, catalogId } },
        {
          version: protocolVersion,
          updateComponents: { surfaceId, components },
        },
        ...(data
          ? [
              {
                version: protocolVersion,
                updateDataModel: { surfaceId, ...data },
              },
            ]
          : []),
      ];

      // Outer tool call context. Any non-A2UI tool call (e.g. ``generate_a2ui``
      // wrapping a subagent that emits ``render_a2ui`` calls) is treated as
      // the "outer" call. The outer id becomes the activity messageId
      // discriminator so multiple inner ``render_a2ui`` attempts within the
      // same outer call (e.g. validate-then-retry) supersede each other on
      // the frontend instead of stacking as distinct chat entries.
      //
      // When no outer call is active (the agent calls ``render_a2ui``
      // directly), behaviour falls back to the inner tool_call_id, matching
      // the pre-existing scheme.
      const nonOuterToolNames = new Set<string>([
        ...a2uiToolNames,
        LOG_A2UI_EVENT_TOOL_NAME,
      ]);
      const generationToolNames =
        this.config.a2uiGenerationToolNames === undefined
          ? null
          : new Set(this.config.a2uiGenerationToolNames);
      let currentOuterCall: ToolCallStartEvent | null = null;

      // Catalog ownership: the host/factory decides the catalog, not
      // the subagent. Resolution order:
      //   1. configured defaultCatalogId — explicit host override.
      //   2. frontendCatalogId — the id of the catalog the renderer
      //      actually registered (shipped on the run as the A2UI
      //      schema context entry). Zero-config: an app whose only
      //      catalog declaration is `<CopilotKit a2ui={{ catalog }}>`
      //      gets the right id with no server-side setting.
      //   3. a streamed catalogId (legacy) or the basic catalog.
      // This keeps the streamed createSurface from referencing a
      // catalog the frontend never registered (e.g. "basic" when the
      // app uses a custom catalog) — which throws "Catalog not found".
      //
      // Treat an empty-string defaultCatalogId as unset: a `??`
      // alone would propagate "" into the emitted createSurface and
      // surface as "Catalog not found: " in the renderer, hiding
      // the real cause (misconfiguration).
      const catalogIdFor = (args: string): string => {
        const configCatalogId =
          this.config.defaultCatalogId &&
          this.config.defaultCatalogId.length > 0
            ? this.config.defaultCatalogId
            : undefined;
        const streamedCatalogId = extractStringField(args, "catalogId");
        return (
          configCatalogId ??
          frontendCatalogId ??
          (streamedCatalogId && streamedCatalogId !== "basic"
            ? streamedCatalogId
            : basicCatalogId(protocolVersion))
        );
      };
      // The consumer's `validate` hook, bound to one call's context so the
      // toolkit validator can run it after its own checks pass.
      const validateHookFor = (
        surfaceId: string,
        catalogId: string,
      ): A2UIValidateHook | undefined => {
        const validate = this.config.validate;
        return (
          validate &&
          ((input) =>
            validate({ ...input, surfaceId, catalogId, protocolVersion }))
        );
      };

      // Explicit result envelopes can resolve a call even when argument
      // extraction did not paint. Preserve those paints and adapter failures.
      const settledActivityKeys = new Set<string>();
      type StreamingCall = NonNullable<
        ReturnType<typeof streamingToolCalls.get>
      >;
      const terminalFailure = (entry: StreamingCall) => {
        let args;
        try {
          args = JSON.parse(entry.args);
        } catch {
          return { error: "A2UI tool arguments must be complete valid JSON." };
        }
        if (
          !args ||
          typeof args.surfaceId !== "string" ||
          !args.surfaceId.trim()
        ) {
          return {
            error: "A2UI tool arguments require a non-empty surfaceId.",
          };
        }
        const validation = validateA2UIComponents({
          components: args.components,
          data: args.data,
          catalog,
          validate: validateHookFor(args.surfaceId, catalogIdFor(entry.args)),
        });
        // A paint-time rejection (by the hook, checked before `data` arrived)
        // stands: report its errors rather than the generic failure below.
        const errors = validation.valid
          ? (entry.rejectedErrors ?? [])
          : validation.errors;
        if (errors.length > 0) {
          return {
            error:
              "Invalid A2UI components: " +
              errors.map((e) => e.message).join("; "),
            errors,
          };
        }
        if (!entry.componentsEmitted || entry.componentsRejected) {
          return { error: "The A2UI interface did not emit a valid surface." };
        }
        return null;
      };
      const finalizeActivities = () => {
        // Only the last attempt owns a shared outer activity. An earlier failed
        // attempt must never erase its successful retry or a sibling surface.
        const latestByKey = new Map<string, StreamingCall>();
        for (const [id, entry] of streamingToolCalls) {
          latestByKey.set(entry.outerCallId ?? id, entry);
        }
        for (const [key, entry] of latestByKey) {
          if (settledActivityKeys.has(key)) continue;
          const failure = terminalFailure(entry);
          if (failure) {
            emit(
              this.buildLifecycleActivity(key, {
                status: "failed",
                ...failure,
              }),
            );
            settledActivityKeys.add(key);
          }
        }
      };

      const subscription = source.subscribe({
        next: (eventWithState) => {
          const event = eventWithState.event;
          if (event.type === EventType.RUN_ERROR) {
            errored = true;
            finalizeActivities();
          }

          if (event.type === EventType.TOOL_CALL_START) {
            const startEvent = event as ToolCallStartEvent;

            // render_a2ui: dynamic streaming. Track streaming args to
            // extract schema (components) first, then data.
            // If streaming extraction fails, auto-detect on the outer
            // tool's TOOL_CALL_RESULT still works as a fallback.
            if (a2uiToolNames.has(startEvent.toolCallName)) {
              // Shared message IDs prove sibling calls. Distinct IDs do not
              // prove nesting. An explicit wrapper list opts into separating
              // other tools; omission preserves custom-wrapper compatibility.
              // Keep the legacy missing-identity fallback in either mode.
              const sameMessage =
                !!startEvent.parentMessageId &&
                startEvent.parentMessageId ===
                  currentOuterCall?.parentMessageId;
              const independentMessages =
                !!startEvent.parentMessageId &&
                !!currentOuterCall?.parentMessageId &&
                generationToolNames !== null &&
                !generationToolNames.has(currentOuterCall.toolCallName);
              const outerCallId =
                sameMessage || independentMessages
                  ? null
                  : (currentOuterCall?.toolCallId ?? null);
              streamingToolCalls.set(startEvent.toolCallId, {
                schema: null,
                args: "",
                outerCallId,
                componentsEmitted: false,
                componentsRejected: false,
                dataItemsKey: "items",
                dataItemsCount: 0,
                dataComplete: false,
              });

              // OSS-162: this render attempt begins. Emit the pre-paint state on
              // the surface activity so the skeleton shows immediately (the
              // per-tool-call skeleton was retired). The FIRST attempt is
              // "building"; a subsequent attempt means we're already "retrying"
              // (a prior attempt's components were rejected), so keep that state.
              const key = outerCallId ?? startEvent.toolCallId;
              settledActivityKeys.delete(key);
              const attempt = (attemptCountByKey.get(key) ?? 0) + 1;
              attemptCountByKey.set(key, attempt);
              lastTokenEmitByKey.set(key, 0);
              if (!retriedOuterKeys.has(key)) {
                emit(this.buildLifecycleActivity(key, { status: "building" }));
              }
            } else if (!nonOuterToolNames.has(startEvent.toolCallName)) {
              // Track a candidate outer call for legacy adapters that omit
              // message identity on their nested renders.
              currentOuterCall = startEvent;
            }
          }

          // Stream data updates as tool args come in
          if (event.type === EventType.TOOL_CALL_ARGS) {
            const argsEvent = event as ToolCallArgsEvent;

            // ── Streaming handler for render_a2ui ──
            const streaming = streamingToolCalls.get(argsEvent.toolCallId);
            if (streaming) {
              streaming.args += argsEvent.delta;

              // OSS-162: throttled live token estimate on the BUILDING skeleton.
              // Only while still building this call's first attempt — once a prior
              // attempt has been rejected (retrying) we must NOT emit here: doing so
              // would overwrite the reject's rich "retrying" snapshot (correct
              // attempt number + validation errors) with a counter-only one, which
              // both reset the count to the wrong attempt and flickered the dev
              // detail away. The retry snapshot owns the screen until paint / next
              // reject / hard-failure. Throttled by token growth to avoid flooding.
              const tokenKey = streaming.outerCallId ?? argsEvent.toolCallId;
              if (
                showProgressTokens &&
                !streaming.componentsEmitted &&
                !streaming.componentsRejected &&
                !streaming.dataComplete &&
                !retriedOuterKeys.has(tokenKey)
              ) {
                const tokens = estimateTokens(streaming.args);
                if (
                  tokens - (lastTokenEmitByKey.get(tokenKey) ?? 0) >=
                  TOKEN_EMIT_STEP
                ) {
                  lastTokenEmitByKey.set(tokenKey, tokens);
                  emit(
                    this.buildLifecycleActivity(tokenKey, {
                      status: "building",
                      progressTokens: tokens,
                    }),
                  );
                }
              }

              // Performance: only attempt extraction when the delta contains
              // characters that could complete a JSON structure. Most deltas
              // are mid-string/mid-number and can't change parse results.
              const deltaHasClosingBrace = argsEvent.delta.includes("}");
              const deltaHasClosingBracket = argsEvent.delta.includes("]");
              const deltaHasStructuralChar =
                deltaHasClosingBrace || deltaHasClosingBracket;
              // surfaceId completes as a string value (closing quote), not a
              // brace/bracket — so also probe when the delta closes a string.
              const deltaHasQuote = argsEvent.delta.includes('"');

              if (deltaHasStructuralChar || deltaHasQuote) {
                const surfaceId = extractStringField(
                  streaming.args,
                  "surfaceId",
                );

                // Nothing actionable until we know which surface we're building.
                if (surfaceId) {
                  const catalogId = catalogIdFor(streaming.args);

                  // (2) Components — emit ONCE, only when the array is fully
                  // closed and every component has a `component` type. Partial
                  // or type-less components would throw in @a2ui/web_core.
                  if (
                    !streaming.componentsEmitted &&
                    !streaming.componentsRejected
                  ) {
                    const result = extractCompleteItemsWithStatus(
                      streaming.args,
                      "components",
                    );
                    if (result && result.arrayClosed) {
                      const components = result.items as Array<
                        Record<string, unknown>
                      >;
                      // Validate every closed array, including empty arrays and
                      // malformed items; type-less items must fail, not wait
                      // forever for more input. Here we enforce
                      // root/catalog/required-prop/child-ref validity against the
                      // catalog. Bindings are DEFERRED (validateBindings: false) —
                      // the data model has not streamed yet, so resolving them
                      // would false-positive; the adapter re-validates with
                      // bindings on the full args to drive the retry decision.
                      const validation = validateA2UIComponents({
                        components,
                        catalog,
                        validateBindings: false,
                        validate: validateHookFor(surfaceId, catalogId),
                      });
                      // The payload must be written in the protocol the catalog
                      // declares: v0.9 and 1.0 spell bindings differently, and a
                      // relabeled payload never renders. Treat a mismatch like any
                      // other invalid attempt — never paint it; the adapter's
                      // recovery loop regenerates and its final envelope stands.
                      const errors = validation.valid
                        ? protocolMismatchErrors(
                            protocolVersion,
                            detectProtocolMarkers(components),
                          )
                        : (streaming.rejectedErrors = validation.errors);
                      if (errors.length === 0) {
                        streaming.schema = { surfaceId, catalogId, components };
                        streaming.dataItemsKey =
                          deriveRepeatedDataKey(components) ?? "items";
                      } else {
                        // Suppress: the faulty attempt never reaches the surface
                        // (no wipe). Surface a client-gated "retrying" status; the
                        // adapter's recovery loop regenerates and a later valid
                        // attempt supersedes via the outer-call-keyed messageId.
                        streaming.componentsRejected = true;
                        const recoveryKey =
                          streaming.outerCallId ?? argsEvent.toolCallId;
                        retriedOuterKeys.add(recoveryKey);
                        // Show the attempt we're about to retry into (the failed
                        // one + 1), capped at the configured cap. Folds onto the
                        // surface activity so it replaces the building skeleton in
                        // place (same messageId) — no separate recovery activity.
                        const nextAttempt = Math.min(
                          (attemptCountByKey.get(recoveryKey) ?? 1) + 1,
                          maxAttempts,
                        );
                        lastTokenEmitByKey.set(recoveryKey, 0);
                        emit(
                          this.buildLifecycleActivity(recoveryKey, {
                            status: "retrying",
                            attempt: nextAttempt,
                            maxAttempts,
                            errors,
                          }),
                        );
                      }
                    }
                  }

                  // (3) Data — incrementally surface complete items from the
                  // repeated data array (e.g. data.items) once components exist.
                  let dataItems: unknown[] | null = null;
                  let dataItemsAdvanced = false;
                  if (streaming.schema && !streaming.dataComplete) {
                    const itemsResult = extractDataArrayItems(
                      streaming.args,
                      streaming.dataItemsKey,
                    );
                    if (
                      itemsResult &&
                      itemsResult.items.length > streaming.dataItemsCount
                    ) {
                      dataItems = itemsResult.items;
                      dataItemsAdvanced = true;
                    }
                  }

                  // Decide whether this delta advanced any emittable state.
                  //
                  // We deliberately do NOT emit createSurface on its own: an
                  // empty surface makes the renderer try to resolve the root
                  // component immediately, which throws "Component not found:
                  // root" until updateComponents arrives (a visible error
                  // flash). So the first snapshot always carries components.
                  // The loading skeleton during this window is provided by the
                  // render_a2ui tool-call progress indicator, not an empty surface.
                  const componentsAdvanced =
                    !!streaming.schema && !streaming.componentsEmitted;

                  if (componentsAdvanced || dataItemsAdvanced) {
                    // Always include createSurface — the frontend filters it out
                    // if the surface already exists, so snapshots stay self-sufficient.
                    // The components are present whenever this branch runs
                    // (componentsAdvanced requires the schema; dataItemsAdvanced
                    // only happens once the schema exists).
                    if (dataItems && dataItems.length > 0) {
                      streaming.dataItemsCount = dataItems.length;
                    }
                    const ops = streamedOps(
                      surfaceId,
                      catalogId,
                      streaming.schema!.components,
                      dataItems && dataItems.length > 0
                        ? {
                            path: "/",
                            value: { [streaming.dataItemsKey]: dataItems },
                          }
                        : undefined,
                    );
                    streaming.componentsEmitted = true;

                    const content: Record<string, unknown> = {
                      [A2UI_OPERATIONS_KEY]: ops,
                    };
                    // OSS-162: key by the outer call only (no surfaceId), so this
                    // painted surface shares the messageId of the building/retrying
                    // skeleton and REPLACES it in place. The client groups ops by
                    // surfaceId from the content, so dropping it from the id is safe.
                    const snapshotEvent: ActivitySnapshotEvent = {
                      type: EventType.ACTIVITY_SNAPSHOT,
                      messageId: `a2ui-surface-${streaming.outerCallId ?? argsEvent.toolCallId}`,
                      activityType: A2UIActivityType,
                      content,
                      replace: true,
                    };
                    // Record the owner so the final envelope resolves to this paint.
                    streamedSurfaceOwners.set(
                      surfaceId,
                      snapshotEvent.messageId,
                    );
                    emit(snapshotEvent);
                    // A valid surface painted → it supersedes any building/retrying
                    // skeleton on this same messageId. No separate "resolved" needed.
                    retriedOuterKeys.delete(
                      streaming.outerCallId ?? argsEvent.toolCallId,
                    );
                  }

                  // Final authoritative data emit once the whole data object
                  // closes. Covers non-array data keys (e.g. form objects) and
                  // guarantees the data model exactly matches the model's intent.
                  if (
                    streaming.componentsEmitted &&
                    !streaming.dataComplete &&
                    deltaHasStructuralChar
                  ) {
                    const data = extractCompleteObject(streaming.args, "data");
                    if (data) {
                      streaming.dataComplete = true;
                      const ops = streamedOps(
                        surfaceId,
                        catalogId,
                        streaming.schema!.components,
                        { path: "/", value: data },
                      );
                      const content: Record<string, unknown> = {
                        [A2UI_OPERATIONS_KEY]: ops,
                      };
                      const snapshotEvent: ActivitySnapshotEvent = {
                        type: EventType.ACTIVITY_SNAPSHOT,
                        messageId: `a2ui-surface-${streaming.outerCallId ?? argsEvent.toolCallId}`,
                        activityType: A2UIActivityType,
                        content,
                        replace: true,
                      };
                      streamedSurfaceOwners.set(
                        surfaceId,
                        snapshotEvent.messageId,
                      );
                      emit(snapshotEvent);
                    }
                  }
                }
              }
            }
          }

          // If we have a held RUN_FINISHED and a new event comes, flush it first
          if (heldRunFinished) {
            subscriber.next(heldRunFinished.event);
            heldRunFinished = null;
          }

          // If this is a RUN_FINISHED event, hold it back
          if (event.type === EventType.RUN_FINISHED) {
            heldRunFinished = eventWithState;
          } else {
            // The canonical event (including an adapter's own activity paint
            // and its tool result) is forwarded unchanged.
            emit(event);

            // Auto-detect A2UI JSON in tool call results from other tools
            if (event.type === EventType.TOOL_CALL_RESULT) {
              const resultEvent = event as ToolCallResultEvent;
              const streamingEntry = streamingToolCalls.get(
                resultEvent.toolCallId,
              );
              // The activity this call owns: an inner render keyed by its outer
              // call, otherwise the call itself. Resolve from this call, not
              // whichever sibling started last.
              const activityKey =
                streamingEntry?.outerCallId ?? resultEvent.toolCallId;
              const ownMessageId = `a2ui-surface-${activityKey}`;

              // Exhausted recovery is authoritative even after a valid paint.
              const failure = tryParseRecoveryFailure(
                contentToText(resultEvent.content),
              );
              if (failure) {
                // Replace the same activity slot and preserve the adapter's
                // attempt history and true cap reached.
                emit(
                  this.buildLifecycleActivity(activityKey, {
                    status: "failed",
                    error: failure.error,
                    attempts: failure.attempts,
                    maxAttempts: Array.isArray(failure.attempts)
                      ? failure.attempts.length || maxAttempts
                      : maxAttempts,
                  }),
                );
                settledActivityKeys.add(activityKey);
                retriedOuterKeys.delete(activityKey);
              } else {
                const parsed = tryParseA2UIOperations(
                  contentToText(resultEvent.content),
                );
                if (parsed && parsed.operations.length > 0) {
                  // Resolve each surface of the final envelope against what is
                  // already painted for it. The paint may be this run's streamed
                  // render or the adapter's own activity; either way the final
                  // envelope is redundant when it repeats the paint and
                  // authoritative when it differs — then it is folded onto the
                  // retained creation so the activity stays replayable on its
                  // own. Surfaces nothing painted keep the classic fallback and
                  // paint as-is.
                  const groups = new Map<
                    string | null,
                    A2UIOperationRecord[]
                  >();
                  for (const op of parsed.operations) {
                    const surfaceId = getOperationSurfaceId(op) ?? null;
                    const group = groups.get(surfaceId);
                    if (group) group.push(op);
                    else groups.set(surfaceId, [op]);
                  }
                  const remaining: A2UIOperationRecord[] = [];
                  let resolved = false;
                  for (const [surfaceId, ops] of groups) {
                    const ownerId =
                      surfaceId === null
                        ? undefined
                        : findPaintOwner(surfaceId, activityKey);
                    const owner = ownerId
                      ? paintedActivities.get(ownerId)
                      : undefined;
                    if (!ownerId || !owner || surfaceId === null) {
                      // An update-only result for a surface this run streamed
                      // under another call paints with that creation, so the
                      // activity it leaves behind still replays on its own.
                      const creation =
                        surfaceId !== null &&
                        !ops.some((op) => "createSurface" in op)
                          ? streamedCreation(surfaceId)
                          : undefined;
                      remaining.push(...(creation ? [creation, ...ops] : ops));
                      continue;
                    }
                    // Folding into another call's streamed paint does not settle
                    // this call: its own render is still judged at the end.
                    if (
                      ownerId === ownMessageId ||
                      ownerId === `a2ui-surface-${surfaceId}-${activityKey}`
                    )
                      resolved = true;
                    const merged = mergeSurfaceOperations(
                      owner.operations,
                      surfaceId,
                      ops,
                    );
                    if (sameOperations(merged, owner.operations)) continue;
                    emit({
                      type: EventType.ACTIVITY_SNAPSHOT,
                      messageId: ownerId,
                      activityType: A2UIActivityType,
                      content: {
                        ...owner.wrapper,
                        [A2UI_OPERATIONS_KEY]: merged,
                      },
                      replace: true,
                    } as ActivitySnapshotEvent);
                  }

                  if (remaining.length > 0) {
                    // Emit all operations at once. Unlike the streaming path
                    // (render_a2ui), explicit a2ui_operations arrive complete —
                    // splitting schema and data would cause the renderer to
                    // crash on unresolved path bindings before data exists.
                    // A result spanning several surfaces keeps per-surface ids
                    // for the ones painted here, so a new sibling never takes
                    // over an activity another surface already occupies.
                    const surfaceScoped = groups.size > 1;
                    const activities = this.createA2UIActivityEvents(
                      remaining,
                      activityKey,
                      surfaceScoped,
                    );
                    // A tracked render owns one loading slot. While that slot
                    // still shows a lifecycle state, the first fallback surface
                    // replaces it; a painted slot is never taken over.
                    const slotFree = !paintedActivities.has(ownMessageId);
                    for (const [index, activityEvent] of activities.entries()) {
                      emit(
                        index === 0 &&
                          slotFree &&
                          attemptCountByKey.has(activityKey)
                          ? { ...activityEvent, messageId: ownMessageId }
                          : activityEvent,
                      );
                    }
                    resolved = true;
                  }
                  if (resolved) settledActivityKeys.add(activityKey);
                }
              }

              // Clear outer-call context when its TOOL_CALL_RESULT arrives.
              if (currentOuterCall?.toolCallId === resultEvent.toolCallId) {
                currentOuterCall = null;
              }
            }
          }
        },
        error: (err) => {
          finalizeActivities();
          // On error, flush any held event and propagate error
          if (heldRunFinished) {
            subscriber.next(heldRunFinished.event);
            heldRunFinished = null;
          }
          subscriber.error(err);
        },
        complete: () => {
          if (heldRunFinished) {
            const outcome = (heldRunFinished.event as RunFinishedEvent).outcome;
            if (
              errored ||
              (outcome && outcome.type !== "success") ||
              subscriber.closed
            ) {
              finalizeActivities();
              subscriber.next(heldRunFinished.event);
              subscriber.complete();
              return;
            }
            const results: Message[] = [];
            // Emit synthetic TOOL_CALL_RESULT for pending render_a2ui calls.
            // The server can confirm submission of activity events, not a browser
            // render. Report rejected/unpainted calls as failures; never claim
            // that a browser rendered merely because this stream completed.
            const pendingToolCalls = this.findPendingToolCalls(
              heldRunFinished.messages,
            );
            const pendingRenderCalls = pendingToolCalls.filter(
              (tc) =>
                a2uiToolNames.has(tc.function.name) &&
                streamingToolCalls.has(tc.id),
            );
            if (
              continuation &&
              continuation.rounds >= 10 &&
              pendingRenderCalls.length
            ) {
              finalizeActivities();
              subscriber.error(
                new Error("A2UI continuation limit reached (10)"),
              );
              return;
            }
            for (const toolCall of pendingRenderCalls) {
              if (subscriber.closed) return;
              const entry = streamingToolCalls.get(toolCall.id);
              const failure = entry
                ? terminalFailure(entry)
                : { error: "A2UI call was not streamed." };
              const valid = !failure;
              const resultEvent: ToolCallResultEvent = {
                type: EventType.TOOL_CALL_RESULT,
                messageId: randomUUID(),
                toolCallId: toolCall.id,
                ...(!valid
                  ? { metadata: { "ag-ui:tool-result": { error: "" } } }
                  : {}),
                content: JSON.stringify(
                  valid
                    ? { status: "rendered" }
                    : {
                        status: "failed",
                        code: "a2ui_render_failed",
                        ...failure,
                      },
                ),
              };
              subscriber.next(resultEvent);
              results.push({
                id: resultEvent.messageId,
                role: "tool",
                toolCallId: toolCall.id,
                content: resultEvent.content,
                ...(!valid ? { error: "" } : {}),
              });
            }
            finalizeActivities();
            const messages = [...heldRunFinished.messages, ...results];
            if (
              continuation &&
              results.length &&
              !subscriber.closed &&
              this.findPendingToolCalls(messages).length === 0
            ) {
              continuation.next.messages.splice(
                0,
                continuation.next.messages.length,
                ...messages,
              );
              const nextInput = {
                ...continuation.input,
                runId: randomUUID(),
                resume: undefined,
                messages,
                state: heldRunFinished.state,
              };
              // The initial run consumed the approval, including its legacy channel.
              if (nextInput.forwardedProps?.command?.resume !== undefined) {
                nextInput.forwardedProps = {
                  ...nextInput.forwardedProps,
                  command: {
                    ...nextInput.forwardedProps.command,
                    resume: undefined,
                  },
                };
              }
              subscriptions.add(
                this.processStream(
                  this.runNextWithState(nextInput, continuation.next),
                  frontendCatalogId,
                  catalog,
                  protocolVersion,
                  {
                    ...continuation,
                    input: nextInput,
                    rounds: continuation.rounds + 1,
                  },
                ).subscribe({
                  next: (event) => {
                    if (event.type !== EventType.RUN_STARTED)
                      subscriber.next(
                        event.type === EventType.RUN_FINISHED
                          ? { ...event, runId: continuation.input.runId }
                          : event,
                      );
                  },
                  error: (error) => subscriber.error(error),
                  complete: () => subscriber.complete(),
                }),
              );
              return;
            }
            subscriber.next(heldRunFinished.event);
            heldRunFinished = null;
          }
          finalizeActivities();
          subscriber.complete();
        },
      });

      subscriptions.add(subscription);
      return () => subscriptions.unsubscribe();
    });
  }

  private getA2UIToolNames(): Set<string> {
    // Tool names recognized as A2UI rendering tools. When the middleware also
    // INJECTS the rendering tool (config.injectA2UITool truthy), the injected
    // name MUST be part of the intercept set — otherwise TOOL_CALL_START for
    // it wouldn't open a streaming entry and the progressive-render path
    // would silently degrade to result-only.
    //
    // Two cases to cover:
    //   - `injectA2UITool: true`       → injected under the default
    //     RENDER_A2UI_TOOL_NAME (matches the default `a2uiToolNames`, but a
    //     host that ALSO overrides `a2uiToolNames` to something like
    //     `["foo"]` would lose the default — explicitly re-add).
    //   - `injectA2UITool: "myName"`   → injected under that custom name.
    const a2uiToolNames = new Set(
      this.config.a2uiToolNames ?? [RENDER_A2UI_TOOL_NAME],
    );
    if (this.config.injectA2UITool) {
      const injectedName =
        typeof this.config.injectA2UITool === "string" &&
        this.config.injectA2UITool.length > 0
          ? this.config.injectA2UITool
          : RENDER_A2UI_TOOL_NAME;
      a2uiToolNames.add(injectedName);
    }

    return a2uiToolNames;
  }

  /** Recover only middleware-owned renders, never ordinary frontend/HITL tools. */
  private recoverUnansweredCalls(input: RunAgentInput): {
    input: RunAgentInput;
    results: ToolCallResultEvent[];
  } {
    // A resume belongs to an approval workflow, not a new conversation turn.
    if (
      input.resume?.length ||
      input.forwardedProps?.command?.resume !== undefined
    ) {
      return { input, results: [] };
    }
    const names = this.getA2UIToolNames();
    const pending = this.findPendingToolCalls(input.messages).filter((call) =>
      names.has(call.function.name),
    );
    const results: ToolCallResultEvent[] = pending.map((call) => ({
      type: EventType.TOOL_CALL_RESULT,
      messageId: randomUUID(),
      toolCallId: call.id,
      content: JSON.stringify({
        status: "cancelled",
        code: "a2ui_unanswered_call",
        error:
          "Previous A2UI rendering was not confirmed. The unanswered render was cancelled before continuation.",
      }),
    }));
    if (!results.length) return { input, results };
    const byId = new Map(results.map((result) => [result.toolCallId, result]));
    const messages: Message[] = [];
    for (const message of input.messages) {
      messages.push(message);
      if (message.role !== "assistant") continue;
      for (const call of message.toolCalls ?? []) {
        const result = byId.get(call.id);
        if (!result) continue;
        messages.push({
          id: result.messageId,
          role: "tool",
          toolCallId: call.id,
          content: result.content,
        });
        byId.delete(call.id);
      }
    }
    return { input: { ...input, messages }, results };
  }

  /**
   * Find tool calls that don't have a corresponding result (role: "tool") message
   */
  private findPendingToolCalls(messages: Message[]): ToolCall[] {
    // Collect all tool calls from assistant messages
    const allToolCalls: ToolCall[] = [];
    for (const message of messages) {
      if (
        message.role === "assistant" &&
        "toolCalls" in message &&
        message.toolCalls
      ) {
        allToolCalls.push(...message.toolCalls);
      }
    }

    // Collect all tool call IDs that have results
    const resolvedToolCallIds = new Set<string>();
    for (const message of messages) {
      if (message.role === "tool" && "toolCallId" in message) {
        resolvedToolCallIds.add(message.toolCallId);
      }
    }

    // Return tool calls that don't have results
    return [
      ...new Map(
        allToolCalls
          .filter((tc) => !resolvedToolCallIds.has(tc.id))
          .map((tc) => [tc.id, tc]),
      ).values(),
    ];
  }

  /**
   * Create ACTIVITY_SNAPSHOT events from A2UI operations, grouped by surfaceId.
   *
   * @param operations - A2UI operations to emit
   * @param toolCallId - Unique tool call ID to isolate surfaces between invocations
   */
  private createA2UIActivityEvents(
    operations: Array<Record<string, unknown>>,
    toolCallId?: string,
    surfaceScopedIds = false,
  ): BaseEvent[] {
    const events: BaseEvent[] = [];

    // Group operations by surfaceId
    const operationsBySurface = new Map<
      string,
      Array<Record<string, unknown>>
    >();
    for (const op of operations) {
      const surfaceId = getOperationSurfaceId(op) ?? "default";
      if (!operationsBySurface.has(surfaceId)) {
        operationsBySurface.set(surfaceId, []);
      }
      operationsBySurface.get(surfaceId)!.push(op);
    }

    // Emit a single ACTIVITY_SNAPSHOT per surface with replace: true.
    // Using replace: true ensures all operations (createSurface + updateComponents
    // + updateDataModel) are delivered atomically, preventing intermediate renders
    // with partial operations that can break data binding resolution.
    for (const [surfaceId, surfaceOps] of operationsBySurface) {
      // Include toolCallId in messageId to ensure each tool invocation
      // creates a distinct activity message, even for the same surfaceId.
      // OSS-162: for the common single-surface case, key by the outer call ONLY
      // (no surfaceId) so this paint shares the messageId of any building/retrying
      // skeleton emitted for the same call and replaces it in place. Multi-surface
      // results keep the per-surface id (they never had a single lifecycle slot);
      // `surfaceScopedIds` asks for the same when the caller already resolved
      // part of a multi-surface result onto an existing activity.
      const singleSurface = !surfaceScopedIds && operationsBySurface.size === 1;
      const messageId = toolCallId
        ? singleSurface
          ? `a2ui-surface-${toolCallId}`
          : `a2ui-surface-${surfaceId}-${toolCallId}`
        : `a2ui-surface-${surfaceId}`;

      const content: Record<string, unknown> = {
        [A2UI_OPERATIONS_KEY]: surfaceOps,
      };

      const snapshotEvent: ActivitySnapshotEvent = {
        type: EventType.ACTIVITY_SNAPSHOT,
        messageId,
        activityType: A2UIActivityType,
        content,
        replace: true,
      };
      events.push(snapshotEvent);
    }

    return events;
  }
}
