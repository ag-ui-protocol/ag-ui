# Changelog

## Unreleased

- Use the matching core models and strict serializer contract. Preserve upstream
  versions on forwarded events. A producer originating a run declares protocol 1.0.
- **Breaking**. Recompile against the new content and parameter accessors.
  With the updated Jackson adapter, malformed requests that previously relied on
  scalar coercion or omitted required messages are rejected.

## 0.1.1 — 2026-09-09

- Maintenance release; no consumer-facing changes identified.

### Breaking changes

None.
