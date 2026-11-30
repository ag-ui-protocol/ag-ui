---
name: ag-ui-add-integration
description: "Use when adding or updating an AG-UI framework integration under integrations/: folder layout, TypeScript HttpAgent client, Dojo agents.ts/menu.ts/env.ts wiring, prep/run-dojo scripts, Playwright e2e, and dojo-e2e.yml CI. Follow CONTRIBUTING.md."
version: 1.0.0
---

# Add an AG-UI Framework Integration

## Overview

Follow `CONTRIBUTING.md` § “Step-by-Step Guide to Adding an Integration PR”.
Reach out / file an issue before large new work. Use existing trees as
templates: `integrations/server-starter/`, `integrations/adk-middleware/`,
`integrations/langgraph/`.

## Required layout

```
integrations/<name>/
├── <lang>/                 # e.g. python/ — package + examples/
│   └── examples/           # Dojo-facing agent servers
└── typescript/             # required even for Python-only backends
    └── src/index.ts        # usually: export class X extends HttpAgent {}
```

Optional `js/` when you already have `typescript/` and want an in-process Node
implementation (see `integrations/adk-middleware/js/`).

## Dojo wiring (IDs must match)

Update these under `apps/dojo/src/`:

1. **`agents.ts`** — object key = integration id; map features → agent
   instances (`HttpAgent` or framework agent).
2. **`menu.ts`** — sidebar `id` (same key), display `name`, enabled features.
   This file is the feature catalog source of truth.
3. **`env.ts`** — env var for the agent URL; default host/port must match the
   example server.

Then scripts under `apps/dojo/scripts/`:

4. **`generate-content-json.ts`** — add an `agentFilesMapper` entry for the
   same id. Without it, content generation exits and Dojo/CI fail. Then run
   `(p)npm run generate-content-json` in `apps/dojo/` and commit
   `apps/dojo/src/files.json`.
5. **`prep-dojo-everything.js`** — install/build only (`uv sync`, `pnpm`
   install, etc.). Plain `uv sync` for example apps (non-frozen on purpose).
6. **`run-dojo-everything.js`** — start the agent; **ports must not collide**;
   wire dojo env vars to that port.

Example servers must bind `0.0.0.0` (or overridable `HOST`) and respect `PORT`.

## Tests and CI

- Every feature listed in `menu.ts` needs an e2e spec under
  `apps/dojo/e2e/tests/<integrationTests>/`.
- Prefer shared helpers in `apps/dojo/e2e/featurePages/` when other
  integrations do; otherwise adapt page objects under `e2e/pages/`.
- Local: from `apps/dojo/`, prep+run with `--only dojo,<id>`, then from
  `apps/dojo/e2e/` set `BASE_URL` (required; no default in
  `playwright.config.ts`) and run your folder:
  `BASE_URL=http://localhost:9999 pnpm test tests/<integrationTests>/`.
- CI: add the integration to the matrix and services in
  `.github/workflows/dojo-e2e.yml`, and register the same suite id in
  `LANES` in `apps/dojo/scripts/published-mode.js` (the lane-table test in
  `published-mode.test.js` fails otherwise).
- Python CI must use pins from `.github/python-toolchain.env` (see
  CONTRIBUTING Step 7). Verify with
  `bash scripts/release/verify-python-toolchain-pins.sh`.

## Checklist (from CONTRIBUTING)

- [ ] `integrations/<name>/` with language + required `typescript/` client
- [ ] examples bind host/port correctly
- [ ] `agents.ts` / `menu.ts` / `env.ts` keys aligned
- [ ] `agentFilesMapper` entry + committed `apps/dojo/src/files.json`
- [ ] prep + run script entries; unique ports
- [ ] e2e specs for every enabled feature
- [ ] `dojo-e2e.yml` matrix + services
- [ ] `LANES` entry in `apps/dojo/scripts/published-mode.js`
- [ ] Optional CODEOWNERS only if co-owning the path

## Workflow

1. Confirm the work is tracked (issue / maintainer assignment) for non-trivial
   integrations.
2. Copy the closest existing integration; keep the TypeScript client thin.
3. Wire Dojo IDs end-to-end before polishing agent logic.
4. Add e2e, then CI. Do not open a “ready” PR without tests for listed
   features.

## When NOT to use

- Protocol-only or single-file agent samples → `ag-ui-protocol` /
  `ag-ui-build-agent`.
- A2UI-only wiring → `ag-ui-a2ui-integration`.
- .NET SDK plugin skills → `sdks/dotnet/plugins/ag-ui-dotnet/`.
