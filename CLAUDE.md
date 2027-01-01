# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Every pull request needs a "PMM review" section in its description, and PRs
that change anything visible also need before and after screenshots. Follow
"Pull requests" in `AGENTS.md`.

For requests to add A2UI rendering to AG-UI applications or to scaffold an
AG-UI + A2UI quickstart, use `skills/ag-ui-a2ui-integration/SKILL.md`.

## Local browser tests

Use `node scripts/local-browser/run.mjs protocol-fixture` from the repository
root for the self-contained Chromium protocol fixture. Browser tests on Mac must
run only in isolated Docker containers, including indirect unit-test launches;
never launch a host browser, even headless, or use a host-browser fallback.
This applies to MCP, raw CLI and IDE launches, nested tests, UI and report
viewers, and browser-capable dry runs. Refuse unsupported paths before reading
credentials or starting tools or services.
Missing Docker and unsupported suites fail explicitly. Full Dojo matrix lanes
and native-platform tests are not covered by this fixture command; see
[suite coverage and limitations](scripts/local-browser/README.md).

## Drafts and CI

Run applicable tests locally as you work. Keep your PR in draft while iterating
to defer ordinary CI checks.
Open with `gh pr create --draft` (or `draft=true` in the creation API) and batch
changes before pushing.
Drafts defer ordinary TypeScript/Python checks, .NET and community SDK tests,
integration tests, Dojo, and fork npm preview builds. Security scans, policy
checks, and lightweight merge guards still run. Python preview builds and non-PR push builds still run.
The `required-checks` gate deliberately fails while deferred; a skipped job is
not evidence of validation. This is guidance, not a requirement to open every
PR as a draft, and CI never changes a PR's state.

Mark ready once authorized for review. Only checks applicable to the changed
paths run, including when marked ready without a new commit and on subsequent
pushes. Reopening or editing a ready PR also revalidates it (including base
retargeting). Returning to draft defers new ordinary PR work. The merge gate
requires current head/base/merge-tree metadata and results from its own ready
run; a stale or missing result fails closed. Independent SDK/Dojo workflows
retain their existing path filters and do not become required checks. Ordinary ready pushes
supersede older ready work. Draft events use a separate cancellation group so
a delayed draft event cannot cancel current ready work. Already-running ready
work can continue after conversion to draft until a new ready run supersedes it.

## Common Development Commands

### TypeScript SDK (Main Development)

```bash

# Install dependencies (using pnpm)
pnpm install

# Build all packages
pnpm build

# Run development mode
pnpm dev

# Run linting
pnpm lint


# Run type checking
pnpm check-types

# Run tests
pnpm test

# Format code
pnpm format

# Clean build artifacts
pnpm clean

# Full clean build
pnpm build:clean
```

### Python SDK

```bash
# Navigate to python-sdk directory
cd python-sdk

# Install dependencies (using poetry)
poetry install

# Run tests
python -m unittest discover tests

# Build distribution
poetry build
```

### Running Specific Integration Tests

```bash
# For TypeScript packages/integrations
cd packages/<package-name>
pnpm test

# For running a single test file
cd packages/<package-name>
pnpm test -- path/to/test.spec.ts
```

## High-Level Architecture

AG-UI is an event-based protocol that standardizes agent-user interactions. The codebase is organized as a monorepo with the following structure:

### Core Protocol Architecture

- **Event-Driven Communication**: All agent-UI communication happens through typed events (BaseEvent and its subtypes)
- **Transport Agnostic**: Protocol supports SSE, WebSockets, HTTP binary, and custom transports
- **Observable Pattern**: Uses RxJS Observables for streaming agent responses

### Key Abstractions

1. **AbstractAgent**: Base class that all agents must implement with a `run(input: RunAgentInput) -> Observable<BaseEvent>` method
2. **HttpAgent**: Standard HTTP client supporting SSE and binary protocols for connecting to agent endpoints
3. **Event Types**: Lifecycle events (`RUN_STARTED/FINISHED`), message events (`TEXT_MESSAGE_*`), tool events (`TOOL_CALL_*`), and state management events (STATE_SNAPSHOT/DELTA)

### Repository Structure

- `/sdks/typescript/`: Main TypeScript implementation
  - `/packages/`: Core protocol packages (@ag-ui/core, @ag-ui/client, @ag-ui/encoder, @ag-ui/proto)
- `/integrations/`: Framework integrations (langgraph, mastra, crew-ai, etc.)
- `/apps/`: Example applications including the AG-UI Dojo demo viewer
- `/sdks/python/`: Python implementation of the protocol
- `/docs/`: Documentation site content

### Integration Pattern

Each framework integration follows a similar pattern:

1. Implements the AbstractAgent interface
2. Translates framework-specific events to AG-UI protocol events
3. Provides both TypeScript client and Python server implementations
4. Includes examples demonstrating key AG-UI features (agentic chat, generative UI, human-in-the-loop, etc.)

### State Management

- Uses STATE_SNAPSHOT for complete state representations
- Uses STATE_DELTA with JSON Patch (RFC 6902) for efficient incremental updates
- MESSAGES_SNAPSHOT provides conversation history

### Multiple Sequential Runs

- AG-UI supports multiple sequential runs in a single event stream
- Each run must complete (RUN_FINISHED) before a new run can start (RUN_STARTED)
- Messages accumulate across runs (e.g., messages from run1 + messages from run2)
- State continues to evolve across runs unless explicitly reset with STATE_SNAPSHOT
- Run-specific tracking (active messages, tool calls, steps) resets between runs

### Development Workflow

- Nx is used for monorepo build orchestration
- Each package has independent versioning
- Integration tests demonstrate protocol compliance
- The AG-UI Dojo app showcases all protocol features with live examples

<!-- nx configuration start-->
<!-- Leave the start & end comments to automatically receive updates. -->

# General Guidelines for working with Nx

- When running tasks (for example build, lint, test, e2e, etc.), always prefer running the task through `nx` (i.e. `nx run`, `nx run-many`, `nx affected`) instead of using the underlying tooling directly
- You have access to the Nx MCP server and its tools, use them to help the user
- When answering questions about the repository, use the `nx_workspace` tool first to gain an understanding of the workspace architecture where applicable.
- When working in individual projects, use the `nx_project_details` mcp tool to analyze and understand the specific project structure and dependencies
- For questions around nx configuration, best practices or if you're unsure, use the `nx_docs` tool to get relevant, up-to-date docs. Always use this instead of assuming things about nx configuration
- If the user needs help with an Nx configuration or project graph error, use the `nx_workspace` tool to get any errors
- For Nx plugin best practices, check `node_modules/@nx/<plugin>/PLUGIN.md`. Not all plugins have this file - proceed without it if unavailable.

<!-- nx configuration end-->
