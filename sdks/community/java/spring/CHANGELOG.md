# Changelog

## Unreleased

- The Jackson adapter supports the protocol 1.0 events, messages, content parts,
  open patch members, attributed interrupts and terminal outcomes.
- **Breaking**. The adapter rejects malformed run inputs and scalar coercion.
  Use the matching SDK and recompile consumers of the changed records.
- `SpringAiAgent` declares its protocol version and lists unanswered frontend
  tool calls in successful outcomes. Backend interrupt tools still pause the
  run. The deprecated `emitInterruptOutcome` option has no effect.
