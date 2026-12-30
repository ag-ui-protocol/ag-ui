# Changelog

## Unreleased

- OpenBot file transfer (README "Files with OpenBot"). With `OPENBOT_URL` (or `OPENBOT_TOOL_URL`) and `OPENBOT_AGENT_TOKEN` (the Bot's own callback token) set, or `openbot_url` and `openbot_agent_token`, and a run carrying `forwardedProps.openbotRun`: when OpenBot lists `send_file` among the run's tools with a `fileId` that surely takes OpenBot's id (an OpenBot release that includes the connected-Bot file routes, for a Bot holding its own callback token), Claude is also offered a `path`, and the adapter uploads that file to `POST /api/agent-tools/files` and sends `{"fileId": …}`; Claude is also offered `openbot_download_attachment`, which saves a file from the conversation under the working directory. A call that cannot be sent comes back to Claude as a tool error with the reason (OpenBot's `detail` when OpenBot refused the upload, such as 413 or 415) and never reaches the client: no tool call events, no `MESSAGES_SNAPSHOT` entry, no `claude:assistant_content` block. Without those settings, or when `send_file` offers no `fileId`, nothing changes. A malformed `openbot_url`, `OPENBOT_URL` or token raises `ValueError` from the constructor; `OPENBOT_TOOL_URL` is used, and checked, only once a token is set. In a run where `path` is offered, every `send_file` call is held back until it is decided, so its arguments are not streamed to the client. `httpx` is now a runtime dependency.
- OpenBot file transfer limits and edge cases: an upload stops at the run's `query_timeout_seconds` deadline (counted from the start of the query), when the run ends or is cancelled, and when `adapter.interrupt()` interrupts its thread, and an upload that finishes after its call was refused is logged with its `fileId`. Downloads that run at once never share a name (numbered `name (2)`… up to 10,000, keeping the number and the extension within 255 bytes); served names have `/`, `\` and `:` made safe; directories are never made through a symbolic link (on Windows, which cannot make them relative to an open directory, each part is checked once made, so a local process writing in the working directory could still swap a folder during a download); a failed or cancelled download leaves no temporary file or directories it made, and a failed one is logged, except that a cancel arriving while the finished file is renamed into place keeps the saved file and its directories and logs a warning naming it; a file where a directory should be is named as such. An explicit empty `openbot_url` or `openbot_agent_token` means no value and does not read the environment. Proxy settings httpx cannot read (such as `NO_PROXY=http://[::1`) refuse uploads and downloads with a message naming the proxy variables, without quoting the setting (which may hold a proxy login). On macOS a hard-linked file inside the working directory is sent even when another of its links is outside. Connect, pool, write and read timeouts each get their own message. OpenBot reads a too-large file to the end before its 413, so its `detail` reaches Claude; when the connection drops before the whole of an upload of 2 MiB or more was sent, Claude is told the file is over OpenBot's size limit if it is over the 128 MB OpenBot reads, and otherwise that OpenBot may have refused it unread for an unproved token or run; a smaller file, or one sent in full, is blamed on neither. A refusal whose body is a proxy's HTML page is reported by its status, and 502 and 504 are said to be worth retrying, as 503 is. Uploads are sent as `application/octet-stream`, and OpenBot decides the type from the name and the bytes. Upload names and saved names drop control characters, lone surrogates and the bidi marks, embeddings, overrides and isolates OpenBot keeps out of a Bot's file name (U+061C, U+200E, U+200F, U+202A–U+202E, U+2066–U+2069; joiners such as U+200D, which emoji use, are kept), and a leading or trailing byte order mark (an upload name left empty falls back to the file's own, and is logged; a `name` that is not a string is refused); `save_as` is trimmed and cleaned the same way, and one left with nothing is refused. A download never replaces a file: a `save_as` naming a file or symbolic link that exists (or one taken by the time the file is saved) is refused, and a default name that is taken is numbered; the file is given its name with a hard link, or, where the file system makes none, over a name claimed with `O_EXCL`. A `save_as` with a part under the working directory that starts with a dot (`.env`, `.git/config`, `..`), as given or through a symbolic link, is refused. A `send_file` call with `path` that also gives `content` or `fileId` is refused; there an empty or null one counts as not given, and so does a `fileId` of only whitespace, as OpenBot trims it. One that gives any argument besides those, `name` and `encoding` (which is not used) is refused too, and the refusal names the extra arguments (for them an empty string counts as given, as OpenBot reads it; only null is absent). A call naming a path (or any call, when host hooks are asked first) that reaches the PreToolUse hook without a tool call id is denied. The upload starts only in the run's PreToolUse hook, which the CLI asks only about a call its permission rules let through, and only once the host's own PreToolUse hooks (SDK callbacks whose matcher may match `send_file`, asked by the adapter's hook in order) have let the call go ahead; a call they stop, one that would upload a file when a host hook answers `ask` (the CLI asks nobody about a deferred call), or one the CLI goes on from without asking the hook (a tool it does not offer), uploads nothing and never reaches the client. A call that gives contents waits for those host hooks too, and an `updatedInput` of theirs is what every event shows the client (the tool call's arguments, `claude:assistant_content` and `MESSAGES_SNAPSHOT`). A forwarded `send_file` call whose `content_block_stop` never came is still sent to the client whole; a held `send_file` call is no longer lost when another tool call (such as a parallel subagent's) starts before its block ends, and one the stream ends before deciding is logged as a warning. When `send_file` with `path` added fails to become a tool, `send_file` is offered as OpenBot declares it (no longer dropped) and the failure is logged with the tool's name and traceback; any tool that fails to convert is logged by name. A resumed run that refuses a new `send_file` by path tells Claude the actual cause. A resumed run uploads nothing new when its own request no longer offers `send_file` with a `fileId` (the deferred call still replays against the saved schema), and a host's own `send_file` declaring `path` is no longer refused after a resume. An `OPENBOT_TOOL_URL` whose path does not end in `/api/agent-tools/call` logs a warning that its origin is used. A `fileId` schema that could refuse the uploaded id (`enum`, `const`, `not`, `anyOf`, a too-short `maxLength`, any `pattern`, which is never run…) leaves `send_file` unchanged. A file deleted as it was opened is refused. URL setting errors show the configured value, with anything before an `@` (a user name, a password or a token), a query and a fragment masked. The offered `path` is typed as a string or null, as a null `path` is dropped. Another source's stream events (a parallel subagent's text or thinking block stopping, or its tool arguments) no longer stop or extend the current tool call, so they no longer decide a held `send_file` from its partial arguments. A bracketed IPv6 address in `NO_PROXY` (`[::1]`) is honoured instead of turning file transfer off. Saved names drop Unicode noncharacters (which macOS refuses), and a served name loses its leading dots and the padding among them (`. .env` is saved as `env`), so it is never saved as a hidden file. Names are trimmed in linear time (a long run of spaces inside a name took seconds on the event loop). A download that cannot reach OpenBot says so and that nothing was downloaded; a download is reported at the path under the working directory as the file system spells it, and never as failed once saved. An upload redirect names where it pointed and logs a warning about `OPENBOT_URL`. Where a redirect pointed is shown and logged like a URL setting. A URL setting that cannot be parsed at all raises `ValueError` naming the setting. An unusable `openbotRun` string is logged with what is wrong with it (never its value). Errors of file-system calls given up on by a cancel, a rename failing after a cancel, and directories that could not be removed (other than not empty) are logged. A frontend tool that cannot be converted is reported to the client with a `claude:unsupported_tool` event (`toolName`, `reason`) besides the log, with native child recovery too. A run that fails, or whose input cannot be read, is logged with its run and thread ids and the traceback. With OpenBot configured, `OPENBOT_AGENT_TOKEN` is set to empty in the Claude CLI's environment, so the model's tools cannot read the callback token. The `OPENBOT_TOOL_URL` fallback warning shows only the origin, with anything before an `@` masked.
- `send_file` is offered with `path` only when no PreToolUse hook defined in Claude settings may match it: the files `setting_sources` loads, the `settings` option, managed settings, and plugins. The CLI runs those hooks at the same time as the adapter's own, so an upload could not wait for their answer. Otherwise `send_file` is offered as OpenBot declares it and a warning names where the hook was found; a source that cannot be read or understood (one holding `NaN` or `Infinity` included), and an enabled marketplace plugin, count as a match (README "Hooks from settings and frontmatter"). A run resumed with a `send_file` deferred by path still replays it, and refuses new ones by path. A host hook's matcher listing tools with spaces or commas (`Bash, mcp__ag_ui__send_file`) is now read as the CLI reads it.
- PreToolUse hooks in the frontmatter of skills, slash commands and subagents count too when deciding whether `send_file` is offered with `path`, as the CLI also runs them at the same time as the adapter's own: the user's and the project's (with the directories above the working directory, `add_dirs`, and skills below the working directory that git does not ignore) for the setting sources the run loads, managed ones, plugins' skills, and subagents passed as JSON. A file whose hooks cannot match, or without any, keeps `path`; one whose hooks cannot be made out, or a search past its limits (100,000 files and directories, 5,000 definitions, 64 KiB of frontmatter), turns it off. Plugins in the project's skills directory are now read, and a `.git` that leads nowhere no longer ends the search for the repository's `.claude/settings.local.json` (README "Hooks from settings and frontmatter"). A file whose opening `---` line runs past the 64 KiB read, and a directory that cannot be checked over an I/O error, turn `path` off too; links that loop, lead nowhere, or lead through a directory this user may not enter are skipped.
- The CLI's saved copy of server-managed settings (`remote-settings.json`), which it may not apply, no longer turns hooks off in the look for hooks that may match `send_file`: its `disableAllHooks`, `allowManagedHooksOnly` and `strictPluginOnlyCustomization` are not followed. Hooks it holds still count. The `managed-settings` extra argument is read the same way.
- `send_file` is offered without `path` when a `permissions.ask` rule in Claude settings may apply to it, as the CLI asks nobody about a call the adapter defers and the file would be uploaded without approval. `disableAllHooks`, the managed locks, `allow` rules and `allowed_tools` do not change that. Rules for other tools keep `path` (README "Ask rules"). Settings whose `env` moves the CLI's configuration now turn `path` off with hooks turned off too.
- A deferred frontend tool call an `ask` rule applies to is now replayed with the client's result when the host has nobody to ask (no `can_use_tool` or `permission_prompt_tool_name`). The CLI denied it, and the run ended with "SDK omitted the submitted frontend result".
- Resuming a run whose deferred `send_file` named a path no longer fails with "SDK omitted the submitted frontend result" when the resume request lacks `forwardedProps.openbotRun` (or OpenBot is no longer configured): `send_file` keeps `path` for that run, and a new `send_file` naming a path in it is refused, telling Claude to give the contents. That refused call never reaches the client, like any refused call; an empty or null `path` is dropped and the call goes ahead.
- A run that times out or fails while a tool call is open now ends that call (`TOOL_CALL_END`) before `RUN_ERROR`, with native child recovery too.
- `forwarded_props` that are not an object (an array, a string, a number) no longer end the run with `RUN_ERROR`; they are read as carrying no keys.
- A subagent tool call still open when the parent turn ends (for example under a background subagent, or after an error result mid-subagent) no longer blocks the thread with "Claude SDK child tool calls remain unresolved". Only a genuinely deferred child call is retained and refused.
- A subagent child tool call dropped at turn end without a result is closed before `RUN_FINISHED` with a `TOOL_CALL_RESULT` saying it did not finish (`ag_ui_claude_sdk.ABANDONED_CHILD_TOOL_RESULT`), so a successful run no longer leaves it in the client's pending tool calls. Child calls still stream live; a late answer for a closed child is not sent, and deferred calls stay pending.
- Threads already blocked by such a binding recover on the next new user message: the stale child entries are cleared and saved. A request that does not end in a user message (empty history, assistant-last, a trailing tool result or a resume) leaves the binding unchanged. Bindings saved by older releases do not record which child calls were deferred, so a genuinely deferred child call saved by an older release is cleared too, unless it is the binding's pending call.
- Long-running tool calls no longer let a run go silent: while a run is open and nothing has been sent for `heartbeat_interval` seconds (default 30, or `AG_UI_HEARTBEAT_SECONDS` in plain decimal seconds, read the same way by the TypeScript adapter; `0` disables; otherwise from 1 to 2147483.647, checked when the adapter is constructed, and any bad value, a string or `bool` included, raises `ValueError`), the adapter sends a `CUSTOM` `claude:heartbeat` event so hosts and proxies do not cut the connection.
- `query_timeout_seconds` is validated when the adapter is built: `None` or `0` means no timeout; a negative, NaN or infinite value, a `bool`, a non-number, or a value above 2147483.647 s (the TypeScript adapter's maximum) raises `ValueError`. The default stays 300 s; heartbeats do not extend it.
- A query timeout that runs out while the client is not reading (backpressure) now ends the run with `RUN_ERROR` when the client reads again, instead of cancelling the run. At the deadline the adapter requests an interrupt of the query; a worker that has not stopped 5 s later is retired (native child recovery is stopped at the deadline). An external cancellation is not a timeout: it still ends the run as a cancellation, without `RUN_ERROR`.
- A run that ends before its query does (the client leaves, the run is cancelled or times out) now interrupts that query, so the thread's next run no longer queues behind it. A worker that does not stop within 5 s is replaced; it is closed in the background, and `shutdown()` waits up to 20 s for that to finish. Without a session binding store, a replaced worker's Claude session id is kept as the thread's binding (unless it already has one), so the thread's next run resumes that session on a new client, or ends with `RUN_ERROR` if the SDK no longer has its transcript. A run that completes keeps its worker and session as before, unless its cleanup stops the worker: a run that used the loopback MCP server (an in-process `ag_ui` server) stops its worker when it ends, and the thread's next run resumes the session from its binding on a new one.
- `forwarded_props` keys starting with `openbot` (OpenBot host metadata such as `openbotRun`, `openbotThreadId`) are no longer logged as a warning on every run. They are dropped at debug level and never applied to Claude options, even if a custom whitelist names one. Other unknown keys still warn.

## 0.3.1 — 2026-12-18

- Requires the bundled Claude Code CLI 2.1.350 at runtime; upgrades Python and TypeScript Agent SDKs together.
- Reads both verified history formats and marks newly appended records with the current version; session upgrade is one-way.
- Rejects unverified history records before rewriting them.
- Large file/dict system prompts with appended context or run guidance are now written to adapter-owned temp files, avoiding the Linux 128 KiB single-argument limit that could stop the CLI.
- Dict system prompts (preset, custom, file) are preserved when appending state/context instead of being stringified.
- Prompts for a CLI launched as another user are staged in a reachable 0711 directory, using the child's inherited groups and a resolved staging root.

### Breaking changes

- Runtime now requires the bundled CLI 2.1.350; prior opt-in native recovery requiring CLI 2.1.306 is incompatible with these pins.
- Session history upgrade is one-way; newly appended records are marked with the current version.
- Unverified history records are rejected before rewriting.

## 0.3.0 — 2026-12-01

- Added an opt-in preview of trusted OpenBot run guidance. Authorized callers can send a standing role and tool guidance in AG-UI context or through legacy leading system messages. The preview leaves `openbot.runGuidance` v1 unadvertised.
- Documented how system prompt changes on resume affect preserved thinking and prompt caching.

## 0.2.4 — 2026-11-11

- Stopped sending `threadId`/`runId` on `TEXT_MESSAGE_*` and `TOOL_CALL_*` events, which the AG-UI 1.0 schema rejects; avoids `[ag-ui][enforce]` strip warnings.
- Task tool calls now open an `ActivitySnapshotEvent`/`ActivityDeltaEvent` activity so frontends can render dispatched subagents distinctly; activities close on teardown and matching tool results.
- Preserve raw frontend outcomes and replay saved tool results during native recovery after executor failure.
- Preserve final assistant identity when not streaming.
- Reconcile superseded recovery deliveries and accept public interrupt answers and saved-result retries.
- Recover child dependency graphs, internal state, parallel root results, and native child approvals across restarts.
- Clear completed diagnostics after child results; keep recovery guards across interrupted bridges.

### Breaking changes

- `TEXT_MESSAGE_*` and `TOOL_CALL_*` events no longer include `threadId`/`runId`; consumers relying on those fields must read them from `RUN_STARTED` or other run-level events.

## 0.2.3 — 2026-10-21

- Clear completed tool batches before later failures to avoid stale state.
- Persist deferred batches before interrupted streams so recovery works correctly.
- Retain and reject unsupported pending tool batches instead of leaving them unresolved.
- Complete SDK middleware tools and retain recovery input during recovery.
- Retain unresolved child tool identities across parallel tool calls.
- Preserve historical errors and results in metadata during approval recovery.

### Breaking changes

None.

## 0.2.2 — 2026-10-15

- Preserve split content and render qualified tool names.
- Recover default frontend tool calls and reconcile state snapshots.
- Preserve profile context and expire stale local bindings.
- Restore frontend tool results through a ready MCP transport.
- Use Python's native tool error flag when reporting tool failures.
- Preserve frontend result failure status instead of dropping it.
- Restore original sessions and support native deferred approvals.
- Retain native structured tool result envelopes and media diagnostics.
- Preserve rich results and canonical frontend payloads.

### Breaking changes

- Tool error reporting now uses the Python-native error flag; re-verify consumers that inspect tool result failure status or error semantics.
- Structured tool result envelope and frontend payload serialization changed; re-check code parsing tool results or snapshots.

## 0.2.1 — 2026-10-12

- Runs no longer load the host's `~/.claude` settings or the working directory's `CLAUDE.md`. `claude-agent-sdk` 0.2 loads them when `setting_sources` is unset; the adapter now defaults it to `[]`, as 0.1 behaved. Pass `setting_sources` to opt back in.

### Breaking changes

None.

## 0.2.0 — 2026-10-12

- Requires AG-UI 1.0 (`ag-ui-protocol>=1.0.0`). `RUN_STARTED` declares `protocol_version`.
- Audio and video parts are skipped with a warning; other multimodal input is preserved.
- Errored turns end with `RUN_ERROR` instead of `RUN_FINISHED`, without duplicate assistant messages.
- Tool calls on the non-streaming fallback path carry `parent_message_id` (#2118).
- Sessions survive input errors.
- The endpoint helper forwards FastAPI route kwargs (`name`, `tags`, `dependencies`, …).

### Breaking changes

None.
