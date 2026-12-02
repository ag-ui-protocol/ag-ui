# Claude Agent SDK Examples

Examples for AG-UI Dojo.

## Running the Server

```bash
# Install dependencies
cd ../
pip install -e .

# Start server
cd examples
ANTHROPIC_API_KEY=sk-ant-xxx python server.py
```

Server runs on **http://localhost:8019**

## Testing with Dojo

```bash
# In another terminal
cd /path/to/ag-ui/apps/dojo
pnpm dev
```

Open http://localhost:3000 and select "Claude Agent SDK"

## Features

### Agentic Chat

Basic conversation with Claude's built-in tools enabled.

**Try:** "Create a Python hello world script"

For trusted per-run OpenBot guidance, set `AG_UI_GUIDANCE_TOKEN` on the
example server and send it as a bearer credential on each request. A deployment
whose ingress is already restricted to authorized callers can set
`AG_UI_TRUSTED_INGRESS=true` instead. The token takes precedence when both are set.
Run public and restricted deployments with separate session storage.

`GET /agentic_chat/capabilities` advertises `openbot.runGuidance` v1 to trusted
callers using the same authorization as `POST /agentic_chat`. OpenBot then sends
the standing role and tool guidance in AG-UI `context`. The adapter applies them
to Claude's system prompt. When the request has no
reserved context entries, a trusted caller can supply these values in leading
system messages tagged `standing-role:` and `granted-tools:`. Each call uses the
current request's guidance, so leaving a value out of the active format clears
it. Anonymous callers receive no v1 declaration, and anonymous runs discard
reserved guidance.

Claude SDK recovery supports one pending frontend tool call at a time. A model
response with multiple pending frontend calls can fail the run.

Run guidance restarts the Claude worker when it resumes a thread so it can use
that run's prompt. Keep Claude session persistence enabled. If you set
`CLAUDE_CONFIG_DIR`, use the same directory for the Python server and the Claude
worker so the adapter can find the saved session.
Guided resumes use the original session. They reject fork, rewind, and
continue-latest options.

Claude Code records the outbound system prompt in `api-request-shape` entries
in its native session files, including the role and tool guidance active on
each request. A configured SDK session store also receives those records. The
adapter omits reserved guidance from its AG-UI message snapshots.

On resume, changes to the role, tool guidance, ordinary context, or state that
the adapter renders change the system prompt. Every earlier thinking block
bound to the old prompt then fails the prefix check on models with preserved
thinking. The mismatch occurs regardless of how the API handles it. The API may
return HTTP 400 and the CLI can retry without those blocks, as observed on
Fable 5.2. The API may also accept the request and pass stale thinking to the
model. Changing the prompt also prevents reuse of the previous prompt cache
prefix. [Anthropic's thinking prefix checks](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks)

#### Anonymous role gateway experiment

An experimental gateway added the anonymous role as user text on each outgoing
model request. The role stayed out of the SDK's saved conversation. On Claude
Fable 5.2 with strict thinking-prefix checks enabled, removing a previous role
invalidated the thinking block signed against it. Anthropic returned HTTP 400.
The Claude Agent SDK retried without that thinking block, and the run finished.
On the tool hand-back, the retry carried the original result and AG-UI emitted
one tool-result event. Role edits and clearing can therefore add a retry and
discard the affected thinking. [Anthropic's thinking prefix checks](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks)

### Backend Tool Rendering

Claude with custom `get_weather` tool - demonstrates backend tool calling.

**Try:** "What's the weather in San Francisco?"
