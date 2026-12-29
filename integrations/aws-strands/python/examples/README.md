# AWS Strands Example Server

Demo FastAPI server that wires the Strands Agents SDK into the AG-UI protocol
with support for multiple model providers (OpenAI, Anthropic, Gemini). Each of
the fifteen routes mounts a ready-made agent showing one thing the adapter does:
plain chat, reasoning, citations, multimodal input, backend and frontend tools,
shared state, generative UI, predictive state updates, human-in-the-loop, native
interrupts, a multi-agent graph, and the three A2UI surfaces. The table below is
the list that matters; this sentence is a summary of it.

## Requirements

- Python 3.10 – 3.14 (the project is pinned to `<3.15`)
- Poetry 1.8+ (install with `curl -sSL https://install.python-poetry.org | python3 -`)
- An API key for your chosen model provider (see Environment Variables below)
- (Optional) AG-UI repo running locally so you can point the Dojo at these routes

## Quick start

```bash
cd integrations/aws-strands/python/examples

poetry install
```

Create a `.env` file in this folder (same dir as `pyproject.toml`) so every
example can load credentials automatically:

```bash
# Choose your provider: openai (default), anthropic, or gemini
MODEL_PROVIDER=openai

# Provider API keys (only the one for your chosen provider is required)
OPENAI_API_KEY=your-openai-key
ANTHROPIC_API_KEY=your-anthropic-key
GOOGLE_API_KEY=your-google-key

# Optional overrides
PORT=8000                 # FastAPI listen port

# Override the default model for your provider. Leave it commented out rather
# than blank with a trailing comment: python-dotenv reads `KEY=  # note` as the
# literal comment text, not as an empty value.
# MODEL_ID=

# Comma-separated browser origins to allow. Unset or blank allows every origin;
# a value that was written but names none refuses them all rather than widening.
# CORS_ALLOW_ORIGINS=https://app.example,https://admin.example
```

> Default models per provider: `gpt-5.4` (OpenAI), `claude-sonnet-4-6`
> (Anthropic), `gemini-2.5-flash` (Gemini). Set `MODEL_ID` to override.

## Running the demo server

Either command exposes all mounted apps on `http://localhost:${PORT:-8000}`:

```bash
poetry run dev          # uses the Poetry script entry point (server:main)
# or
poetry run python -m server
```

The root route lists the available demos:

| Route                       | Description                                                     |
| --------------------------- | --------------------------------------------------------------- |
| `/a2ui-dynamic-schema`      | A2UI surfaces composed on the fly                               |
| `/a2ui-fixed-schema`        | A2UI from fixed-layout backend tools                            |
| `/a2ui-recovery`            | A2UI validate-and-retry recovery loop                           |
| `/agentic-chat`             | Simple chat agent with a frontend-only `change_background` tool |
| `/agentic-chat-reasoning`   | Reasoning / thinking event streaming                            |
| `/agentic-chat-citations`   | Answers carrying the sources they came from                     |
| `/agentic-chat-multimodal`  | Multimodal image / document analysis                            |
| `/backend-tool-rendering`   | Backend-executed tools (charts, faux weather) rendered in AG-UI |
| `/agentic-generative-ui`    | Demonstrates `PredictState` + state snapshots for plan tracking |
| `/shared-state`             | Recipe builder showing shared JSON state + tool arguments       |
| `/human-in-the-loop`        | Frontend tool parked in a native Strands wait                   |
| `/interrupt`                | Tool pauses to ask the user for a meeting time                  |
| `/predictive-state-updates` | Document editor driven by streaming tool args                   |
| `/tool-based-generative-ui` | Frontend-rendered tool (`generate_haiku`)                       |
| `/multi-agent`              | Strands graph of agents, streamed as steps                      |

Point the AG-UI Dojo (or any AG-UI client) at these SSE endpoints to see the
Strands wrapper translate provider events into protocol-native messages. Give the
client the final URL, with a trailing slash, such as
`http://localhost:8000/agentic-chat/`. Without the slash the server answers with
a redirect, which `HttpAgent` from `@ag-ui/client` does not follow.

### The Strands harness

Two servers here run a
[Strands harness](https://strandsagents.com/docs/user-guide/harness/) through
`StrandsHarnessAgent`.

**The dojo's harness lane.** `server/harness.py` serves the demos above on a
harness instead of a plain agent: each is the plain demo's own model, prompt,
tools and AG-UI config handed to a harness, with the harness's shell, file
tools, skills and memory off. It leaves out the demos about a model feature
(reasoning, citations, multimodal input) and the multi-agent one, and adds
`/tool-approval`, where the harness's own gate (`interventions="ask"`) asks
before a tool runs. This is what the dojo's "AWS Strands Harness" entry talks
to:

```bash
PORT=8033 poetry run dev-harness   # the port the dojo expects
```

**A harness with its tools on.** `harness_server.py`, beside this README, is one
harness as it comes, shell and file tools included, so it runs commands on the
machine it is started on:

```bash
poetry run python harness_server.py     # http://localhost:8001/
```

It uses the harness's default model, Claude on Amazon Bedrock with this
process's AWS credentials, unless `HARNESS_MODEL` names another
(`anthropic/claude-sonnet-5-5`, `openai/gpt-5.5`, ...). Every shell command and
file write pauses the run for an approval, which the client receives as a
`tool_call` interrupt; `HARNESS_INTERVENTIONS=off` runs them unasked. The file's
docstring lists the rest of its environment.

### Demos that pin their own model

`MODEL_PROVIDER` still selects the provider for every demo. Two of them ask
`model_factory.py` for OpenAI's Responses API on top of that, because the feature
they show is reachable there with the key the dojo already has. The request is
honoured only when the selected provider is `openai`; on the others it is ignored
rather than overriding anything:

- `agentic_chat_citations.py` asks for the Responses API plus the built-in
  `web_search` tool, the one built-in whose annotations Strands maps to
  citations. `create_model` still dispatches on `MODEL_PROVIDER`, so on
  `anthropic` or `gemini` the request is ignored and the run succeeds while
  citing nothing.
- `agentic_chat_reasoning.py` asks for the Responses API with reasoning
  summaries. On `anthropic` the factory requests extended thinking instead and
  `REASONING_*` events still arrive; on `gemini` they do not.

The citations demo also needs `strands-agents>=1.35.0`. This server's
`pyproject.toml` asks for `^1.55.0` and there is no lockfile beside it, so the
version you get is resolved fresh at install time. Earlier releases ship the
Responses model without the URL-citation mapping, and the run then succeeds and
cites nothing there too.

## Environment Variables

| Variable             | Required           | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MODEL_PROVIDER`     | No                 | Model provider: `openai` (default), `anthropic`, or `gemini`                                                                                                                                                                                                                                                                                                                                                                                |
| `MODEL_ID`           | No                 | Override the default model ID for the chosen provider                                                                                                                                                                                                                                                                                                                                                                                       |
| `OPENAI_API_KEY`     | If using OpenAI    | OpenAI API key                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `ANTHROPIC_API_KEY`  | If using Anthropic | Anthropic API key                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `GOOGLE_API_KEY`     | If using Gemini    | Google Gemini API key                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `PORT`               | No                 | Listen port, default 8000. Plain decimal digits, no leading zero or sign, giving 1 to 65535. Anything else is refused at startup naming the variable and the value                                                                                                                                                                                                                                                                          |
| `CORS_ALLOW_ORIGINS` | No                 | Comma-separated browser origins to allow, applied to the dojo app and to every mounted demo. Matched against the `Origin` header exactly; a trailing slash and letter case are repaired, nothing else is validated. Unset or blank allows every origin, the local-development default. A value that was written but names no usable origin refuses every cross-origin request rather than widening. Both cases are reported once at startup |

OpenTelemetry exporters are off, so `OTEL_SDK_DISABLED` and
`OTEL_PYTHON_DISABLED_INSTRUMENTATIONS` need no setting. That is stronger than a
default, though. `server/__init__.py` uses `setdefault`, which an operator value
would survive, but most `server/api/*.py` modules then assign both variables
outright and overwrite whatever you set, so turning telemetry back on means
editing those modules rather than the environment.

### OpenBot run guidance

The Python `agentic_chat` example enables per-run guidance by default and
advertises `openbot.runGuidance` version 1 at
`GET /agentic-chat/capabilities`. Send the current `OpenBot standing role`
and `OpenBot granted tools guidance` in `RunAgentInput.context` on every
run, including tool hand-backs. Omitted or blank values clear that entry.

When a request has no reserved context entries, the adapter accepts
OpenBot's leading `standing-role:` and `granted-tools:` system rows under
the same per-request trust rules. If a request includes either reserved
context entry, it uses context for the entire guidance snapshot.

- With no authorization configured, the example accepts anonymous requests
  and supplies the role as ordinary user text.
- Set `AG_UI_GUIDANCE_TOKEN` to require a bearer credential. Configure the
  OpenBot connection to send it on runs and capabilities discovery. Calls
  with the credential receive both entries in the model instruction channel.
- For keyless deployments, set `AG_UI_TRUSTED_INGRESS=true` only after
  restricting the listener to authorized backends. Use a separate instance
  for public traffic. A configured bearer credential takes precedence.
- Set `AG_UI_RUN_GUIDANCE=false` to use legacy context handling.

Use TLS with authenticated endpoints or an encrypted tunnel for cross-host traffic.

Custom Python endpoints can opt in with
`StrandsAgentConfig(run_guidance=True)` on a single Strands agent with a
stateless model. Provider-managed conversations can retain prior guidance.
Hosts that record model inputs can also capture guidance in their traces.
The `authorize_guidance` callback on `create_strands_app` or
`add_strands_fastapi_endpoint` can authorize guidance from a verified
request identity. Return `False` for anonymous handling or raise an
`HTTPException` to reject the request.

## How it works

- Each `server/api/*.py` file constructs a Strands `Agent`, or a `Graph` of them
  in the multi-agent demo, registers any tools, and wraps it with
  `ag_ui_strands.StrandsAgent`.
- `server/__init__.py` mounts every demo app listed in `server/settings.py`
  as its own sub-application and exposes the `main()` entrypoint that
  `poetry run dev` calls.
- `server/settings.py` holds the demo route table (`DEMO_PATHS`), the `PORT`
  contract, and the CORS allowlist that the dojo app and each mounted demo are
  both given. Adding a demo means adding its module under `server/api/` and its
  path here; `server/__init__.py` derives the mount name and the `server.api`
  attribute from the path rather than keeping a second list.
- The project depends on `ag_ui_strands` via a path dependency (`..`) so you can
  develop the integration and server side-by-side without publishing a wheel.
- `server/model_factory.py` centralises model construction. Set `MODEL_PROVIDER`
  and optionally `MODEL_ID` to switch between OpenAI, Anthropic, and Gemini
  without editing any example file.
