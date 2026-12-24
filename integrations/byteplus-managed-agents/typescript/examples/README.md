# BytePlus Managed Agents Server Example

**This is a server-only, single-process example with explicit authentication, session, tool and cancellation boundaries.** The browser connects to Dojo; Dojo sends an application identity token to this server; only this server holds `ARK_API_KEY`.

## Local Fake

**No account, provider credential or billable inference is needed.** Install the repository's pinned dependencies first. From the repository root:

```bash
pnpm exec nx run @ag-ui/byteplus-managed-agents:build
BYTEPLUS_MANAGED_AGENTS_FAKE=1 node apps/dojo/scripts/run-dojo-everything.js --only byteplus-managed-agents-typescript,dojo-dev
```

The orchestrator creates an ephemeral application signing secret shared by Dojo and the example. It starts the example on **127.0.0.1:8032** and Dojo on **localhost:9999**. Playwright's existing global setup starts aimock and mounts the BytePlus native Session fake. For an interactive fake session, start aimock separately with the existing `apps/dojo/e2e/aimock-standalone.ts` entry point.

Visit `/byteplus-managed-agents-typescript/feature/agentic_chat`. The fake implements native readiness comments, sessions, paginated history, pending tools, approval decisions and explicit interruption. It does not establish hosted-provider compatibility.

**The fake enforces only the demo's supported native policy subset.** It requires an explicit disabled-default basic toolset and permits only an optional `bash` override with `always_ask`. Disabled bash cannot emit a permission request; inherited tools, automatic approval and unsupported policies fail session creation. This is not full provider policy conformance.

The fake accepts **one event per POST and text-only user content**, validates payloads before recording receipts, and dispatches a previously accepted event ID at most once. It enforces the session's registered custom tools and distinguishes custom-tool results from native permission decisions. These are intentionally limited demo contracts, not provider batching or multimodal restrictions.

Browser suite:

```bash
BYTEPLUS_MANAGED_AGENTS_FAKE=1 BASE_URL=http://localhost:9999 pnpm --dir apps/dojo/e2e exec playwright test tests/byteplusManagedAgentsTypescriptTests/features.spec.ts
```

**Prerequisite:** separately install the existing `apps/dojo/e2e` package dependencies and Chromium. The browser launcher starts both application services; Playwright global setup starts aimock. It stops only its own processes:

```bash
NX_TASK_TARGET_PROJECT=demo-viewer pnpm exec nx exec -- node "$PWD/apps/dojo/scripts/test-byteplus-managed-agents.js"
```

The browser launcher uses the fake unless `BYTEPLUS_BROWSER_LIVE_TESTS=1` explicitly selects potentially billable hosted calls.

**The general all-services launcher skips unconfigured BytePlus and continues other services.** Explicit `--only` / `--include byteplus-managed-agents-typescript` selection fails before launching any services if required configuration is missing or invalid. Only explicit `BYTEPLUS_MANAGED_AGENTS_FAKE=1` selects fake service configuration; missing live settings never silently fall back to it.

## Live Configuration

**Live calls are explicit and potentially billable.** This example does not provision, activate or modify agents, environments, models, accounts or projects. Configure existing resources with the intended project-scoped API key, preserving the chosen account, model and agent versions. Hosted test invocations require `BYTEPLUS_PROJECT` as an explicit operator scope declaration; it does not select a project on the Session API. Verify that the supplied key, agents and environment belong to that authorized project.

Required environment variables:

| Variable | Purpose |
| --- | --- |
| `ARK_API_KEY` | Server-only BytePlus Session API credential |
| `BYTEPLUS_ENVIRONMENT_ID` | Existing native environment |
| `BYTEPLUS_MANAGED_AGENT_IDS` | JSON object mapping feature names to existing agent IDs |
| `BYTEPLUS_DOJO_AUTH_SECRET` | At least 32 random characters, shared only by the two application servers |
| `BYTEPLUS_MANAGED_AGENTS_TYPESCRIPT_URL` | Dojo's server-side example URL, default `http://localhost:8032` |

Optional: `HOST`, `PORT`, `BYTEPLUS_MANAGED_AGENTS_BASE_URL` (operator-controlled, default official Southeast Asia endpoint), `BYTEPLUS_ENABLE_SHARED_STATE=1`, and `BYTEPLUS_AGENT_VERSION`. The executable validates the version as a **positive safe integer**; omission leaves the native version unpinned. Use `createExampleServer` programmatically to inject secret management, persistent stores and distributed leases.

Each configured agent should have matching trusted instructions:

| Feature | Agent Instructions And Behavior |
| --- | --- |
| `agentic_chat` | Concise multi-turn chat. Call `change_background` only when requested. |
| `tool_based_generative_ui` | Call `generate_haiku` using the browser-provided schema; do not repeat the displayed poem as text. |
| `backend_tool_rendering` | Call `get_weather` for weather questions. Results are clearly deterministic example data, not live forecasts. |
| `human_in_the_loop` | Request only `bash` with `printf AGUI_APPROVAL_PROBE`. Stop after denial. The UI explicitly answers the native permission interrupt. |
| `shared_state` | Read `ag_ui_read_state`, then commit the complete recipe with `ag_ui_commit_state` and the returned revision. Never infer state from sandbox files. |

Built-ins are explicitly disabled for every demo except the approval demo, which enables only `bash` with `always_ask`. No automatic confirmation handler exists. Native overrides replace the tool catalog; this example intentionally excludes inherited MCP and other tools.

**Backend and frontend custom-tool descriptions must be strings of 1-10,000 characters containing at least one non-whitespace character.** Empty, whitespace-only, non-string, or oversized descriptions fail with `INVALID_TOOL_DESCRIPTION` before native session creation.

## Authentication

**`principalScope` is resolved only by `ServerOptions.authenticate(req)`, never JSON, `forwardedProps`, a thread ID or an unsigned header.** The executable verifies HMAC application tokens. Dojo issues immutable, uniquely named HttpOnly, SameSite=Strict capability-cookie slots so concurrent cookie-less responses retain both owners instead of overwriting one identity. It accepts at most **eight capability cookies** per request; invalid/expired slots are cleared, and cookie names or thread IDs never prove ownership.

Capabilities expire after **one hour** without automatic renewal; per-principal cached handlers expire with them. Existing threads select their owner only from verified capabilities, with a stable default for unknown threads. A shared **process-local** runner retains ownership across handler recreation; separate runner instances do not isolate process-global storage. Expired credentials do not regain retained threads. The alternate `copilotkitnext` route rejects this integration. This is not production login or distributed storage: replace it with your authenticated identity provider, and never expose the signing secret or mint arbitrary users' tokens for browser callers.

The handler cache retains at most **128 least-recently-used entries**. Eviction permits recreation without releasing thread ownership; cookie-less discovery does not permanently consume all handler slots. This cache bound is not per-caller rate limiting.

Authenticate every run and cancellation. The server namespaces storage and leases by feature, and the adapter scopes sessions by trusted principal, configured agent and thread. Browser-controlled configuration is discarded; frontend tool names are allowlisted; JSON bodies, histories, tool counts and recipe state are bounded. Cross-origin browser calls are rejected by default.

**Default stores and leases are process-local.** `FileSessionStore(directory)` schema-validates records on read/write, caps serialized records at **32 MiB**, and atomically replaces files. Invalid/oversized records fail rather than silently resetting a binding. File-store handles for the same physical directory share a process-local `withSessionLease`, including path aliases. When injecting one into `createExampleServer`, pass both `sessionStore: store` and `withSessionLease: store.withSessionLease`; the server otherwise supplies its own lease.

File persistence does **not** coordinate separate processes. Production deployments need retention limits, transactional shared storage, distributed leases, resource quotas, rate limiting and application-specific authorization. Explicit cancellation targets an active run on this process; route it to the owning process or add an authorized distributed cancellation service for replicas.

## Cancellation And Resume

`POST /<feature>` accepts validated public `RunAgentInput` and returns AG-UI SSE. `GET /health` reveals only enabled features.

**Disconnect detaches HTTP delivery only.** The server keeps draining the bounded native run so cancellation remains available; it never interprets navigation or local fetch abort as permission to stop cloud work.

`POST /<feature>/cancel` accepts `{ "threadId": "...", "runId": "..." }` under the same application identity. **202 means cancellation requested, not confirmed.** For submitted native work, the attached SSE run reports `outcome.type: "cancelled"` only after native idle acknowledgement; unconfirmed cancellation is an error. Definitely unattempted work can be cancelled before submission only when required rollback/checkpoints succeed.

**Dojo Stop is asynchronous and does not detach the original run stream.** Chat/sidebar UI waits for native acknowledgement; failed submissions or lost responses show **Retry Stop** for the same thread/run, without automatic retry or fabricated cancellation. Concurrent submissions coalesce and foreign/stale scope is rejected. If delivery disconnects without a terminal event, **Stop disconnected run** retains the remote scope across UI remounts on the same agent instance, not a full-page reload. Retrying Stop does not resubmit a prompt, tool result, or approval; disconnected delivery cannot confirm native completion.

After a Dojo-to-example transport failure **without a terminal event**, the runtime retains the authorized cancellation target for **one hour**, with at most **128 unresolved runs**. New runs cannot overwrite unresolved thread targets or evict them for capacity. A matching `RUN_FINISHED` or streamed `RUN_ERROR` whose code is not `"abort"` clears the Dojo target; an HTTP 202 or local transport-error finalization does not. The example removes its active-run entry when the adapter stream completes or errors, not when HTTP delivery disconnects. Recover native state before reusing an unresolved thread. Stream-close waits are bounded, but an injected transport must still dispose of its own resources.

**A definitively rejected request does not reserve an unresolved run.** The example marks known pre-admission HTTP errors with `code: "BYTEPLUS_REQUEST_REJECTED"`, including capacity rejection (503). Custom endpoints must return this code in a JSON object with **`Content-Type: application/json`** and an HTTP error status (400-599). For example:

```http
HTTP/1.1 503 Service Unavailable
Content-Type: application/json

{"code":"BYTEPLUS_REQUEST_REJECTED","error":"Example run limit reached"}
```

Before any SSE event arrives, Dojo recognizes this rejection and releases the scope so the same thread can retry. The same JSON served as `text/plain` is **not recognized**: the client retains it as a string, so Dojo keeps the Stop target and blocks same-thread retry. Custom endpoints must emit this code only when the request caused no run admission or native work.

Without a terminal event, a bare status code, unrecognized gateway response, lost response, or transport failure after streaming begins leaves acceptance or completion unknown and retains the conservative Stop target. This is distinct from a streamed non-abort `RUN_ERROR`, which clears the target as described above.

Turn/Stop deadlines include startup binding lookup. Submitted cancellation requires the accepted interrupt's echo followed by current `end_turn` idle; later running/rescheduled status invalidates that acknowledgement. Unknown binding state is never treated as definitely unsubmitted merely because lookup stalls.

**At most one unseen user message is accepted per run**, including initial creation. `MULTIPLE_NEW_USER_MESSAGES` rejects before native work, persistence writes, state updates, or continuation-result mutation; submit extra prompts separately.

Frontend calls park with pending call IDs and resume through matching `role: "tool"` results. **The same request may include that next user prompt:** results are posted/checkpointed first, then the native continuation drains to `end_turn` before the prompt is posted. Further unanswered actions return `CONTINUATION_REQUIRES_ACTION` without posting that prompt; resolve them first. Accepted results are not resent with the follow-up. Native approvals instead use:

```typescript
resume: [{
  interruptId: pendingNativeCallId,
  status: "resolved",
  payload: { allow: false, denyMessage: "Denied explicitly by the user." },
}]
```

**Failed approval submissions remain visible even when CopilotKit fulfills its promise.** The same agent instance retains attempted decision IDs and prevents remounted stale interrupts from resending them. **Reconnect to runtime history** explicitly replays the application runtime without resubmission; a started run lacking a terminal event makes replay fail. Complete replay still does not confirm native acceptance. Check the existing native session before recovery. Attempt memory is not preserved by full-page reload.

The adapter checkpoints approval ambiguity **before sending the confirmation**, including across process restarts. Only a valid acceptance receipt or matching history clears that fence; a definitely uninvoked attempt can roll it back. An uncertain approval is never automatically resent.

Shared state is **off by default** and uses strict recipe validation and revision-checked native tools, not fabricated provider state. The fake orchestrator explicitly enables it for the browser lane.

**Distinguish definitely unattempted work from uncertain delivery.** Pending creation is retryable only with persisted `creationAttempted: false`; `true` or a missing legacy flag returns `SESSION_CREATION_AMBIGUOUS`. Only a newly inserted prompt whose transport was never invoked is rolled back. Actual uncertain user delivery remains fenced by `USER_MESSAGE_DELIVERY_AMBIGUOUS`, blocking prompts, state changes, and action deliveries until history confirms the write. Stop during an outstanding native receipt returns `CANCELLATION_DURING_DELIVERY`, not confirmed cancellation.

Failed creation/user rollback or checkpoint persistence returns **`PERSISTENCE_CHECKPOINT_FAILED`, never falsely cancelled**. Stored pending/ambiguous fences remain conservative: fix storage and reconcile application records, never blindly retry or automatically replace the conversation.

Canonical text/reasoning history suppresses late preview starts/deltas for the same ID. Recovered running children are announced once in the current stream before attributed live events or terminal lifecycle events, parents first; completed historical lifecycles are not replayed as new invocations.

## Checks

```bash
pnpm exec nx run @ag-ui/byteplus-managed-agents:typecheck
pnpm exec nx run @ag-ui/byteplus-managed-agents:test
pnpm exec nx run @ag-ui/byteplus-managed-agents:test:exports
```

The example tests cover caller isolation, server-only configuration, frontend continuation, explicit denial, backend tools, disconnect versus cancellation and recipe commits. Dojo's native HTTP fake tests and browser lane are separate checks.

The deterministic suites cover persistence-failure reporting, identity isolation, native pending-action sequencing and cancellation/recovery. Fake browser regressions verify failed Stop, explicit Retry Stop, original-stream cancellation, conversation reuse, and concurrent capability owners. Hosted tests require separate authorization; native approval decisions are never automatic.

**The fake browser CI job is source-only**, skipped in published mode by `dojo-e2e.yml`. It now runs package tests/typecheck, exports after build, scoped Dojo typecheck/lint, identity/Stop regressions, launcher/published-mode/lock checks, native HTTP fake tests, and the browser lane without provider secrets. `published-mode.js` uses `publishedCI: false`: the example imports the source adapter while its `@ag-ui/*` dependencies resolve to published releases. Enrollment is not CI success or published-package browser verification.

Run the scoped regressions and native fake checks through Nx:

```bash
pnpm exec nx run demo-viewer:test:byteplus-dojo
pnpm exec nx run demo-viewer:check:byteplus-dojo-types
pnpm exec nx run demo-viewer:lint:byteplus-dojo
pnpm exec nx run demo-viewer:test:published-mode -- scripts/launchers.test.js scripts/check-protocol-locks.test.js
COPILOTKIT_TELEMETRY_DISABLED=true NX_TASK_TARGET_PROJECT=demo-viewer pnpm exec nx exec -- pnpm --dir "$PWD/apps/dojo" exec tsx --tsconfig e2e/tsconfig.byteplus-managed-agents.json --test e2e/byteplus-managed-agents-fake.test.ts
```

Native tool policy follows the official [Tools documentation](https://ai.byteplus.com/ark/region:ap-southeast-1/docs/tools). Session and continuation behavior follows [Session Event Stream](https://ai.byteplus.com/ark/region:ap-southeast-1/docs/session-event-stream) and [Send Session Event](https://ai.byteplus.com/ark/region:ap-southeast-1/docs/send-event-api).
