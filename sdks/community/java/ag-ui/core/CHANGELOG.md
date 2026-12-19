# Changelog

## Unreleased

- Added protocol and parent run fields, usage, subagent attribution, metadata,
  activity messages, encrypted values, participant names, multipart content,
  patch extensions, cancellation and pending tool call IDs.
- Added default `Serializer.parseTree` and `bind` methods. Binding must reject
  scalar coercion. Optional fields stay absent and required payloads may be null.

### Breaking changes

- Removed `MetaEvent` and `META_EVENT`. Use `CustomEvent` or metadata.
- Existing constructor signatures for retained types remain available.
  Record components, equality, hash codes, enum ordinals and exhaustive
  switches can change. Recompile consumers and update record patterns.
- `Message.content()` returns `Object`. User messages, tool messages and tool
  results return `Content`. `Tool.parameters()` returns opaque JSON as `Object`.
- Optional input lists and assistant tool calls may be null after deserialization.
  The legacy reasoning display name stays local.

## 0.1.1 — 2026-09-09

- Added `REASONING("reasoning")` to the `Role` enum, enabling `Role.fromValue("reasoning")` to succeed.
- Added a `ReasoningMessage` type to the sealed `Message` hierarchy for representing reasoning in conversation history.
- `ReasoningMessage` carries an optional `encryptedValue`, retaining encrypted chain-of-thought reasoning across round trips.
- Existing `(id, content)` and `(id, content, name)` constructors are preserved; `ReasoningMessageStartEvent` can now carry the `role: "reasoning"` field.

### Breaking changes

- The sealed `Message` hierarchy gains a new `ReasoningMessage` variant; exhaustive switches over `Message` must handle it.
