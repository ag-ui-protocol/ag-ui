# @ag-ui/byteplus-managed-agents

**A server-side TypeScript adapter for BytePlus ModelArk Managed Agents, proposed for upstream AG-UI contribution.** It translates the native Session REST/SSE API into AG-UI events. Each authenticated caller's AG-UI thread binds to one native session; sequential AG-UI runs reuse that session.

This contribution does **not** establish upstream acceptance, vendor endorsement, npm publication, or availability on the public Dojo. The current adapter, tests, and server example define the implemented API.

## Scope And Validation

**Deterministic tests cover adapter behavior and the server/Dojo bridge without provider credentials.** Fake browser regressions verify failed Stop, explicit Retry Stop, original-stream cancellation, conversation reuse, and concurrent capability owners.

**Opt-in hosted tests exercise actual Managed Agent behavior.** They cover text/reasoning, tools, explicit permission denial, shared state, cancellation, child history, application artifacts, recovery, and safe handler failures. The exact-command allow test requires separate operator authorization and is skipped by default. Reproducible commands and the boundaries of these checks are documented below.

| Behavior                            | Current Scope                                                                                                                                                                                                                 |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Text and multi-turn history         | Native previews plus authoritative complete messages; `MESSAGES_SNAPSHOT` repairs/reconciles history under stable message IDs.                                                                                                |
| Reasoning                           | Native text reasoning only, opt-in with `discloseReasoning: true`. No fabricated or encrypted reasoning.                                                                                                                      |
| Native built-in/MCP tool visibility | Tool calls and text results are displayed; execution remains with the configured native runtime, not this adapter.                                                                                                            |
| Backend custom tools                | Registered, validated application handlers; results return through `user.custom_tool_result`. Safe failure and accepted-result lost-receipt recovery live-validated.                                                          |
| Frontend custom tools               | Park with `pendingToolCallIds`; a matching client tool-result message continues the session.                                                                                                                                  |
| Native approvals                    | Explicit interrupt/resume; live denial and separately authorized exact-command allow with native result.                                                                                                                      |
| Application state                   | Opt-in validated full-state commits through reserved native custom tools and revision checks; emits `STATE_SNAPSHOT`, not state deltas.                                                                                       |
| Recovery                            | Stream-first readiness, paginated history, event-ID deduplication, and persisted delivery records. Live checks covered deliberate stream disconnect and accepted custom-result lost receipt, not every crash/storage failure. |
| Explicit cancellation               | Native interruption, idle acknowledgement, and session reuse live-validated. Disconnect is not remote Stop.                                                                                                                   |
| Subagents                           | Real Self-child lifecycle and attributed recovered history live-validated. No separate live child-stream subscriptions.                                                                                                       |
| Artifacts                           | Application-owned metadata hook live-validated from a native backend result; persisted metadata is emitted on snapshots/recovery. No automatic native file download or renderer.                                              |
| Branching/Fork                      | **Not advertised**; validation/proposal work is separate. No public branch API is exported.                                                                                                                                   |

### Architecture

**Keep provider credentials and session mutation on the application server.** The browser uses `HttpAgent` against your application endpoint, never directly against BytePlus.

```mermaid
flowchart LR
    Client["AG-UI client"] -->|"Run input"| Endpoint["Authenticated endpoint"]
    Endpoint --> Adapter["BytePlus adapter"]
    Adapter <--> Store["Session store and lease"]
    Adapter <--> Transport["REST / SSE transport"]
    Transport <-->|"Native events"| Native["BytePlus sessions"]
    Adapter -->|"AG-UI events"| Endpoint
    Endpoint -->|"AG-UI SSE"| Client
```

This flow is grounded in [`src/agent.ts`](src/agent.ts), [`src/transport.ts`](src/transport.ts), and [`examples/server.ts`](examples/server.ts). It describes software boundaries, not a deployed topology.

## Prerequisites And Usage

**Requires Node.js 20.3+ and `@ag-ui/client` / `@ag-ui/core` 1.x.** Use an existing activated Managed Agent and environment, with a server-only API key authorized for those resources. The adapter neither chooses a model nor provisions or activates resources.

For the contribution checkout, install the repository's pinned dependencies and build from the repository root:

```bash
pnpm install --frozen-lockfile
pnpm exec nx run @ag-ui/byteplus-managed-agents:build
```

Do not assume an npm release exists before publication is confirmed. Application servers need `@ag-ui/encoder` separately if they encode AG-UI SSE.

Create shared services once on the server, then construct an agent for the authenticated request:

```typescript
import {
  BytePlusManagedAgent,
  BytePlusRestTransport,
  InMemorySessionStore,
  createLocalSessionLease,
} from "@ag-ui/byteplus-managed-agents";

const transport = new BytePlusRestTransport(); // Reads server-side ARK_API_KEY.
const sessionStore = new InMemorySessionStore();
const withSessionLease = createLocalSessionLease();

export function agentForPrincipal(authenticatedPrincipal: string) {
  return new BytePlusManagedAgent({
    managedAgentId: process.env.BYTEPLUS_MANAGED_AGENT_ID!,
    environmentId: process.env.BYTEPLUS_ENVIRONMENT_ID!,
    principalScope: authenticatedPrincipal, // Derived from verified server auth.
    transport,
    sessionStore,
    withSessionLease,
    nativeTools: [
      {
        type: "agent_toolset_20260916",
        default_config: {
          enabled: false,
          permission_policy: { type: "always_ask" },
        },
      },
    ],
  });
}
```

Validate required configuration at startup. Pass a validated `RunAgentInput` to `agent.run(input)` and encode its observable events at your authenticated endpoint. See the [server example](examples/README.md) for a complete implementation, including cancellation and Dojo authentication. The in-memory services above are **single-process development defaults**, not production persistence.

`BytePlusRestTransport` defaults to `https://ark.ap-southeast.bytepluses.com/api/v3`. Pass `apiKey`, `baseUrl`, or `fetch` in its server-only configuration to integrate your secret management or transport. Never take the endpoint from request JSON; redirects are rejected. Set `agentVersion` explicitly when a verified version pin is required; the adapter does not invent a version when omitted.

### Native Tool Policy

**Use explicit least-privilege configuration; `nativeTools: []` is not a disable-all guarantee.** The official [tool defaults](https://ai.byteplus.com/ark/region:ap-southeast-1/docs/tools#tool-defaults-and-boundaries) warn that a main agent without a basic toolset configuration can enable all basic tools with `always_allow`.

When no application tools/state are installed and `nativeTools` is omitted, the adapter leaves the base agent's tools unchanged. Installing frontend/backend/state custom tools requires an explicit `nativeTools` policy. Overrides replace the native catalog; include every intended built-in/MCP definition yourself. Do not accept policy or agent configuration from browser input.

The generated custom catalog is limited to **eight tools**, including the two reserved state tools. Custom names must start with an ASCII letter, contain only letters/digits/underscores/hyphens, and be at most 64 characters. Duplicate generated names fail. The application must also check collisions with its native catalog. Tool definitions, environment, and agent version are frozen for a binding; configuration changes return `SESSION_CONFIG_CHANGED` rather than silently replacing the conversation.

**Backend and frontend custom-tool descriptions must be strings of 1-10,000 characters containing at least one non-whitespace character.** Empty, whitespace-only, non-string, or oversized descriptions fail with `INVALID_TOOL_DESCRIPTION` before native session creation.

## Tools, Approvals, And State

### Backend Tools

**Handlers execute only from the trusted server registry.** Each `BackendTool` supplies `name`, `description`, `parameters`, `validate(input)`, and:

```typescript
type Execute = (
  input: unknown,
  context: {
    signal: AbortSignal;
    toolCallId: string;
    sessionId: string;
    threadId?: string;
  },
) => Promise<Json>;
```

`validate` must reject invalid input before side effects. Respect `signal` and authorize the requested operation. Use the stable `toolCallId` at the side-effect boundary; set `idempotent: true` only when your implementation actually enforces idempotency. A persisted execution with an uncertain result is not blindly reexecuted by default. Handler failures return a generic application-tool error, not private exception text, with native `is_error: true`; snapshots preserve a safe `ToolMessage.error`. The reported live checks covered safe failure and recovery of an already accepted result without replaying the handler or user input. See [`examples/agents.ts`](examples/agents.ts) for a validated, deterministic weather handler, not a live forecast.

### Frontend Tools

**The consumer executes frontend calls.** Allowlist and validate `RunAgentInput.tools` at your endpoint. Calls emit `TOOL_CALL_*` and finish the AG-UI run with a success outcome containing `pendingToolCallIds`, while BytePlus waits for results.

Continue the same thread with the current message snapshot, unchanged tools, and a matching result:

```typescript
import type { RunAgentInput } from "@ag-ui/core";

const continuation: Partial<RunAgentInput> = {
  messages: [
    ...currentMessages,
    {
      id: crypto.randomUUID(),
      role: "tool",
      toolCallId: pendingToolCallId,
      content: JSON.stringify({ rendered: true }),
    },
  ],
};
```

**At most one unseen user message is accepted per run**, including the first run. `MULTIPLE_NEW_USER_MESSAGES` rejects before native work, persistence writes, state updates, or continuation-result mutation. Submit additional prompts in separate runs; accepted history does not count as new input.

**A request may combine matching frontend results and that next user prompt.** Results are posted and checkpointed first; the adapter drains the native continuation to `end_turn` before posting the prompt. If it parks on further unanswered actions, `CONTINUATION_REQUIRES_ACTION` leaves the prompt unsubmitted; resolve those actions first. A prompt alone cannot bypass native work or unanswered requests.

The adapter retains stable result-event IDs/content for retry and reconciliation; accepted results are not resent with the follow-up prompt. Conflicting results fail. Tool-based UI is application-rendered; registering a tool does not install a generative UI renderer.

### Native Approvals

**Approvals are distinct from frontend tool results and are never automatic.** A native permission request ends the run with `outcome.type: "interrupt"`. Answer the saved native call ID on the next run:

```typescript
import type { RunAgentInput } from "@ag-ui/core";

const continuation: Partial<RunAgentInput> = {
  resume: [
    {
      interruptId: pendingNativeCallId,
      status: "resolved",
      payload: { allow: false, denyMessage: "Denied explicitly by the user." },
    },
  ],
};
```

`allow: true` maps to native allow; `status: "cancelled"` denies that request. An ambiguous approval delivery requires reconciliation, not a new confirmation identity. Authorize every decision on the server; a model request is not user permission.

**The adapter delivers results/confirmations serially and non-atomically:** it sends a singleton event per native request and saves the delivered prefix after its receipt. This compatibility strategy is not a universal provider batching restriction. On uncertainty, only the attempted approval is fenced; the untouched suffix stays pending. Identical explicit resumes are deduplicated, and custom-result retries reuse the stable outbox ID/content.

The approval ambiguity fence is persisted **before POST**, so a process crash cannot silently authorize a resend. A valid receipt or matching canonical history clears it; only a definitely uninvoked attempt can roll it back.

**Dojo retains each attempted decision for the lifetime of its agent instance.** Lifecycle failures are surfaced even when CopilotKit fulfills the request promise. Remounting a retained interrupt cannot resend that decision. **Reconnect to runtime history** explicitly replays the application runtime; incomplete replay fails, and even complete replay does not prove native acceptance. Check the existing native session before recovery. This memory is not preserved across full-page reloads.

### Application State

**State is application-owned, not sandbox state.** Configure `sharedState: { validate, initial? }` to enable `ag_ui_read_state` and `ag_ui_commit_state`. Reads return `{ state, revision }`; commits require `{ state, revision }` with the current revision, validate a complete replacement, and increment the revision. Do not register these reserved names yourself.

The session store commits state and its result outbox together. Validated `RunAgentInput.state` can update the baseline on later runs; omitting it preserves stored state. No `STATE_DELTA`, merge-patch API, sandbox/file synchronization, or automatic state reconstruction from a native session is provided.

## Recovery And Production Setup

**The host owns authentication, durable storage, leases, and secrets.** The default store retains bindings only in memory; losing it can create a new native session for the same application thread. `FileSessionStore(directory)` schema-validates records on read/write, caps each serialized record at **32 MiB**, and atomically replaces files. Invalid records fail with `INVALID_SESSION_RECORD`; oversized records fail with `SESSION_STORE_LIMIT`.

File-store instances targeting the same physical directory share `withSessionLease` within one process, including path aliases. The adapter uses it unless an explicit lease overrides it. This is **not cross-process locking or multi-replica coordination**; separate workers still require transactional shared storage and distributed leases.

The public persistence contracts are:

```typescript
interface SessionStore {
  get(key: string): Promise<SessionRecord | undefined>;
  set(key: string, record: SessionRecord): Promise<void>;
}

type SessionLease = <T>(key: string, operation: () => Promise<T>) => Promise<T>;
```

Keys hash the trusted principal, configured agent ID, and AG-UI thread ID. Namespace stores **and leases** when multiple features/configurations share an agent; the example does this per feature. Do not parse opaque keys or create a fresh store/lease on every request.

Production setup must include:

- **Authentication and authorization:** derive `principalScope` from a verified identity; check thread ownership, permitted tools, state, approval decisions, cancellation, and artifact access on every request.
- **Durable storage:** atomically retain the whole `SessionRecord`, including messages/state, pending actions/results, delivery ambiguity, and recovery progress. Apply encryption, backups, retention, and quotas; records may contain sensitive conversation/tool data, but must not contain platform credentials.
- **Distributed leases:** serialize the full native turn across replicas, renew leases for long runs, and fence expired owners at the storage/side-effect boundary. The local lease only rejects concurrent work within one process.
- **Secrets:** load `ARK_API_KEY` from the server environment or secret manager. Keep the example's application signing secret separate. Configure native MCP/tool credentials through the provider's authorized setup, not browser messages or stored session records.
- **Transport and limits:** use trusted HTTPS endpoints, request/body/media limits, rate limits, SSE proxy settings, and safe diagnostics. Do not log native payloads or signed URLs indiscriminately. Provider HTTP errors expose a status code, not response bodies.
- **Cancellation routing:** the example's active-run registry is process-local. Route Stop to the owning process or provide an authenticated distributed cancellation service.

Recovery opens native SSE, waits for `: ready`, then lists paginated history and deduplicates complete event IDs. Snapshots restore messages without rerunning historical tool handlers. Checkpoints advance only after the requested history pages succeed. Once a canonical text/reasoning event is known, late preview starts/deltas for that ID are suppressed; previews cannot reopen or overwrite authoritative history.

**Retry only definitely unattempted work.** A pending creation is retryable only with persisted `creationAttempted: false`; `true` or an absent legacy flag returns `SESSION_CREATION_AMBIGUOUS`. A newly inserted prompt is rolled back only if transport was never invoked. An actual uncertain user write remains fenced by `USER_MESSAGE_DELIVERY_AMBIGUOUS`, blocking prompts, state updates, and action deliveries until history confirms it.

Failed rollback/checkpoint persistence for creation or user delivery returns **`PERSISTENCE_CHECKPOINT_FAILED`, never a falsely cancelled outcome**. Stored pending/ambiguous fences remain conservative: fix storage and reconcile application records before continuing, never blindly retry or create a replacement session. Missing/terminated bindings and unsupported configuration changes fail explicitly.

### Cancellation

**`abortRun()` requests remote interruption; unsubscription only detaches local reading.** For submitted native work, a cancelled outcome requires the accepted interrupt's echo followed by current `end_turn` idle, not just POST acceptance or an earlier idle. Later running/rescheduled status invalidates that acknowledgement. Definitely unattempted work can be cancelled before submission only when required rollback/checkpoints succeed. Turn and Stop deadlines include startup/binding lookup waits; an unresolved binding times out rather than being classified as unsubmitted. A turn timeout is an error even if interruption succeeds. The example continues draining after HTTP disconnect so an explicit cancel endpoint can still reach the active adapter.

Cancellation while a native write is still awaiting its receipt returns `CANCELLATION_DURING_DELIVERY`, not a cancelled outcome. Reconcile the existing session before continuing: that write may have reached BytePlus, and the adapter does not claim remote work stopped or retry it blindly.

`POST /<feature>/cancel` requires the same authenticated caller and `{ threadId, runId }`. HTTP **202** means requested; the attached AG-UI stream reports the final outcome. This does not delete/archive sessions, roll back side effects, or guarantee cancellation of an application handler that ignores its signal. Native cancellation and reuse of the interrupted session were live-validated.

**Dojo Stop is asynchronous and does not detach the original stream.** Submission failures or lost responses surface a **Retry Stop** control for the same run, without automatic retry or invented cancellation. If the stream itself disconnects without a terminal event, the same agent instance retains the remote scope and displays **Stop disconnected run**, including after UI remount. A disconnected stream cannot confirm native completion; full-page reload does not preserve this local scope.

If the Dojo-to-example connection fails, the runtime retains the owner/thread/run-scoped cancellation target for **one hour**, up to **128 unresolved runs**. New runs cannot replace unresolved targets. Native terminals clear them; HTTP 202 does not. Recover native state before reusing an unresolved thread. The separate 128-entry handler cache uses LRU eviction without releasing thread ownership.

Native stream-close waits are bounded by `cancellationTimeoutMs`, including reconnect and final cleanup. Close failures are diagnostics and cannot append a second terminal event after success. An injected transport remains responsible for disposing resources when its close implementation ignores the deadline.

### Subagents And Artifacts

**Subagents are lifecycle plus recovered history, not independent live streams.** Session-layer child status events map to `SUBAGENT_STARTED`, `SUBAGENT_FINISHED` (success/suspended), or `SUBAGENT_ERROR`. Known child history is separately paginated on connect/reconnect and normal completion, deduplicated, and attributed with `subagentRunId` where native turn identity is available. Recovered running children are announced once in the current AG-UI stream before attributed live events or a terminal lifecycle event, with parents announced first. Already completed historical invocations are not replayed as new lifecycles; `byteplus.subagents` snapshots retain known thread status. The historical live check covered one real Self child and its recovered reply, not arbitrary multi-level trees or live child text streams.

`CHILD_THREADS_STILL_ACTIVE` prevents normal success while a known child remains running/rescheduling; it is an explicit error, not a guarantee that child work was stopped. Child text/reasoning/results are not guaranteed to arrive live. See the official [multithreaded event scope](https://ai.byteplus.com/ark/region:ap-southeast-1/docs/session-event-stream#event-scope-for-multithreaded-sessions).

**`resolveArtifacts(event, { sessionId, principalScope, signal }): Promise<Artifact[]>` is a read-only, authorization-scoped application resolver.** It runs on `agent.message`, `agent.tool_result`, and `user.custom_tool_result`, including history recovery, and returns `{ id, name?, mimeType?, size?, url? }` metadata. Respect `signal`: reader detach or the cancellation deadline aborts it. The adapter races this wait against abort so a stalled resolver cannot retain the local lease, but cannot forcibly stop external hook work that ignores its signal. Results are retained by ID in `record.artifacts` and emitted as `CUSTOM` named `byteplus.artifacts`, including snapshots/recovery; an absent hook emits no artifact metadata.

Make the resolver safe to repeat: it must not generate files, execute tools, or mutate resources during replay. Validate native references, authorize access using the trusted scope, and supply application-owned HTTPS URLs when needed. File creation/storage belongs to the application tool or service; native sandbox artifact download is **not implemented automatically**. Native file lookup/download, byte persistence, signed-link handling, sanitization, and rendering remain application responsibilities. The live check established application artifact metadata from a real native backend-tool result, not native sandbox-file download.

## Limits

**These are adapter limits, not claims that BytePlus lacks the underlying features.**

- No sandbox state/checkpoint synchronization, audio input/output bridge, or full native media-result forwarding. Image/video/document source conversion exists, but end-to-end multimodal support is not advertised from the reported live tests.
- New bindings accept user messages only, not imported assistant/tool/system/developer history. No conversation-edit workflow is provided; do not treat ID matching as a general edit validator.
- Configure instructions on the existing Managed Agent. System/developer messages are not per-run instruction overrides. `RunAgentInput.context` becomes a labelled user-data preamble bounded to 16 KiB, not a new system prompt.
- No native Session import, branch/Fork API, agent/environment/model provisioning, Work API worker, or skill/MCP/Vault administration.
- No A2UI, MCP Apps, or automatic generative UI renderer.
- No exact per-run usage accounting from cumulative provider usage.

Default bounds: 180-second turns, 15-second cancellation timeout, three reconnects, and 20,000 tracked history events. The REST transport defaults to 30-second request/readiness timeouts, 16 MiB responses, an 8 MiB stream queue, and a 1 MiB SSE frame bound. Long-lived threads require an application retention strategy; these limits fail rather than silently evicting records.

## Local And Live Checks

**Default tests are deterministic and exclude hosted calls.** From the repository root:

```bash
pnpm exec nx run @ag-ui/byteplus-managed-agents:typecheck
pnpm exec nx run @ag-ui/byteplus-managed-agents:test
pnpm exec nx run @ag-ui/byteplus-managed-agents:test:exports
```

See [examples/README.md](examples/README.md) for the native HTTP fake and local Dojo/browser commands. Fake/browser checks do not establish hosted compatibility.

**Live tests require explicit authorization for potentially billable sessions.** Load `ARK_API_KEY`, `BYTEPLUS_MANAGED_AGENT_ID`, `BYTEPLUS_ENVIRONMENT_ID`, and a verified `BYTEPLUS_AGENT_VERSION` into the server environment first. The current test defaults to version 1; do not rely on that without verifying your configured resource. Then opt in:

```bash
BYTEPLUS_PROJECT=your-project BYTEPLUS_LIVE_TESTS=1 \
  pnpm exec nx run @ag-ui/byteplus-managed-agents:test:live --skip-nx-cache
```

`BYTEPLUS_PROJECT` is a required test-scope declaration, **not** a Session API project selector. Verify that the supplied key, agent and environment belong to the intended authorized account/project before running. The current test harness caps creation at twelve sessions per invocation, never provisions agents/environments or deletes resources, and logs session identifiers; inspect the current suite before authorizing cost and keep logs private/redacted. No live calls are required in external-PR CI.

The allow probe is skipped unless **separately authorized** and `BYTEPLUS_APPROVE_PROBE=1` is also set. It checks that the native request is `bash` with exactly `printf AGUI_APPROVAL_PROBE` before submitting allow. Do not set that flag as a general permission override.

For the executable example, `BYTEPLUS_MANAGED_AGENT_IDS` is instead a JSON **feature-to-agent map**, with `BYTEPLUS_DOJO_AUTH_SECRET` shared only between application servers; `BYTEPLUS_ENABLE_SHARED_STATE=1` explicitly enables its state demo. Optional `BYTEPLUS_AGENT_VERSION` must be a positive safe integer; omission leaves the native version unpinned, unlike the live package harness's version-1 default. These are example settings, not adapter options.

**The five-feature hosted Playwright lane is a separate billable opt-in.** It covers chat, frontend haiku UI (an actual first haiku and a second with changed poem text), deterministic application weather, explicit native denial, and revision-checked recipe state. Load the example's server-only settings above, authorize the native requests, and install the existing e2e dependencies/Chromium before running from the repository root:

```bash
BYTEPLUS_BROWSER_LIVE_TESTS=1 BYTEPLUS_PROJECT=your-project \
  BYTEPLUS_ENABLE_SHARED_STATE=1 NX_TASK_TARGET_PROJECT=demo-viewer \
  pnpm exec nx exec -- node "$PWD/apps/dojo/scripts/test-byteplus-managed-agents.js"
```

Without `BYTEPLUS_BROWSER_LIVE_TESTS=1`, that launcher selects the local fake lane. It requires free ports 9999, 8032, and the configured aimock port (default 5555), and stops only its own processes. This browser lane does not authorize the separately gated allow probe or establish native sandbox-artifact download support.

The general `run-dojo-everything.js` all-services invocation skips unconfigured BytePlus while continuing other services. Explicit `--only` / `--include` selection fails before launching any services if BytePlus configuration is missing or invalid. Fake mode requires `BYTEPLUS_MANAGED_AGENTS_FAKE=1`; it is not an implicit fallback for missing live configuration.

## Upstream Enrollment

**Documentation enrollment is a proposal, not acceptance.** Follow [CONTRIBUTING.md](../../../CONTRIBUTING.md): align with maintainers, confirm duplicate-work status, request issue assignment, and agree on naming, ownership, advertised features, and publication. Vendor endorsement requires separate approval.

**The checkout enrolls a no-provider-secret fake browser job in source CI only.** `.github/workflows/dojo-e2e.yml` skips it in published mode. The job builds/checks exports, runs package tests/typecheck, scoped Dojo typecheck/lint, identity/Stop regressions, launcher/published-mode/lock checks, native HTTP fake tests, and the deterministic browser lane. The scoped targets are `demo-viewer:test:byteplus-dojo`, `demo-viewer:check:byteplus-dojo-types`, and `demo-viewer:lint:byteplus-dojo`. Enrollment is not a CI-pass claim.

`apps/dojo/scripts/published-mode.js` maps the integration for explicit use but sets `publishedCI: false`: the example imports the adapter from source, while published mode resolves its `@ag-ui/*` dependencies to published releases. This is not published-package browser verification. The example's immutable HMAC capability slots, **eight-cookie limit**, one-hour expiry, and process-local ownership boundaries are described in [examples/README.md](examples/README.md); they are not production login or distributed session storage.

Release/configuration registrations and generated Dojo content remain implementation-owner checks. Do not label pending hosted cases as passed or infer acceptance/publication from enrollment.
