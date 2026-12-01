# Pydantic AI AG-UI Examples

This directory contains example usage of the AG-UI adapter for Pydantic AI. It provides a FastAPI application that demonstrates how to use the Pydantic AI agent with the AG-UI protocol.

## Features

The examples include implementations for each of the AG-UI dojo features:

- Agentic Chat
- Human in the Loop
- Agentic Generative UI
- Tool Based Generative UI
- Shared State
- Predictive State Updates

## Setup

1. Install dependencies:

   ```bash
   uv sync
   ```

2. Run the development server:
   ```bash
   uv run dev
   ```

## Usage

Once the server is running, launch the frontend dojo with:

```bash
cd ../../../
pnpm install
pnpm dev
```

and view it at http://localhost:3000.

By default, the agents can be reached at:

- `http://localhost:9000/agentic_chat` - Agentic Chat
- `http://localhost:9000/agentic_generative_ui` - Agentic Generative UI
- `http://localhost:9000/human_in_the_loop` - Human in the Loop
- `http://localhost:9000/predictive_state_updates` - Predictive State Updates
- `http://localhost:9000/shared_state` - Shared State
- `http://localhost:9000/tool_based_generative_ui` - Tool Based Generative UI

## Per-run guidance

`/agentic_chat` accepts the `OpenBot standing role` and
`OpenBot granted tools guidance` entries in the AG-UI `context` array. Send
the current entries on each request, including tool-result hand-backs and
native resume. Leave an entry out or send a blank value to clear it. The route
advertises `openbot.runGuidance` version 1 at `GET /agentic_chat/capabilities`.
Pydantic AI's server-owned prompt mode strips client system messages,
including legacy tagged guidance.

For a custom FastAPI server, see [the receiver helper](server/run_guidance.py)
and [how the example mounts it](server/__init__.py). The helper wraps
Pydantic AI's `AGUIAdapter` for this example.

- Set `AG_UI_GUIDANCE_TOKEN` to require that bearer token on both routes.
  Authenticated runs receive both entries as additional agent instructions.
- For keyless use, set `AG_UI_TRUSTED_INGRESS=true` only on a listener with
  access controls that restrict both routes to authorized callers.
- By default the listener accepts anonymous calls and supplies only the role
  as ordinary user guidance.
- Set `AG_UI_RUN_GUIDANCE=false` to disable guidance and its capability
  declaration. A configured bearer token still protects the chat route.

Run the endpoint tests with `uv run --locked python -m unittest discover -s tests`.
