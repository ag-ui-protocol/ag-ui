# Changelog

## 0.0.51 — 2026-12-21

- The client `LangGraphAgent` builds follows no redirect. Every request to the deployment, including streaming runs, stream reconnects, run status checks and `client.threads.stream()`, is sent with `redirect: "manual"`, and a redirect response fails the call, or the stream it belongs to, without a retry, with an error such as `Refused a 307 redirect from <origin>: redirects are not followed; configure the final URL instead`. Configure `deploymentUrl` with its final URL.
- Sends no request to the deployment on a runtime whose fetch follows redirects itself (React Native, or the whatwg-fetch polyfill); such a fetch would re-send the API key, the other headers and the run input to a redirect target. To send from such a runtime, install a global fetch that does not follow redirects and set `fetchHonorsManualRedirect: true` in `LangGraphAgentConfig`. Only a literal `true` opts in: `"true"`, `1` or any other value keeps the refusal.
- A client passed as `config.client` is used as it is. Refusing redirects is up to that client. The same holds for a `fetch` or a transport object passed to `client.threads.stream()`.
- The redirect checks use `fetchWithoutRedirects` from `@ag-ui/client`, the same check `HttpAgent` uses, so the `@ag-ui/client` peer dependency is now `>=1.0.7`.

### Breaking changes

- A deployment reached through a redirect (http to https, a trailing slash, a moved path) no longer works. Configure its final URL.
- On React Native or the whatwg-fetch polyfill, `LangGraphAgent` sends nothing unless `fetchHonorsManualRedirect: true` is set.
- `@ag-ui/client` 1.0.7 or later is required.

## 0.0.50 — 2026-12-19

- Confirmed stops close open text, tool-call, and reasoning spans. Check `RUN_FINISHED.outcome?.type === "cancelled"` before treating a run as successful, including stops from another run on the thread.
- An explicit server success takes precedence over a late cancellation. A newly reached graph interrupt still uses the configured interrupt handling.
- Streams cut short with open spans and no confirmed stop now emit `RUN_ERROR`. Server errors and timeouts also emit `RUN_ERROR`.
- The default `streamMode` omits `"updates"` chunks, which the adapter already discarded. Custom integrations can still request them explicitly via `forwardedProps.streamMode`.
- Added a 5-second cap on waiting for a cancel response after the stream ends; previously a run could hang 15-30 seconds or indefinitely.
- Detached runs now stop once their cancel response arrives, so they no longer emit RUN_ERROR/RUN_FINISHED to the next run's subscriber.
- A graph-returned AIMessage with no streaming now has its text message properly ended, avoiding "Cannot send 'RUN_FINISHED' while text messages are still active".
- OpenAI reasoning item summary parts now stream as one continued message rather than separate messages.
- STATE_SNAPSHOT now emitted when values change within a node, measured from the last snapshot sent.
- When a whole reply arrives without an end event, the adapter checks the server run and selects its checkpoint. Unverified completion produces `RUN_ERROR`.
- Fixed reasoning at index 0 never closing, recursion in getCheckpointByMessage, dropped usage data, duplicated reasoning blocks, and non-string error handling.
- Preserve all message text blocks and join visible text blocks in the tuple fallback.

### Breaking changes

None.

## 0.0.49 — 2026-12-14

- Fixed an issue where interrupted streams could cause incomplete responses to appear finished. The adapter now automatically reconnects to active runs and resumes from the last received event.
- Raised the minimum versions of `@langchain/langgraph-sdk` to `1.12.10` and `@langchain/core` to `1.3.2`.

### Breaking changes

None.

## 0.0.48 — 2026-12-08

- Adapter now declares `identity.type`, so hosts can detect the LangGraph framework via `getCapabilities()`.
- `TOOL_CALL_RESULT` events and LangChain-to-AG-UI snapshot conversion now set `metadata.langgraph.artifact` when a tool message has a non-null artifact.
- Only `artifact` is forwarded; `additional_kwargs` and `response_metadata` are not exposed.

### Breaking changes

None.

## 0.0.47 — 2026-11-21

- Added a `durability` agent option; the adapter sends it with runs and uses it to read boundary checkpoints instead of a client-controlled `forwardedProps.durability`.
- Client `forwardedProps` now reach `runs.stream` only via an allowlist (`streamSubgraphs`, `durability`); `context`, `checkpoint`, `checkpointId` and others are dropped with a warning.
- `forwardedProps.config` is no longer merged over `assistantConfig`; `forwardedProps.command` accepts only `resume` (`goto`/`update` dropped with a warning).
- Continue mode now resumes only from the node that thread history shows ran in the latest step, using it as `asNode`, and filters client state by the graph input schema.
- A continue that would change an input channel now starts a new run so prior gates re-evaluate the changed input.
- A continue that proceeds unchanged no longer writes client state, avoiding reducer channels (e.g. `operator.add`) doubling stored values.
- Fixed a pending interrupt being dropped when a continue was requested on an interrupted thread.

### Breaking changes

- Client-sent `forwardedProps.durability`, `context`, `checkpoint`, `checkpointId` and other non-allowlisted run options are now ignored; use the new `durability` agent option instead.
- `forwardedProps.config` is no longer merged over `assistantConfig`.
- `forwardedProps.command` now accepts only `resume`; `goto` and `update` are dropped.
- Continue behavior changed: continues with altered input now start a new run, and resume node/state are constrained by thread history and input schema; re-verify continue flows.

## 0.0.46 — 2026-11-13

- Read LangGraph's native `Interrupt.response_schema` field (langgraph >= 1.2.12), falling back to value-level `responseSchema`/`response_schema` keys.
- Unwrap LangChain-serialized `ToolMessage` outputs under `kwargs` on tool end so tool calls and results emit correctly.
- Skip `on_tool_end` outputs with no tool call id instead of throwing or emitting events with an undefined id.
- Declare `protocolVersion` on `RUN_STARTED` events.
- Refreshed Gemini thinking demos.

### Breaking changes

- `@ag-ui/client` and related peer dependencies now require >=1.0.0; `utils.ts` uses `contentToText`/`contentHasMedia`, which only exist in 1.0.

## 0.0.45 — 2026-10-05

- Non-streamed tool calls now attach to their owning assistant message, recorded at OnChatModelEnd, so clients no longer hang calls on unrecognized stand-in messages.
- Image and video filenames are preserved through native conversion; reopened threads retain names like sample.png.
- Fixed loss of tool calls emitted after streamed text in the same assistant message (e.g. Anthropic tool_use after text).
- messages-tuple mode now accepts the real AIMessageChunk wire type; previously every tuple was discarded, producing no output.
- Chunk type and finish-reason checks now accept both Python and JavaScript runtime vocabularies and all provider stop markers.
- connectAgent can now read a thread with pending interrupts; a second connect or reload no longer fails before transport start.
- Provider failures now surface as terminal run errors.
- Stop pressed at the start of a run is now delivered instead of leaving the run executing server-side.
- Clones no longer inherit a pending stop that would self-cancel the first run.
- Cancel retry is now gated on known server run id, avoiding cancels addressed to unknown client-generated ids.
- Tool call arguments are preserved across streamed tool boundaries.
- Plain string entries in list-form multimodal content are preserved instead of dropped.
- Non-image media types preserved across runtimes; Gemini video compatibility retained.
- Subgraph and root state snapshot ordering and caching fixes prevent stale STATE_SNAPSHOT emissions.
- Whitespace-only image_url values (e.g. "   ") are now rejected alongside empty strings.

### Breaking changes

- Validation tightened: whitespace-only image_url payloads are now rejected as malformed input.
- Follows @ag-ui/core/schemas 1.0 part renames and content flattening; re-verify multimodal and tool-result handling.
- Dropped file sources now emit a warning instead of sending a provider handle.

## 0.0.44 — 2026-10-01

- Non-image attachments (PDF, audio, video) now sent as their own media block instead of `image_url`, preventing provider MIME rejections.
- TypeScript adapter emits native LangChain.js `source_type` media blocks instead of Python-style field names.
- Preserves image/video filenames through native conversion so reopened threads keep names.
- Normalizes audio MIME spellings so real MP3 attachments reach the model.
- Derives real file extensions for nameless attachments; `@langchain/openai` requires a usable filename.
- Treats `data:` URLs as inline data rather than remote references.
- Preserves plain string entries in multimodal content conversion.
- Fixes tool calls that start on the chunk ending streamed text being dropped.
- Preserves tool-call arguments across streamed tool boundaries.
- Accepts both Python and JavaScript chunk types and every provider finish reason in messages-tuple mode, fixing missing output.
- `connectAgent` can now read a thread with pending interrupts without rejecting.
- Surfaces provider failures as terminal run errors.
- Delivers a stop that races run stream startup; clones no longer inherit a pending stop.
- No longer re-emits `TOOL_CALL_START` on HITL resume.
- Malformed content items are dropped with a warning instead of aborting conversion.
- Media types looked up by own property only, preventing prototype-key injection.
- Added LangGraph raw event emission toggle.
- Validates outbound source payloads before emitting; empty/whitespace values rejected.

### Breaking changes

- Non-image attachments now emit dedicated media blocks instead of `image_url`; verify downstream consumers handle the new block shapes.
- TypeScript adapter emits `source_type`/`data`/`url` native blocks rather than Python `base64`/`mime_type`/`filename` fields.
- Media items with empty, null, numeric, or whitespace-only values are now dropped or rejected (tightened validation).
- `data:` URLs are classified as inline data, changing how they are stored and re-sent.
- Empty MIME type treated as absent; previously present-but-empty values are no longer used.
- Provider failures now surface as terminal run errors.
