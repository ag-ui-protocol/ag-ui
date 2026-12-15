# Changelog

## Unreleased

- `HttpAgent` declares protocol 1.0, checks requests and omits activity messages.
- **Breaking**. Subscribers receive expanded events. Unknown material is stripped.
  Malformed known fields, invalid ordering and truncation fail the subscription.
  A producer error is a delivered event and can be followed by a new run.
- Custom serializers must support strict tree binding. No new runtime dependencies.

## 0.1.1 — 2026-09-09

- Maintenance release; no consumer-facing changes identified.

### Breaking changes

None.
