# ag-ui-claude-agent-sdk

Implementation of the AG-UI protocol for the Anthropic Claude Agent SDK (Python).

## Installation

```bash
pip install -e .
```

## Usage

The adapter manages the SDK lifecycle internally — just call `adapter.run(input_data)`:

```python
from ag_ui_claude_sdk import ClaudeAgentAdapter, add_claude_fastapi_endpoint

adapter = ClaudeAgentAdapter(name="my_agent", options={"model": "claude-haiku-4-5"})
add_claude_fastapi_endpoint(app=app, adapter=adapter, path="/my_agent")
```

## Features

- **Full lifecycle management** - Handles client pooling, message extraction, and event translation internally
- **Interrupt support** - Call `adapter.interrupt()` to stop a running query
- **Dynamic frontend tools** - Client-provided tools automatically added as MCP server with auto-granted permissions
- **Frontend tool halting** - Streams pause after frontend tool calls for client-side execution (human-in-the-loop)
- **Streaming tool arguments** - Real-time TOOL_CALL_ARGS emission as JSON arguments stream in
- **Bidirectional state sync** - Shared state management via ag_ui_update_state tool
- **Context injection** - Context and state injected into prompts for agent awareness
- **Event cleanup** - Hanging events (tool calls, reasoning blocks) automatically closed on stream end
- **Custom tools via MCP** - Define custom tools using Claude SDK's @tool decorator
- **Forwarded props** - Per-run option overrides with security whitelist (`ALLOWED_FORWARDED_PROPS`). `forwarded_props` keys starting with `openbot` (such as `openbotRun` or `openbotThreadId`) are host metadata: they are never applied to Claude options and are dropped without a warning (debug log only). Any other key not in the whitelist is dropped with a warning.

## Examples

The integration includes 5 example agents:

| Route                       | Description                    | Features                                         |
| --------------------------- | ------------------------------ | ------------------------------------------------ |
| `/agentic_chat`             | Basic conversational assistant | Simple chat                                      |
| `/backend_tool_rendering`   | Weather tool (backend MCP)     | Backend tool execution, tool rendering           |
| `/shared_state`             | Recipe collaboration           | Bidirectional state sync, ag_ui_update_state     |
| `/human_in_the_loop`        | Task planning with approval    | Frontend tools, step tracking, approval workflow |
| `/tool_based_generative_ui` | Frontend tool rendering        | Dynamic frontend tools, generative UI            |

## Running the Examples

```bash
# Install dependencies
cd integrations/claude-agent-sdk/python
pip install -e .

# Start server (port 8019)
cd examples
ANTHROPIC_API_KEY=sk-ant-xxx python server.py

# Start Dojo (in another terminal)
cd apps/dojo
pnpm dev
```

Visit **http://localhost:3000** and select **"Claude Agent SDK (Python)"**

## Keeping quiet runs alive (heartbeat)

A tool that takes minutes (submitting a job to a cluster and waiting for it, say) leaves the run
with nothing to stream. Hosts, proxies and load balancers commonly treat a silent stream as dead
and cut it. While a run is open and no event has been sent for `heartbeat_interval` seconds, the
adapter sends a keepalive:

```json
{ "type": "CUSTOM", "name": "claude:heartbeat", "value": {} }
```

Subscribers should ignore unrecognized `CUSTOM` event names. Treat `claude:heartbeat` as a
transport keepalive only. It carries no information about tool progress.
It is never sent before `RUN_STARTED` or after `RUN_FINISHED`/`RUN_ERROR`, and it never delays or
reorders the run's own events.

| Setting                                          | Effect                                                      |
| ------------------------------------------------ | ----------------------------------------------------------- |
| `ClaudeAgentAdapter(..., heartbeat_interval=15)` | Seconds of quiet before a keepalive. Wins over the env var. |
| `AG_UI_HEARTBEAT_SECONDS=15`                     | Same, when the constructor does not set it.                 |
| default                                          | 30 seconds.                                                 |
| `0` (either way)                                 | Off.                                                        |

Any other value must be at least 1 second and at most 2147483.647 seconds (about 24.8 days, the
TypeScript adapter's limit). `heartbeat_interval` takes any real number except a `bool`.
`AG_UI_HEARTBEAT_SECONDS` takes plain decimal seconds only (`15`, `2.5`): no sign, exponent,
`0x`/`0b`/`0o` prefix, `_` separator or non-ASCII digit, so the TypeScript adapter reads the same
value the same way. Surrounding whitespace is ignored, and an empty or blank variable counts as
unset (the default applies). Anything else, a negative, non-finite or non-numeric value (a string
or `True` included), makes the constructor raise `ValueError`. The interval is read once, when the
adapter is constructed, so changing `AG_UI_HEARTBEAT_SECONDS` later has no effect on that adapter.

Pick an interval below the shortest idle timeout between the agent and the browser. A `CUSTOM`
event is used rather than an SSE comment (`: keep-alive`) because a comment only keeps the
connection busy: it never reaches an AG-UI client as an event, so a host that watches for events
rather than bytes would still see a silent run. The name is exported as
`ag_ui_claude_sdk.HEARTBEAT_EVENT_NAME` if a frontend wants to filter it.

On the legacy client bridge (`legacy_to_be_removed_runAgentBridged` in `@ag-ui/client`), every
`CUSTOM` event becomes a `MetaEvent` with the same name and value, and heartbeats are no exception:
legacy consumers receive `MetaEvent` `claude:heartbeat` and should ignore names they do not know.
The bridge is shared by every integration, so it does not single heartbeats
out.

### Query timeout (`query_timeout_seconds`)

`query_timeout_seconds` (default `300`) caps how long a whole query may take, from the moment the
adapter starts reading the Claude SDK's response. It caps the query's total duration, not silence:
heartbeats do not extend it, and a run that is still streaming is cut all the same. When the cap
runs out the run ends with `RUN_ERROR` ("Query timed out after …s"). A deployment whose tool calls
can take longer than that should pass a larger value, or `None` or `0` for no cap. A negative, NaN
or infinite value, a `bool`, a non-number, or a value above 2147483.647 (the TypeScript adapter's
maximum) raises `ValueError` when the adapter is built.

## Files with OpenBot

When OpenBot runs the agent as a connected Bot, the adapter can move files between the agent's
working directory and the conversation over OpenBot's file route:

- **Sending a file it has on disk.** OpenBot's `send_file` frontend tool takes a file's contents,
  or the `fileId` of a file the Bot's harness uploaded to OpenBot. The model cannot upload (it
  holds neither the token nor the run's signed statement), so the adapter does: Claude is offered
  `send_file` with a `path` as well, the adapter streams that file to OpenBot, and OpenBot's
  `send_file` is sent `{"fileId": "…"}`. Large and binary files go this way without being put in
  the model's arguments. OpenBot still decides what it takes: it refuses a file over the size limit
  for its kind (413), and a picture it cannot show or a misnamed Office file (415).
- **Reading a file the person attached.** Claude is offered `openbot_download_attachment`, which
  saves the bytes of a file on a message of the conversation under the working directory, so
  Claude can open it with its other tools.

### What the adapter needs

| Setting                                           | Meaning                                                                                                                                                |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `OPENBOT_URL` (or `openbot_url=`)                 | The OpenBot server, such as `https://openbot.example` (the same server as `POST /api/agent-tools/call`).                                               |
| `OPENBOT_TOOL_URL`                                | Fallback when `OPENBOT_URL` is not set: OpenBot is that `/call` URL without `/api/agent-tools/call` (or its origin, with a warning, for another path). |
| `OPENBOT_AGENT_TOKEN` (or `openbot_agent_token=`) | The Bot's own callback token, the one OpenBot shows when the Bot is connected. Sent as `x-openbot-agent-token`.                                        |

Use the Bot's own callback token. With it OpenBot's signed statement of a run
(`forwardedProps.openbotRun`, sent as `x-openbot-run`) lasts 12 hours, and OpenBot offers the Bot
`fileId` in `send_file`. With a deployment-wide `AGENT_TOOL_TOKEN` the statement lasts at most 10
minutes and OpenBot offers no `fileId`, so the adapter never offers `path` (downloads still work
within those 10 minutes).

With OpenBot configured, the adapter sets `OPENBOT_AGENT_TOKEN` to empty in the Claude CLI's
environment (`options.env`, overriding any value given there). The SDK otherwise copies this
process's environment into the CLI, where the model's tools (such as Bash) could read the token.

`path` is offered only when OpenBot lists `send_file` among the run's tools with a `fileId`. OpenBot
does that, on every request, for a Bot using its own callback token on a release that includes the
connected-Bot file routes (`POST` and `GET /api/agent-tools/files`); no capability declaration is
needed. For any other Bot, Claude sends the file's contents as before.

Each setting is read from its argument, else from the environment. An argument that is empty or
only whitespace means no value, and the environment is not read for it. Surrounding whitespace, a
trailing newline included, is ignored. A malformed `openbot_url` or `OPENBOT_URL` (no `http(s)`
scheme or host, a user name or password, a query or fragment, an invalid port), or a token that
is not printable ASCII without spaces, makes the constructor raise `ValueError` naming the
setting it came from. `OPENBOT_TOOL_URL` is set for OpenBot's `/call` route as well, so it is used,
and checked, only once a token is set: its query and fragment are dropped, and without a token it is
ignored, so a malformed one does not fail construction. A malformed `OPENBOT_TOOL_URL` (with a token
set) raises naming the value as configured. What may be a secret in a URL setting is shown as `***`
in errors and log lines: anything before an `@` (a user name, a password, a token), a query, a
fragment, and what follows the host's `:` when it is no port; when a `?` or `#` comes before the `@`,
the rest is hidden too. Where a redirect points is shown the same way. With only one of URL and token set, file transfer is off and a warning is logged. A run whose `openbotRun` is missing, or is not a string of printable ASCII without
spaces, logs a warning for that run and gets neither `path` nor the download tool.

When OpenBot is configured and a run carries `openbotRun`, that run starts a new Claude client,
as a run with frontend tools does, so its tools are bound to that request's `openbotRun`, never an
earlier one's.

### `send_file` with `path`

Claude is offered `path` only when all of these hold; otherwise `send_file` is offered exactly as
OpenBot declares it, and Claude sends the contents:

- OpenBot is configured, and the run carries `openbotRun`;
- this run's `send_file` declares a `fileId` that surely takes OpenBot's id (OpenBot offers it only
  to a Bot holding its own callback token): `true`, or a schema using only a `type` that allows
  strings, a `minLength`/`maxLength` a 36-character id fits, `format: uuid` and descriptive
  keywords. Anything else, such as `enum`, `const`, `not`, `anyOf` or `pattern`, leaves
  `send_file` unchanged (a client's `pattern` is never run: one that backtracks without end would
  hold the event loop);
- `send_file` is in a shape `path` can be added to: no `anyOf`, `oneOf`, `allOf`, `not`, `if`,
  `$ref`, `dependentRequired`, `propertyNames`, `enum`, `const` and the like. When the definition
  with `path` added still fails to become a tool, the failure is logged and `send_file` is offered
  as OpenBot declares it;
- no PreToolUse hook defined in Claude settings, or in the frontmatter of a skill, command or
  subagent, may match `send_file`, and no `ask` permission rule in Claude settings may apply to it
  (see [Hooks from settings and frontmatter](#hooks-from-settings-and-frontmatter) and
  [Ask rules](#ask-rules));
- the adapter does not use opt-in native child recovery. Its child run installs hooks of its own,
  but not the PreToolUse hook that reports a refused file back to Claude.

A call with `path` names a file relative to the working directory, or an absolute path inside it.
The file is opened once, without following a symbolic link in its last part, and the opened file's
own location is checked to be inside the working directory. On macOS, which may name a hard-linked
file by any of its links, a file checked inside the working directory is accepted even when the
link the kernel names is outside. The file is uploaded under `name` if given, else its own name,
made what OpenBot keeps: the last part after `/` or `\`, without control characters, lone
surrogates, or the marks, embeddings, overrides and isolates that reorder how text reads (U+061C,
U+200E, U+200F, U+202A–U+202E, U+2066–U+2069, the set OpenBot keeps out of a Bot's file name;
a joiner such as U+200D, which emoji are made of, stays), trimmed at both ends as OpenBot trims it
(a byte order mark too), and cut to 255 bytes before its extension. A given name left empty falls
back to the file's own name (logged); a `name` that is not a string is refused. The upload is sent as `application/octet-stream`: OpenBot decides the
type from the name and the bytes. An empty file, a directory, anything but a regular file, a file
deleted as it was opened, and a call with `content` or `fileId` beside `path` are refused (an
empty or null one counts as not given, and so does a `fileId` of only whitespace, which OpenBot
trims to nothing). Beside `path`, a call may carry only `name` and `encoding` (which is not used:
the file goes as it is on disk); a call giving any other argument (even an empty string; only
null counts as not given, as OpenBot reads it) is refused, and the refusal names those arguments. A call without `path` (or with an empty or null `path`, which is dropped) is
forwarded as the model made it, and OpenBot decides it. The offered `path` is typed as a string or null, so a CLI that checks
tool input against the schema lets a null `path` through to be dropped.

A call that cannot be sent comes back to Claude as a tool error in the same run, with the reason:

- OpenBot's own words (the `detail` of its refusal) when it refused the upload, such as a 413 for
  a file over the size limit for its kind or a 415 for a picture it cannot show. A body that is
  neither a problem nor JSON or plain text (a proxy's HTML error page) is reported by its status
  alone, and a 502, 503 or 504 is said to be worth trying again;
- why the connection ended without an answer: OpenBot could not be reached (or not in time), no
  connection to OpenBot came free in time, the upload stalled while the file was being sent,
  OpenBot did not answer in time, or the connection ended while or after the file was being sent.
  OpenBot reads a file too large for it to the end before its 413, so that refusal arrives with its
  `detail`. It answers unread, closing the connection, only an upload over 128 MB and a file larger
  than any it takes from a caller whose token or run it could not prove; httpx, still sending, then
  sees only the connection end. So when the connection ends before the whole of a file of 2 MiB or
  more was sent, Claude is told the file is over OpenBot's size limit if it is over 128 MB, and
  otherwise that OpenBot may have refused it unread for an unproved token or run. A smaller file,
  or one sent in full, is blamed on neither;
- the adapter's own reason otherwise: outside the working directory, empty, not a file, the run's
  limit reached or the run ended (see below), or proxy settings httpx cannot read (for example
  `NO_PROXY=http://[::1`), with a message naming `NO_PROXY`, `HTTP_PROXY`, `HTTPS_PROXY` and `ALL_PROXY`.
  A bracketed IPv6 address in `NO_PROXY` (`[::1]`), which httpx cannot read, is taken as the address;
- a redirect, which is not followed (the credentials stay with OpenBot): Claude is told where it
  pointed, and a warning suggests checking `OPENBOT_URL`.

The AG-UI client never sees a refused call: no tool call events, no entry in `MESSAGES_SNAPSHOT`,
no block in `claude:assistant_content`, and no tool result. An assistant message that held only
refused calls sends no `claude:assistant_content` at all. A call that was sent shows the forwarded
`{"fileId": …}` in all of those, never the path. In a run where `path` is offered, every
`send_file` call, with a path or not, is held back until it is decided: its `TOOL_CALL_START` and
`TOOL_CALL_ARGS` reach the client in one piece afterwards, never streamed as Claude writes them. The
`claude:assistant_content` of a message with a `send_file` call is sent once the call is decided,
after its upload. The model's own `tool_use` stays as it wrote it in the Claude transcript, so a
resumed run replays the call it made. Held calls are tracked by tool call id: another tool call
that starts before a held call's block ends (parallel Task subagents stream at the same time)
never drops it. A held call the stream ends before deciding is never shown, and is logged as a
warning with its id.

A resumed run replays a `send_file` call that was deferred with a path even when the resuming
request carries no `openbotRun`, no longer offers `send_file` with a `fileId` (dropped, or contents
only), or OpenBot is no longer configured: `send_file` keeps `path` for
that run so the replay fits, and any new `send_file` call naming a path in it is refused, telling
Claude why (the run carries no `openbotRun`, or one that is malformed, OpenBot is not
configured, or a hook or an `ask` permission rule may apply to `send_file`) and to give the contents instead. A refused call is held back from the client like any other
refused call, and never deferred. An empty or null `path` is dropped there too, and the call goes
ahead with what else it carries. A host's own `send_file` that declares `path` itself is not
OpenBot's, so its calls are left alone on resume.

The file leaves only for a call that is about to run. The upload starts in the run's PreToolUse
hook, which the Claude CLI asks only about a call its permission rules let through (a tool named in
`disallowed_tools` or a deny rule is not even offered, and a call to it is answered "No such tool
available" without asking any hook), and only once the host's own PreToolUse hooks (SDK callbacks
in `hooks`) have answered: the CLI asks all matching hooks at once, so the adapter takes the host's
hooks whose matcher may match `send_file` and asks them itself, in order and each under its
matcher's timeout, before it uploads; the CLI's copies of them answer nothing for `send_file`. A
host hook that denies the call, returns `continue_: false` (or `continue: false`) or `decision: "block"`, or fails or runs
out of time under `on_failure: "block"`, stops the call with nothing uploaded, and the client never
sees it. A host hook that fails otherwise counts as no decision, as the CLI counts it. What a host
hook adds beside its decision (`systemMessage`, `additionalContext`) is passed on, and an
`updatedInput` decides what is uploaded and what the client is sent. In a run that handles
`send_file` calls this way, one that gives contents waits for those hooks too: they may stop it, or
rewrite it to name a path. The bundled CLI (2.1.350) lets the deferral of a frontend tool call
outrank an `ask` and does not call `can_use_tool` before the call goes to the client, so nobody is
asked. A call that would upload a file is therefore refused, with nothing uploaded, when a host hook
answers `ask`, and `path` is not offered at all when an `ask` permission rule may apply to
`send_file` ([Ask rules](#ask-rules)). A call that uploads nothing (one that gives contents, or a
replayed one) still goes to the client. The CLI's
own hook timeout for the adapter's hook covers the host hooks it asks. A `send_file` call the CLI
goes on from without asking the hook is refused, nothing uploaded.

The run's PreToolUse hook waits up to 30 minutes for the upload, or `query_timeout_seconds` when
that is shorter, and then refuses the call and cancels the upload. The upload runs inside the run,
so it counts toward `query_timeout_seconds` (300 s by default): raise it for large files. That
limit is counted from the start of the query, not from the call; an upload still running when it
is reached is cancelled, and Claude is told "The run reached its N-second limit before the file was
sent. Nothing was sent." When the run ends or is cancelled, a call still uploading is refused at
once ("The run ended before the file was sent. Nothing was sent."), and so is one on a thread
`adapter.interrupt()` interrupts, with the reader still attached ("The run was interrupted before
the file was sent. Nothing was sent."). A file OpenBot stored but the
adapter never sent is not reused: an upload that finishes after its call was refused is logged
with its `fileId`, and OpenBot lets it expire.

#### Hooks from settings and frontmatter

The CLI runs hooks defined in Claude settings, and those in the frontmatter of skills, slash commands
and subagents, at the same time as the adapter's own, so an upload
could not wait for their answer. When one of them may match `send_file` (which the CLI knows as
`mcp__ag_ui__send_file`), `path` is not offered in that run: `send_file` is offered as OpenBot
declares it, Claude sends the contents, and a warning names where the hook was found. Each run looks
once, before it starts, in:

- the settings files `setting_sources` loads: `settings.json` in `CLAUDE_CONFIG_DIR` (or
  `~/.claude`), and `.claude/settings.json` and `.claude/settings.local.json` in the working
  directory (the local file at the git repository's root too). The adapter loads none by default;
- the `settings` option, a file or inline JSON;
- managed settings: `managed-settings.json` and `managed-settings.d/*.json` in the system directory
  (`/Library/Application Support/ClaudeCode`, `/etc/claude-code` or `C:\Program Files\ClaudeCode`),
  macOS managed preferences, the Windows registry policy, the CLI's saved copy of server-managed
  settings (`remote-settings.json`), and the `managed-settings` extra argument;
- plugins: those in `plugins`, `CLAUDE_CODE_PLUGIN_DIRS` and the user's and the project's skills
  directories are read, with their skills. A marketplace plugin enabled in any of these settings
  counts without its hooks being looked up, as does one whose hooks are code;
- the frontmatter of every skill, command and subagent the CLI could load for the run, used or not:
  - with the `user` setting source, `skills/`, `commands/` and `agents/` in `CLAUDE_CONFIG_DIR` (or
    `~/.claude`);
  - with the `project` source, those in `.claude/` of the working directory and of each directory
    above it up to the repository's root (never the home directory or above it), of the main
    checkout when a linked worktree has none, and of `add_dirs`; and skills in `.claude/skills/`
    anywhere below the working directory, which the CLI loads when Claude reads or writes files
    there. Directories git ignores are skipped there, as the CLI skips them;
  - whatever the sources, managed ones (`.claude/` in the system directory above) and subagents
    passed as JSON in the `agents` extra argument. The SDK's `AgentDefinition` has no hooks.

A hook's matcher is read as the CLI reads it (its `if` is not considered). A source that exists but
cannot be read, or whose hooks are not in the documented form, counts as a match, and so does a
directory that could not be checked over an I/O error. A missing file does not, nor does a link that
loops, leads nowhere, or leads through a directory this user may not enter, as the CLI gets no further
there. `disableAllHooks`, and the managed `allowManagedHooksOnly` and `strictPluginOnlyCustomization`,
are followed where it is certain that the CLI follows them: outside managed settings,
`disableAllHooks: true` covers the hooks of other sources only in a document that sets nothing else
but a `$schema` that is text. The CLI drops a settings file whose `$schema` is anything else, its
`disableAllHooks` included. The saved copy of server-managed settings and the `managed-settings` extra
argument turn no hooks off, as the CLI may not apply them (it does not apply the saved copy with an API
key and an endpoint of your own, for example); the hooks they hold count. A document holding `NaN` or `Infinity`, which JSON does not have and the
CLI rejects, counts as one that cannot be read.

A skill, command or subagent without a `hooks` field keeps `path`, even when the rest of its
frontmatter is not valid YAML. One that may have the field, but whose frontmatter cannot be parsed or
uses YAML aliases, turns it off: the CLI mends some such files and runs their hooks. So does a project
subagent's hook in a folder the user has not trusted, though the CLI does not run it. The search stops
at 100,000 files and directories, 5,000 skills, commands and subagents, or 64 KiB of frontmatter in
one file, and `path` is then not offered. With the `project` source, a working directory above very
large trees git does not ignore can reach that; use a narrower one, or give no `project` source.

Not looked at: server-managed settings and claude.ai skills the CLI has not saved yet, and files that
change during a run.

#### Ask rules

A `permissions.ask` rule that may apply to `send_file` turns `path` off in the same way, with the same
warning: once the adapter defers the call, the CLI asks nobody, so a file would be uploaded without
approval. Rules are read from the settings listed above (the files `setting_sources` loads, the
`settings` option and managed settings). The CLI takes none from added directories, plugins or
frontmatter. An `ask` rule outranks an `allow` rule and `allowed_tools`, and holds in
`bypassPermissions` mode and with `disableAllHooks`.

`allowManagedPermissionRulesOnly` in any managed settings turns `path` off too, unless it is `false`: the
CLI then drops the adapter's `allowed_tools` entry for `send_file`, which needs approval without any
`ask` rule. The adapter does not work out whether a managed rule allows `send_file` after all.

These apply to `send_file`: `mcp__ag_ui__send_file`, `mcp__ag_ui`, and any pattern with `*` that
matches the whole name, such as `mcp__ag_ui__*`, `mcp__*`, `*send_file` or `*`. What a rule has in
parentheses is not considered, so `mcp__ag_ui__send_file(path:*)` counts, although CLI 2.1.350 ignores
it. So does a rule that seems meant for `send_file` but is not in the CLI's form, and a `permissions`
or `ask` value that is not. Rules for other tools, such as `Bash(git push:*)`, keep `path`.

A deferred call that is replayed with the client's result is held to the rule as well. When the host
gives neither `can_use_tool` nor `permission_prompt_tool_name` (or the `permission-prompt-tool` extra
argument), the adapter lets that one call through, for any frontend tool: the client has already run it,
and the replay only hands its result to Claude.
Otherwise the host is asked then, and refusing ends the run with `RUN_ERROR`. In `dontAsk` mode the CLI
denies the replay without asking.

### `openbot_download_attachment`

`openbot_download_attachment(attachment_id, save_as=None)` takes the `attachment_id` OpenBot
lists in the files note on a message. By default the file is saved as `attachments/<its name>`:
the name OpenBot serves (`Content-Disposition`), cut to its last part after `/`, with `\` and `:`
replaced by `_`, without control characters, reordering marks, Unicode noncharacters (U+FFFE and
the like, which macOS refuses in a file name) or leading dots and padding (never a hidden file, even from `. .env`), and cut to 255
bytes before its extension, or the attachment id when no usable name is served. When that name is taken it is numbered
(`report (2).pdf`, up to `(10000)`), keeping both the number and the extension within 255 bytes;
the file is given a name only where none is taken (a hard link, which never replaces a file; where
the file system makes none, a name claimed first with `O_EXCL`), so downloads that run at once
never share one. `save_as` names the file instead, or a directory to save into when it ends with
`/` or is one; it is trimmed at both ends and loses control characters, reordering marks and
noncharacters, as a served name does (a `save_as` left with nothing is refused). A download never
replaces a file: a `save_as` naming a file (or a symbolic link, even a dangling one) that already
exists is refused before anything is downloaded, and so is one whose name is taken by the time the
file is saved. A `save_as` with any part under the working directory that starts with a dot, as given
or once symbolic links are followed (`.env`, `.claude/settings.json`, `.git/config`, `..`), is
refused. Only paths inside the working directory are accepted. Directories are made one part
at a time, never through a symbolic link (on Windows each part is checked once made), and the
directory written into is checked again once opened. On Windows, which has no directory handles
to make files relative to, those checks are made by path, so a local process that writes in the
working directory could swap a folder (for a link or junction elsewhere) during a download. A file
where a directory should be is reported as such. A failed or cancelled download removes its temporary file and the empty
directories it made (a cancel waits for a file-system call already running before it cleans up).
A cancel that arrives while the finished file is being given its name waits for that; the
file is then saved, so it is kept (with its directories), and a
warning names it; if naming it fails after such a cancel, that is logged. Directories that could not be
removed for another reason than not being empty are logged. The path reported is under the working
directory as the file system spells it. A failed download is logged with the attachment id. Saved files get the usual permissions (0666 less the umask), so a CLI running as
another user can read them.

OpenBot sends a file over 8 MB without `Content-Length`; it is read to the end. A download cut off
before its end, or shorter than its `Content-Length`, is removed and reported. A
`Content-Encoding` is undone, so what is saved is the attachment itself. The largest file saved is
1 GiB. When OpenBot cannot be reached or does not answer, Claude is told so, that nothing was
downloaded, and, for a timeout, that it may work if tried again. Redirects are refused, so the credentials are never sent to another address. A refusal
comes back to Claude with OpenBot's `detail` ("Ask the person to attach it again." when the stored
contents are gone). Proxy settings httpx cannot read refuse the download with the same message as
an upload.

The HTTP contract the adapter follows is pinned by
`tests/fixtures/openbot_files_contract.json`; with `OPENBOT_SERVER_DIR` set to an OpenBot checkout's
`server/` directory (and bun installed), a test checks its `send_file` definitions against what OpenBot's code builds. The TypeScript adapter has no OpenBot file transfer.

## Session Persistence

Claude SDK maintains conversation state in the `.claude/` directory. For production deployments:

- **Development**: Sessions persist locally in `.claude/{session_id}/`
- **Production**: Mount `.claude/` as a persistent volume in your container
- **Resumption**: Pass `resume=<session_id>` via the options dict or `forwarded_props`

See [Claude SDK Hosting Guide](https://platform.claude.com/docs/en/agent-sdk/hosting) for deployment patterns.

## Links

- [Claude Agent SDK](https://platform.claude.com/docs/en/agent-sdk/python)
- [AG-UI Documentation](https://docs.ag-ui.com/)
- [AG-UI State Management](https://docs.ag-ui.com/concepts/state)

## Content and state preservation

The adapter emits AG-UI 1.0 content parts for supported tool-result media. It preserves every block in order, including bytes and MIME type; each projected part retains the original SDK block in `metadata.claude.block`. Parts without an AG-UI equivalent retain their JSON payload and an explicit `metadata.claude.unsupportedType`. Tool-result events and final message snapshots use the same projection and error indication. Single plain-text results remain strings, including their original whitespace.

The `claude:assistant_content` custom event retains complete assistant blocks received from the SDK, including reasoning/signatures and richer blocks that the text transcript cannot represent. Its value contains `messageId`, the SDK record `uuid` when available, `parentToolUseId`, and `content`. Streamed message IDs use the native message ID when supplied. Only `mcp__ag_ui__` tool names map to frontend names; external MCP names remain qualified to avoid collisions.

Input uploads remain in `RUN_STARTED.input` with their original metadata. Image and PDF data/URLs are forwarded to Claude; inline UTF-8 `text/plain` documents are decoded from base64, and document `metadata.filename` is forwarded as the document title. Audio/video inputs and unresolved provider file handles emit `claude:unsupported_input` diagnostics and are omitted from the model prompt. A frontend tool that cannot be converted into a tool Claude is offered is left out and reported with a `claude:unsupported_tool` event (`{"toolName", "reason"}`). Recording those uploads is separate from model comprehension. Native SDK transcripts do not necessarily retain every AG-UI metadata field.

`input.state` is the complete state at the start of a run. The `ag_ui_update_state` tool shallow-merges `state_updates` object keys; nested objects and arrays replace the previous value at that key. The adapter emits the full merged `STATE_SNAPSHOT`, and invalid updates leave the prior state intact. The native state tool result is an acknowledgement, not a saved complete state snapshot. A native transcript with only partial updates cannot establish the missing initial state.

Frontend tool proxies require a result resolver armed for the original tool call by the deferred-tool/session recovery integration. The resolver returns the real frontend result to that call; absent resolution fails explicitly instead of saving a placeholder. Strings retain their bytes; supported structured results become MCP content. This content change must ship with the PNI-659 lifecycle companion. It does not repair historical placeholder results or make arbitrary historical approvals resumable.

Protocol regression tests exercise synthetic SDK streams and proxy callbacks without model calls. They do not establish released support, native persistence across restart, or end-to-end Intelligence replay; those require the lifecycle companion and product validation.

### Session recovery (PNI-659, unreleased)

Frontend tools use in-memory recovery by default: a call pauses with a pending
outcome and its real answer resumes the same session on the same adapter. These
bindings expire with `worker_ttl_seconds`, obey `max_workers`, and are removed by
`clear_session()` or `shutdown()`. No external store is needed for this flow.

For recovery across adapter/process restarts, configure `session_binding_store`, async `resolve_profile(profile)`,
`execution_profile="default"`, and optionally `defer_tools=("Read",)` on
`ClaudeAgentAdapter`. The store implements async `load(thread_id)` returning
`SessionBinding(session_id, profile, pending=None)` and async `save(thread_id,
binding)`. Save must commit durably before returning. The trusted profile resolver
returns SDK options with the original working directory, tools, native
`session_store` if applicable, permission configuration and credentials.
Credentials and callbacks belong in the host configuration, not the binding.
Without this configuration backend-restart recovery is unavailable.

Imported thread IDs must resolve to the original native UUID/profile through the
host store. Return `None` only for genuinely new threads; throw for a missing
imported record. A pending binding must come from the SDK's saved deferral,
`{ "id": original_call_id, "name": native_tool_name, "input": original_input }`.
An unfinished historical tool call or a dead permission callback is insufficient.
PNI-657 owns import extraction/routing. Apply tenant authorization and an
application lock across workers/replicas, and reconcile against native storage
after a crashed save or out-of-band SDK activity.

Native approvals emit the AG-UI interrupt outcome. Answer through
`resume=[{"interruptId": original_call_id, "status": "resolved", "payload":
{"behavior": "allow" or "deny"}}]`. Optional `message` and `updatedInput` follow
the SDK hook contract; cancelled responses deny the call. Existing host hooks
still apply; avoid a second unconditional deferral hook for the same call.
The adapter restores the original session with `fork_session=False` and uses
`--await-initialize` so callback registration precedes automatic saved-tool replay.
It receives that replay without sending an empty user message. The pinned
Python SDK **0.2.197** bundles CLI **2.1.350**. Custom binaries older than
2.1.261 lack the startup barrier. Local transcript
lookup needs matching host/query `CLAUDE_CONFIG_DIR` settings.

Frontend deferrals under `mcp__ag_ui__` use an authenticated loopback HTTP
MCP endpoint, connected with `alwaysLoad` before native replay. The endpoint
exists only for the query and closes afterward. The binding also stores the
original frontend tool declarations (`frontendTools` in TypeScript,
`frontend_tools` in Python); persist these fields unchanged so a delta-only
`ToolMessage` with `tools: []` can resume the original call after restart.
Tool errors retain their native failure flag. Other host-provided in-process SDK
MCP deferrals remain guarded because those servers register too late for replay.
Durable deferral keeps **one tool call pending at a time**. When several
calls are deferred in one streamed response, the [bundled CLI](https://code.claude.com/docs/en/hooks#defer-several-tool-calls-in-one-response)
refuses the extra calls and asks Claude to request them again. A retry has
a new ID and needs its own authorization. Wait for the final pending IDs
before executing frontend calls. A streamed tool call can still be refused.

`PYTHONPATH=. python scripts/probe_durable_resume.py` uses a localhost fake
provider and disposable synthetic native files. It constructs a new adapter for
each resumed run, checks allow and deny independently, and compares native saved
results with AG-UI emissions by original call ID. Unit tests additionally cover
identity mismatches, unmatched callbacks and pending-state restoration. These
checks do not validate remote storage, production credentials, Intelligence/UI
replay or the six-row product matrix. Release and final validation remain pending.

The frontend probe (`scripts/probe-frontend-resume.mjs`, with optional `--error`,
in TypeScript; `scripts/probe_frontend_resume.py` in Python) additionally checks
original-session frontend results with omitted tool definitions, native saved
results, and a fresh SDK history read. It uses the same isolated fake-provider
setup as the native approval probe.

Use `--memory` with the Python frontend probe to exercise the default adapter
without an external store. Use `--full-history` in either port to submit the full
conversation instead of only the answer. Both modes verify one snapshot result
per call, its stable submitted message ID, and native content/error projection.

#### Unsupported pending batches

Once multiple deferrals are observed, the adapter persists their diagnostic
metadata before acknowledging the hook. Concurrent hook writes are serialized.
If calls remain unresolved, a stream exception or cancellation before the terminal
SDK result leaves the acknowledged batch blocked when a fresh adapter loads the binding.

When all observed calls complete, accepting the last matching native result clears
and persists the obsolete batch diagnostic before processing later stream events.
This also applies when a child result arrives after the deferred parent results:
previously, a later SDK error or transport exception could leave the completed
batch blocked across adapter restarts. A child result must match both its tool ID
and `parent_tool_use_id`; any unresolved sibling keeps the diagnostic in place.

Adapter regressions cover child-first and child-last completion with successful,
SDK-error and transport-exception endings, using a JSON-serializing binding store
and mocked SDK workers. They verify a new user turn through a fresh adapter and do
not call a hosted model or repair already-stale persisted bindings.

If several calls remain unresolved at the end of the run, the adapter saves
all observed original IDs, names and arguments in
`SessionBinding.unsupported_pending_tools`, retains the SDK's `pending` call,
and emits `RUN_ERROR`. Persist this optional field in custom binding stores.
A new adapter/process refuses to resume that binding. For older singleton
bindings, the adapter reads native history before continuation and retains
unresolved siblings when the saved call is among them. Completed native
results, including empty results, are excluded from that diagnostic. Failed
history reads fail the run rather than skipping the check.

This is failure containment, not batch recovery: no sibling results are
fabricated, no native transcript is rewritten, and no submitted answer or next
user message is sent to the SDK on rejection. The caller must retain rejected
input. Do not clear the diagnostic field or replay each sibling independently
to bypass the guard. Existing batches require upstream SDK recovery support;
missing historical calls or results cannot be reconstructed by this adapter.
See the SDK's [single-call deferral limitation](https://code.claude.com/docs/en/hooks#defer-a-tool-call-for-later).

No provider configuration is changed automatically. A trusted deployment may
configure sequential generation for future turns, but must verify the actual
provider request and respect organization policy. Such prevention does not
repair existing batches. Single-call continuation still requires the original
session, tool configuration, result ownership and approval checks.

#### Unresolved child calls (default behavior)

Parent completion, an Agent launch result, and task completion notifications do
not resolve a child's tool call. The adapter tracks observed child tool uses
until a native result matches both the tool ID and `parent_tool_use_id`.

When the parent turn ends, only a child call the SDK genuinely deferred (by the
deferral hook, or as the turn's pending deferral) is kept. It is saved in
`unsupported_pending_tools` with its original ID, name, input and `parentToolUseId`, and
marked `deferred: true`. Persist this field unchanged. Cold continuation of such
a thread is rejected before starting the SDK, even when only one deferred child
call is open. Child identities are never exposed as actionable parent-session
approvals.

Any other child call still open at turn end (for example under a background
subagent, or after an error result mid-subagent) is dropped and logged; it does
not block the thread. The parent session never resumes such a call. Child tool
calls stream to the client live, like any other tool call. Before `RUN_FINISHED`,
each dropped child the client saw start is closed with a `TOOL_CALL_RESULT` whose
content is "The subagent ended before this call returned a result." (exported as
`ag_ui_claude_sdk.ABANDONED_CHILD_TOOL_RESULT`); the `MESSAGES_SNAPSHOT` tool message carries the same text as content and
`error`. Without it the client would report the child as pending. A late SDK answer
for a closed child is not sent. A deferred call gets no closing result.

Threads already blocked by an older release recover on the next new user
message: a binding whose `unsupported_pending_tools` holds only child entries without
the `deferred` marker is cleared and saved before the SDK starts. Only a request
whose last message is a user message clears it: a resume decision, a trailing tool
result, an assistant-last request or an empty history leaves it unchanged. Bindings saved by older
releases carry no marker, so a genuinely deferred child saved by an older
release is cleared too, unless that child is the binding's pending call.

The SDK documents [subagent continuation](https://code.claude.com/docs/en/agent-sdk/subagents#resume-subagents)
through a new prompt naming the agent, but this is not a verified exact-call
deferral replay contract. The default recovery mode therefore does not attempt child
recovery or modify transcripts. The opt-in local mode below provides a separately
validated recovery path. Already-lost diagnostics
in older bindings cannot be reconstructed from parent completion alone.

#### Opt-in native child recovery without Intelligence

Native child recovery reconstructs unanswered approval requests from the SDK's
local session files. It does not read Intelligence events, require an AG-UI event
store, or persist a separate question/answer database. Keep the original native
session UUID and pass it as `forwardedProps.resume` after restarting the server.
A refresh without an answer returns the same `RUN_FINISHED` interrupt without
starting the SDK or making a model request. Answer with `resume` containing the
original `interruptId`, `status: "resolved"`, and `payload: { behavior: "allow" }`
(or `"deny"`). Cancellation is also treated as denial.

This mode requires a local POSIX runtime and bundled CLI **2.1.350**.
It can resume interrupted sessions from **2.1.306** and read histories
containing both versions. Upgrade every writer for a session together.
Once the new connector writes a 2.1.350 record, the previous connector
will reject that session. Other CLI history versions are unsupported.

It reconstructs parallel root and child calls, including nested and background
children linked through native `.meta.json` files. Ambiguous identities,
remote/SessionStore, forked, and rewound sessions fail closed. Default single-call
`defer` recovery and its safeguards remain unchanged.

Provide current frontend tool declarations in `input.tools`. Frontend interrupts
use `reason: "tool_call"`; native approvals use `reason: "tool_approval"`.
Answer frontend calls with original-ID `role: "tool"` messages containing the
actual result. The public interrupt hook also supplies a `resume` entry for that
same ID: its payload must equal the raw string result (including an empty string) or
the parsed JSON tool result (cancellation uses
`{"status":"cancelled"}` and saves an error result). The message remains the
source of the result; a frontend resume entry alone cannot supply it.
When a registered frontend handler already added its result, reuse that exact
message and put its content in the matching resume payload. Do not append a
second tool result or replace empty content with a display acknowledgement.
Automatic handler/interrupt reconciliation is a client responsibility; explicit
full resume works without modifying pending interrupts or native history.

Native approvals use `resume`. After a downstream error, retrying the approval
alongside an already-streamed matching native result reuses the canonical saved
result without executing again. A client-supplied result cannot answer a native
call that has no saved result. Conflicting results fail before execution.

The adapter supports partial submissions and persists each answer immediately.
The public AG-UI client requires a resume entry for every pending interrupt,
so collect all answers before submitting through that client. Imported child
calls may exist only in child history: render their interrupt metadata and
answer the original ID without fabricating a root assistant tool call.

The built-in `mcp__ag_ui__ag_ui_update_state` tool is automatic, not a user
approval. If shutdown interrupted its acknowledgement, the adapter invokes its
actual internal handler and saves that acknowledgement before continuing. It
never asks the host executor or user to answer this internal call. Supply the
complete initial `input.state`: an acknowledgement does not reconstruct missing
initial state from partial updates.

The trusted host configuration supplies:

- `directory`: the original `CLAUDE_CONFIG_DIR/projects` directory.
- `tools`: the explicit native root or child tool names requiring approval.
- `execute(call, key)`: execute the original name/input under the host's normal
  authorization rules, returning the **actual** string `content` and optional
  boolean `is_error`. An approval is not a tool result. The callback must be
  idempotent across process crashes using the supplied session/child/call key;
  the adapter cannot make arbitrary external side effects transactional.
- `acquire(sessionId)`: acquire exclusive ownership of the native session across
  all writers and return an async release callback. A standalone CLI can use a
  process-owned OS file lock. A service can use its existing session lease.
  The lease must survive the whole recovery operation; never substitute a no-op
  when concurrent writers are possible. This is execution ownership, not event
  or approval storage.

On approval, the adapter records the real result under the original call ID.
For an unfinished child, it resumes that same child with `SendMessage`, denies unrelated parent tools,
and holds the parent's `PostToolUse` hook. Recovery-worker parent output is not
forwarded to the UI. Once the child's final result is present in native storage,
it terminates the isolated worker process group **before** releasing the hook,
repairs the original parent result while no SDK writer is running, and resumes
fresh. Actual child and parent tool results are emitted as AG-UI events. A child
that asks another question returns another interrupt. A timeout/failure leaves
the parent unresolved rather than treating the child as complete. If the host
crashes after child completion but before the recovery SendMessage result is
saved, a restart returns RUN_ERROR and leaves the parent unresolved. Child
completion alone cannot reconstruct that lost tool result.

This is a version-sensitive native-history workaround, not a supported SDK
checkpoint API. Normal SDK shutdown can release the held hook and allow a parent
request before repair; the recovery worker therefore uses immediate process-group
termination. Normal completed runs retain graceful shutdown. Children recover
from leaves outward before parent continuation. Background completion is appended
as an actual completion message; the original successful launch result remains
unchanged. Diagnostic `api-request-blob` copies are preserved and never treated
as canonical calls or results. Ambiguous child identities remain unsupported.

Pass `native_child_recovery=NativeChildRecoveryConfig(directory, tools, execute,
acquire, timeout_seconds=10)` to `ClaudeAgentAdapter`. The timeout must be below
50 seconds. This mode uses a version-pinned isolated subprocess transport;
`claude-agent-sdk==0.2.197` is required.

The standalone regression harness uses separate host processes, a localhost
synthetic provider, and disposable native files. No paid inference or Intelligence
service is used. Run from the repository root after installing integration deps:

```sh
python integrations/claude-agent-sdk/scripts/test_child_recovery.py ts allow
python integrations/claude-agent-sdk/scripts/test_child_recovery.py ts deny
python integrations/claude-agent-sdk/scripts/test_child_recovery.py ts allow --stall
# Use the Python integration's .venv/bin/python and replace ts with py for Python.
```

### Interrupted recovery delivery retries

An interrupted internal recovery `SendMessage` retains its original unknown
error result. If native history contains a later successful delivery receipt
for the same child and exact recovery message, both issued under the adapter's
exact recovery prompt, the earlier control is superseded for pending-call
accounting. Its result is neither replaced nor relabeled as success. Parent
repair still requires the child's actual completed native response. Missing or
failed receipts, other targets/messages, arbitrary SendMessage calls and absent
interrupted result blocks remain fail-closed.

An isolated copy of the original failed nested Python session was continued
through the real SDK against a local scripted provider, then continued in a
second fresh process. Both reached parent completion; no native tools executed
again, and the original unknown bridge result remained unchanged. The fixture
comparator accepted only the exact SDK environment reminder with `/var` and
`/private/var` paths resolving to the same recorded directory. The failed attempt
and its ledger/history were retained. The coordinator's original browser session
still requires retry after deploying this change.
