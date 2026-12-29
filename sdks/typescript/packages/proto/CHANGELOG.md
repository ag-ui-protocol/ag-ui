# Changelog

## 1.0.9 — 2026-12-28

- Updates `@ag-ui/core` to 1.0.9. The Protobuf wire format is unchanged.

### Breaking changes

None.

## 1.0.8 — 2026-12-24

- Maintenance release; no consumer-facing changes. Released together with `@ag-ui/client` 1.0.8.

### Breaking changes

None.

## 1.0.7 — 2026-12-21

- Maintenance release; no consumer-facing changes. Released together with the hardening in `@ag-ui/client` 1.0.7.

### Breaking changes

None.

## 1.0.6 — 2026-12-19

- Maintenance release; no consumer-facing changes identified.

### Breaking changes

None.

## 1.0.5 — 2026-11-17

- Maintenance release; no consumer-facing changes identified.

### Breaking changes

None.

## 1.0.4 — 2026-11-05

- `zod` moved from a direct dependency to a required peer dependency (`^3.25.18 || ^4.0.0`) so the application's zod is used.

### Breaking changes

- `zod` must now be installed by the consuming application as a peer dependency (`^3.25.18 || ^4.0.0`).

## 1.0.3 — 2026-10-15

- Maintenance release; no consumer-facing changes identified.

### Breaking changes

None.

## 1.0.2 — 2026-10-05

- Maintenance release; no consumer-facing changes identified.

### Breaking changes

None.

## 1.0.1 — 2026-09-29

- Maintenance release; no consumer-facing changes identified.

### Breaking changes

None.

## 1.0.0 — 2026-09-17

- Updated for the 1.0 release with generated models and protobuf wire support.
- Protocol version emitted is now "1.0", naming the 1.0 schema address.

### Breaking changes

- Protocol version changed to "1.0"; the schema $id address moved to /spec/1.0/schema.json.
