# Changelog

## 0.5.1 — 2026-12-21

- JSON Patch `copy` operations now have a per-run budget. The copies of all `STATE_DELTA` deltas in one run may write at most 1,000,000 JSON values and 16 MiB (16,777,216 bytes) of estimated serialized size together. Each copy is charged before it is made. A number is charged the UTF-8 length of its literal, and at least 8 bytes.
- The budget starts over only when the client starts a run (`AbstractAgent.runAgent` or `runAgentObservable`). No server event resets it, including `RUN_STARTED`. A `StateManager` has one budget for its lifetime.
- A delta whose copies do not fit is not applied: the previous state is kept and the failure goes to `StateChangeHandler.onStateError` as a `JsonPatchApplicationException`. After the first refusal, every later copy in the same run is refused with the same message. The message is `JSON Patch copy size budget exceeded` for the size limit, and `Copy operations in this run exceed the budget of 1000000 copied JSON values` for the value limit.

### Breaking changes

- A run whose copies go past 1,000,000 values or 16 MiB no longer applies those deltas. Long numeric literals use up the size budget faster than short ones.

## 0.5.0 — 2026-11-05

- Aligned the client with AG-UI 1.0, including run-input handling and state application.
- Activity messages are now stripped from the run input sent to the agent.
- Added REASONING_* event support; THINKING_* deprecated with ReplaceWith hints.
- Added wasmJs (browser) and macosArm64 targets.
- State patches applied without recursion to avoid stack overflow on deeply nested state.
- Preserve multimodal tool contents, metadata, and subagent attribution across history paths.
- Documented that a malformed STATE_DELTA is fatal to the flow, while an inapplicable delta is reported via onStateError.

### Breaking changes

- StateManager now rejects deltas it previously accepted: replace/remove of a missing member, add under a missing parent, move into its own child, and add without a value.
- Rejected deltas report `com.agui.client.state.JsonPatchApplicationException` instead of kotlin-json-patch exception types.
- MAX_JSON_DEPTH reduced from 512 to 128; deeply nested SSE payloads are refused.
- `catch (e: Error)` removed from commonMain; over-nested SSE payloads are refused rather than swallowed.
- Activity messages are no longer echoed back in run inputs.
- Numeric delta comparison is now by value (1 equals 1.0).
- Group ID changed to com.ag-ui.community; minSdk lowered to 24; Kotlin pinned to 2.1.20.
