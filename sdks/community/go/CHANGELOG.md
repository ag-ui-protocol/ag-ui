# Changelog

## Unreleased

### Migration

Event validation now enforces the canonical role literals:

- Text-message starts and chunks accept `developer`, `system`, `assistant`, or `user` when a role is supplied.
- Reasoning-message starts require `reasoning`. Producers that previously supplied `assistant` must update their emitted role.
- Tool-call results accept `tool` when a role is supplied.

JSON decoders can temporarily consume legacy producer output with
`encoding.DecodingOptions.ValidateEvents` set to `false`. This skips all event
validation for that decoder; it does not change `Event.Validate()` or the default
SSE writer's validation. Correcting the producer preserves validation for other
event fields.

### Fixed

- Non-nil empty usage slices on terminal run events and interrupt-ID slices on suspended subagent outcomes retain their explicit `[]` representation. Nil slices remain omitted.
