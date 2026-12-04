# Test the AG-UI Dart SDK

Run SDK commands from `sdks/community/dart`. The parent SDK uses Dart directly.
The Flutter example has separate setup and checks in its [README](example/README.md).

## Run without a live server

```bash
dart pub get --no-example
AGUI_SKIP_DOJO=1 dart test
```

`AGUI_SKIP_DOJO=1` skips live cases in `dojo_smoke_test.dart` and
`dojo_resilience_test.dart`. Local tests in the resilience suite still run,
including the in-process HTTP server case. The tests do not use a
`requires-server` tag.

The suite covers SSE parsing and streaming, protocol codecs, events, message
and input types, client configuration, validation, and error handling.
`test/integration/event_decoding_integration_test.dart`,
`fixtures_integration_test.dart`, and `dojo_new_events_decode_test.dart` use
local fixtures or synthesized payloads and need no external server.

## Public API compatibility

Run the public import, constructor, copying, JSON, and exhaustive-switch probes:

```bash
dart test test/public_api_compatibility_test.dart
```

These tests preserve the Dart SDK's existing API, including deprecated variants.
They do not define canonical protocol parity. Current protocol definitions and
stream fixtures live in `spec/1.0/schema.json` and `spec/1.0/conformance/` at the
repository root. The compatibility probes need neither peer SDKs nor Git history.

## Run against a Dojo server

Start a compatible Dojo server, then run:

```bash
AGUI_DOJO_BASE_URL=http://127.0.0.1:18000 dart test test/integration
```

Leave `AGUI_SKIP_DOJO` unset for this command. The live suites use
`AGUI_DOJO_BASE_URL`, then `AGUI_BASE_URL`, then `http://127.0.0.1:18000`.
They probe `/openapi.json` and report skips when the server is unreachable.
A passing run with those cases skipped does not verify live interoperability.

For the full suite with the same server, run:

```bash
AGUI_DOJO_BASE_URL=http://127.0.0.1:18000 dart test
```

## Run one test file

```bash
dart test test/integration/dojo_new_events_decode_test.dart
```

This decoder suite runs locally despite the `dojo_` filename prefix.
