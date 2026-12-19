---
name: ag-ui-build-agent
description: "Use when scaffolding or implementing an AG-UI agent server or client: minimal FastAPI/SSE Python producers, TypeScript HttpAgent subclasses, create-ag-ui-app quickstarts, or copying integrations/server-starter."
version: 1.0.0
---

# Build an AG-UI Agent

## Overview

An AG-UI agent is any HTTP endpoint that accepts `RunAgentInput` and streams
typed events back. Prefer the in-repo starters over inventing a new shape.

## Starters and docs

| Path                                        | Use                                                            |
| ------------------------------------------- | -------------------------------------------------------------- |
| `integrations/server-starter/`              | Minimal agent (Python example server + TS `HttpAgent` client)  |
| `integrations/server-starter-all-features/` | Broader feature demos                                          |
| `docs/quickstart/server.mdx`                | Server quickstart                                              |
| `docs/quickstart/clients.mdx`               | Client quickstart                                              |
| CLI                                         | `npx create-ag-ui-app@latest` (`sdks/typescript/packages/cli`) |

## Python producer (minimal)

Package: `ag-ui-protocol` → `ag_ui.core` + `ag_ui.encoder`.

Reference implementation:
`integrations/server-starter/python/examples/example_server/__init__.py`.

Pattern:

1. FastAPI `POST /` accepting `RunAgentInput`.
2. Build `EventEncoder(accept=request.headers.get("accept"))`.
3. Yield encoded events in order:
   - `RunStartedEvent` with `protocol_version=PROTOCOL_VERSION`
   - text triad: `TEXT_MESSAGE_START` → `TEXT_MESSAGE_CONTENT` → `TEXT_MESSAGE_END`
   - `RunFinishedEvent`
4. Return `StreamingResponse` with the encoder's content type.
5. Bind `0.0.0.0` and respect `PORT` when used as a Dojo backend.

Omit unused optional fields (do not send JSON `null` for them).

## TypeScript client

```ts
import { HttpAgent } from "@ag-ui/client";

export class MyAgent extends HttpAgent {}
```

See `integrations/server-starter/typescript/src/index.ts`. Point `HttpAgent` at
the producer URL. For in-process agents, subclass `AbstractAgent` and implement
`run(input): Observable<BaseEvent>` instead of HTTP.

Key packages: `@ag-ui/core`, `@ag-ui/client`, optionally `@ag-ui/encoder` /
`@ag-ui/proto`.

## Workflow

1. Decide producer language and whether you need Dojo registration (if yes,
   also follow `ag-ui-add-integration`).
2. Copy `server-starter` rather than inventing event ordering. In this repo
   it lives at `integrations/server-starter/`. Downstream (skills-only
   install), clone or browse
   https://github.com/ag-ui-protocol/ag-ui/tree/main/integrations/server-starter
   — or scaffold with `npx create-ag-ui-app@latest`.
3. Declare `protocolVersion` on every `RUN_STARTED`.
4. Verify with a client: stream shows lifecycle + message events, then
   `RUN_FINISHED`.
5. Grow features (tools, state, interrupts) using Dojo demos and
   `docs/concepts/` — still emit valid event sequences from
   `ag-ui-protocol`.

## When NOT to use

- Protocol field semantics only → `ag-ui-protocol`.
- New framework folder under `integrations/` + Dojo/CI → `ag-ui-add-integration`.
- A2UI rendering → `ag-ui-a2ui-integration`.
