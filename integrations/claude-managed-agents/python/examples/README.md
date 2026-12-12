# Claude Managed Agents examples

A FastAPI server with one AG-UI endpoint per Dojo feature, each backed by a managed agent.

## Setup

```bash
cd integrations/claude-managed-agents/python/examples
uv sync
export ANTHROPIC_API_KEY=sk-ant-...   # or ANTHROPIC_AUTH_TOKEN
uv run python setup.py               # provisions an environment plus one agent per feature (idempotent)
uv run dev                           # http://localhost:8025
```

Setup writes the provisioned IDs to `.managed-agents.json` (gitignored). It reuses existing agents by name and does not modify them. To apply prompt changes from `agents.py`, archive the agent and re-run setup.

## Connect OpenBot

Provision the example with the default Claude Sonnet 5.5 model. Start the server
with `AG_UI_GUIDANCE_TOKEN` set to a secret and use that same value in the Bot's
**Key** field. Set its AG-UI endpoint to `http://localhost:8025/agentic_chat` for a
local server. Older provisioned agents may use a model without `system.message`
support. To switch an existing example to Sonnet 5.5, archive the old example
agent, rerun setup, and start a new session.

```bash
curl -fsS -H "Authorization: Bearer $AG_UI_GUIDANCE_TOKEN" \
  http://localhost:8025/agentic_chat/capabilities
```

With a supported model, the response is
`{"custom":{"openbot.runGuidance":{"version":1}}}`. With the token configured,
both run and discovery require it. Leave it unset to run the ordinary Dojo
example with guidance disabled. Health checks remain available in either mode.

## Routes

| Route                       | Feature                             |
| --------------------------- | ----------------------------------- |
| `/agentic_chat`             | Simple chat                         |
| `/backend_tool_rendering`   | `get_weather` backend tool          |
| `/human_in_the_loop`        | Frontend `generate_task_steps` tool |
| `/tool_based_generative_ui` | Frontend `generate_haiku` tool      |
