---
name: ag-ui-protocol
description: "Use when implementing or debugging AG-UI protocol events, RunAgentInput, STATE_SNAPSHOT/DELTA, sequential runs on one stream, or mapping SDK types to the frozen 1.0 schema. Covers TypeScript (@ag-ui/core, @ag-ui/client) and Python (ag_ui.core, ag_ui.encoder)."
version: 1.0.0
---

# AG-UI Protocol Skill

## Overview

AG-UI is an event-based protocol that standardizes how AI agents stream to
user-facing apps. An agent accepts a `RunAgentInput` and emits typed events;
clients render them over any transport (SSE, HTTP+Protobuf, custom).

Use this skill for protocol semantics and SDK type locations. For scaffolding
a server or client, also load `ag-ui-build-agent`. For framework integrations
and the Dojo, load `ag-ui-add-integration`. For A2UI generative UI, load
`ag-ui-a2ui-integration`.

## Source of truth

Paths are relative to the [ag-ui](https://github.com/ag-ui-protocol/ag-ui)
repo root. If this skill was installed alone, clone that repository (or open
the GitHub links) to follow schema and SDK references.

| Artifact                 | Path                                                   | Public |
| ------------------------ | ------------------------------------------------------ | ------ |
| Frozen 1.0 JSON Schema   | `spec/1.0/schema.json`                                 | [GitHub](https://github.com/ag-ui-protocol/ag-ui/blob/main/spec/1.0/schema.json) |
| Draft / next schema work | `spec/draft/`                                          | [GitHub](https://github.com/ag-ui-protocol/ag-ui/tree/main/spec/draft) |
| Published prose          | `docs/spec/1.0/` and `docs/spec/draft/`                | [1.0](https://github.com/ag-ui-protocol/ag-ui/tree/main/docs/spec/1.0) · [draft](https://github.com/ag-ui-protocol/ag-ui/tree/main/docs/spec/draft) |
| TS generated types       | `sdks/typescript/packages/core/src/generated/types.ts` | [GitHub](https://github.com/ag-ui-protocol/ag-ui/blob/main/sdks/typescript/packages/core/src/generated/types.ts) |
| Python generated models  | `sdks/python/ag_ui/_generated/models.py` (via `ag_ui.core`) | [GitHub](https://github.com/ag-ui-protocol/ag-ui/blob/main/sdks/python/ag_ui/_generated/models.py) |

Regenerate SDK types from the schema with `pnpm --filter @ag-ui/spec generate`.
Do not hand-edit generated files.

## Packages

| Language   | Install          | Role                                                  |
| ---------- | ---------------- | ----------------------------------------------------- |
| TypeScript | `@ag-ui/core`    | Event types, `RunAgentInput`, `PROTOCOL_VERSION`      |
| TypeScript | `@ag-ui/client`  | `AbstractAgent`, `HttpAgent`, verify/apply/middleware |
| TypeScript | `@ag-ui/encoder` | Stream encoding helpers                               |
| TypeScript | `@ag-ui/proto`   | Protobuf codec                                        |
| Python     | `ag-ui-protocol` | `ag_ui.core` types + `ag_ui.encoder.EventEncoder`     |

Python is **types + encoder only**. There is no Python `AbstractAgent` /
`HttpAgent` run-loop. TypeScript is canonical for client run-loop behavior and
wire format when SDKs disagree.

## `RunAgentInput`

Wire request body for a run. Required fields include `threadId`, `runId`, and
`messages`. Also carries `state`, `tools`, `context`, `protocolVersion`,
`parentRunId`, and resume fields as needed. Match the generated type; do not
invent fields.

## Event families (1.0)

Only run lifecycle is required for a minimal agent. Grow from there.

| Family      | Events                                                                                      |
| ----------- | ------------------------------------------------------------------------------------------- |
| Lifecycle   | `RUN_STARTED`, `RUN_FINISHED`, `RUN_ERROR`, `STEP_STARTED`, `STEP_FINISHED`                 |
| Text        | `TEXT_MESSAGE_START`, `TEXT_MESSAGE_CONTENT`, `TEXT_MESSAGE_END`, `TEXT_MESSAGE_CHUNK`      |
| Tools       | `TOOL_CALL_START`, `TOOL_CALL_ARGS`, `TOOL_CALL_END`, `TOOL_CALL_RESULT`, `TOOL_CALL_CHUNK` |
| State       | `STATE_SNAPSHOT`, `STATE_DELTA` (RFC 6902), `MESSAGES_SNAPSHOT`                             |
| Reasoning   | `REASONING_START`, `REASONING_MESSAGE_*`, `REASONING_ENCRYPTED_VALUE`, `REASONING_END`      |
| Activity    | `ACTIVITY_SNAPSHOT`, `ACTIVITY_DELTA`                                                       |
| Subagents   | `SUBAGENT_STARTED`, `SUBAGENT_FINISHED`, `SUBAGENT_ERROR`                                   |
| Passthrough | `RAW`, `CUSTOM`                                                                             |

### Producer rules that commonly break clients

1. Every `RUN_STARTED` must declare `protocolVersion` (use `PROTOCOL_VERSION`
   from the SDK). See `docs/migrating-to-1-0.mdx`.
2. Omit absent optional fields from JSON — do **not** send `null` for unused
   optionals in 1.0.
3. Close text messages and tool calls before `RUN_FINISHED`.
4. `STATE_SNAPSHOT` replaces state; `STATE_DELTA` patches with JSON Patch.

## Sequential runs on one stream

Authoritative prose: `docs/spec/draft/events/lifecycle.mdx` (and 1.0 mirror).

- One stream may carry several runs.
- Finish the current run (`RUN_FINISHED` or `RUN_ERROR`) before the next
  `RUN_STARTED`.
- Messages accumulate across runs; state persists unless replaced by
  `STATE_SNAPSHOT`.
- Run-scoped tracking (open messages, tool calls, steps, subagents) resets at
  each run boundary.

Client coverage: `sdks/typescript/packages/client/src/verify/__tests__/verify.multiple-runs.test.ts`.

## TypeScript client abstractions

- `AbstractAgent` (`sdks/typescript/packages/client/src/agent/agent.ts`):
  subclasses implement `run(input: RunAgentInput): Observable<BaseEvent>`.
- `HttpAgent` (`.../agent/http.ts`): POSTs to an agent URL and consumes
  SSE/binary. Most integration TypeScript packages subclass `HttpAgent` and
  re-export a thin agent class.

## Workflow

1. Confirm whether you are changing the **schema**, an **SDK**, or an
   **integration**. Schema changes belong under `spec/` with regeneration.
2. Locate the matching event family in `docs/spec/1.0/events/` before coding
   ([GitHub](https://github.com/ag-ui-protocol/ag-ui/tree/main/docs/spec/1.0/events);
   clone https://github.com/ag-ui-protocol/ag-ui if working outside the monorepo).
3. Implement against generated types; run the package tests under the SDK you
   touched. For TypeScript packages, run `pnpm test` via nx in that project. For
   Python SDK changes, run `python -m unittest discover tests` from `sdks/python`.
4. If clients mis-render, check sequential-run ordering, missing
   `protocolVersion`, and null optional fields first.

## When NOT to use

- Adding a Dojo integration or CI matrix → `ag-ui-add-integration`.
- A2UI surfaces / catalogs → `ag-ui-a2ui-integration`.
- .NET-only SDK parity or transport → skills under
  `.github/skills/agui-dotnet-*` or `sdks/dotnet/plugins/ag-ui-dotnet/skills/`.
