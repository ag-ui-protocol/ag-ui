# Test the AG-UI Dart SDK

Run SDK commands from `sdks/community/dart`. The parent SDK uses Dart directly.
The Flutter example has separate setup and checks in its [README](example/README.md).

## Check the declared minimum Dart version

With Dart 3.3.0 selected, run the public package consumer:

```bash
cd tool/minimum_sdk_consumer
dart pub get
dart run bin/verify.dart
```

This is a separate package with a path dependency on the actual SDK. It resolves
only runtime dependencies, imports the public library and verifies a canonical
request and typed HTTP/SSE response against a local server. It needs neither a
Dojo server nor the SDK's dev dependencies or Flutter example. Dart 3.3's pub
automatically attempts the example when run from the SDK root, and has no
`--no-example` option. Run this consumer from its own directory instead.

CI runs this check with Dart 3.3.0 and stable. It verifies consumer compatibility;
the full SDK test suite and the Flutter example have their own checks below.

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

## SSE byte-bound verification
Run these checks from `sdks/community/dart`:

```bash
dart test test/sse/sse_parser_test.dart test/sse/sse_client_stream_test.dart test/sse/sse_client_basic_test.dart test/sse/sse_byte_bounds_http_test.dart test/client/http_endpoints_test.dart
dart test --platform chrome test/sse/sse_parser_test.dart test/sse/sse_client_stream_test.dart
dart run tool/verify_sse_byte_bounds.dart
dart --enable-vm-service=0 run tool/verify_sse_logging.dart
AGUI_SKIP_DOJO=1 dart test
dart analyze lib
dart analyze test
dart analyze tool
dart format --output=none --set-exit-if-changed lib test tool
```

The focused VM tests, both public probes, and the full non-server VM suite are
required. The Chrome command verifies JavaScript-safe limit validation and
stream lifecycle behavior. A local Chrome run may be unavailable when no
Chrome executable is installed; the dedicated Dart workflow runs it in CI.

The repository contains inherited analyzer and formatter findings. New and
changed files must add no diagnostics and must be formatted. Do not treat an
unrelated whole-package finding as evidence that the SSE checks failed.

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
