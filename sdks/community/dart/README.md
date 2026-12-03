# ag-ui-dart

Dart SDK for the **Agent-User Interaction (AG-UI) Protocol**.

`ag-ui-dart` provides Dart developers with strongly-typed client implementations for connecting to AG-UI compatible agent servers. Built with modern Dart patterns for robust validation, reactive programming, and seamless server-sent event streaming.

## Installation

```bash
dart pub add ag_ui
```

Or add to your `pubspec.yaml`:

```yaml
dependencies:
  ag_ui: ^0.3.0
```

## Features

- 🎯 **Dart-native** – Idiomatic Dart APIs with full type safety and null safety
- 🔗 **HTTP connectivity** – `AgUiClient` for direct server connections with SSE streaming
- 📡 **Event streaming** – Models for text messages, tool calls, state, activity, reasoning, and run lifecycle events.
- 🔄 **State management** – Models for message and state snapshots plus JSON Patch deltas
- 🛠️ **Tool interactions** – Full support for tool calls and generative UI
- ⚡ **High performance** – Efficient event decoding with backpressure handling

## Quick example

```dart
import 'dart:math';
import 'package:ag_ui/ag_ui.dart';

final _idRandom = Random.secure();

String newId() => List.generate(
  16,
  (_) => _idRandom.nextInt(256).toRadixString(16).padLeft(2, '0'),
).join();

// Initialize client
final client = AgUiClient(
  config: AgUiClientConfig(
    baseUrl: 'https://api.example.com',
    defaultHeaders: {'Authorization': 'Bearer token'},
  ),
);

// Create one thread ID for this conversation.
final threadId = newId();

// Create and send message
final input = SimpleRunAgentInput(
  threadId: threadId,
  runId: newId(),
  messages: [
    UserMessage(
      id: newId(),
      content: 'Hello from Dart!',
    ),
  ],
);

// Stream response events
await for (final event in client.runAgent('agentic_chat', input)) {
  if (event is TextMessageContentEvent) {
    print('Assistant: ${event.delta}');
  }
}
```

Keep the same `threadId` for a conversation and choose a new `runId` for each
request. Both IDs are required by the protocol request schema. The `newId()`
helper uses 128 random bits from Dart's `Random.secure()` and is reused by the
examples below.

## Package

Import `package:ag_ui/ag_ui.dart` for the public client, event and message
models, SSE support, and protocol codecs. These APIs are part of the single
`ag_ui` package.

## Documentation

- Concepts & architecture: [`docs/concepts`](https://docs.ag-ui.com/concepts/architecture)
- Full API reference: [`docs/sdk/dart`](https://docs.ag-ui.com/sdk/dart/client/overview)

## Core Usage

### Initialize Client

```dart
import 'package:ag_ui/ag_ui.dart';

final client = AgUiClient(
  config: AgUiClientConfig(
    baseUrl: 'https://api.example.com',
    defaultHeaders: {'Authorization': 'Bearer token'},
    requestTimeout: Duration(seconds: 30),
  ),
);
```

### Stream Agent Responses

```dart
final input = SimpleRunAgentInput(
  threadId: threadId,
  runId: newId(),
  messages: [
    UserMessage(
      id: newId(),
      content: 'Explain quantum computing',
    ),
  ],
);

await for (final event in client.runAgent('agentic_chat', input)) {
  switch (event.eventType) {
    case EventType.textMessageContent:
      final text = (event as TextMessageContentEvent).delta;
      print(text); // Stream tokens
      break;
    case EventType.runFinished:
      print('Complete');
      break;
    default:
      break;
  }
}
```

### Activity & Reasoning Events

```dart
import 'dart:io'; // for `stderr` in the example below

await for (final event in client.runAgent('agentic_chat', input)) {
  if (event is ActivitySnapshotEvent) {
    // `content` is `Object?` — the Python reference server may emit a
    // primitive or `null`. Guard before treating it as a structured record.
    final content = event.content;
    if (content is Map<String, dynamic>) {
      // `event.replace == true`  → discard prior content for this messageId.
      // `event.replace == false` → merge/extend on top of existing content.
      print(
        'Activity (${event.activityType}, replace=${event.replace}): $content',
      );
    } else {
      // Wire-protocol surprise: log and skip rather than crash.
      stderr.writeln(
        'ActivitySnapshotEvent.content is ${content.runtimeType}, '
        'expected Map<String, dynamic>',
      );
    }
  } else if (event is ActivityDeltaEvent) {
    print('Activity patch (${event.activityType}): ${event.patch}');
  } else if (event is ReasoningMessageContentEvent) {
    print('Reasoning: ${event.delta}');
  } else if (event is ReasoningEncryptedValueEvent) {
    // Opaque cipher payload — pass through to the next agent rather than
    // attempting to decode locally.
  }
}
```

### Multimodal Input

A `UserMessage` accepts either plain text or an ordered list of typed parts
(text, image, audio, video, document). Use `UserMessage.multimodal` for parts:

```dart
// A base64-encoded payload for an inline data part.
const base64Pdf = 'JVBERi0xLjQKJ...';

final input = SimpleRunAgentInput(
  threadId: threadId,
  runId: newId(),
  messages: [
    UserMessage.multimodal(
      id: newId(),
      parts: [
        TextInputContent('What is in this image?'),
        ImageInputContent(
          // UrlSource.mimeType is optional; DataSource requires it.
          source: UrlSource(
            value: 'https://example.com/photo.png',
            mimeType: 'image/png',
          ),
        ),
        DocumentInputContent(
          source: DataSource(value: base64Pdf, mimeType: 'application/pdf'),
        ),
      ],
    ),
  ],
);
```

The `content` getter returns the text for text-only messages and `null` for
multimodal ones; read `messageContent` for the typed union.

The default `UserMessage({content})` constructor is not `const` because it
wraps the string in `TextContent` at runtime. Use `UserMessage.fromContent` to
keep a compile-time constant — this is also the migration path if you
previously used `const UserMessage(content: '...')`:

```dart
// Before (no longer const):
// UserMessage(id: 'u-1', content: 'Hello')

// After — const-friendly:
const msg = UserMessage.fromContent(
  id: 'u-1',
  messageContent: TextContent('Hello'),
);
```

Migration: `copyWith` overrides on `UserMessage` and `ReasoningMessage` must accept
the new named parameters `Object? metadata = kUnsetSentinel` and
`Object? subagentRunId = kUnsetSentinel`; `ToolCall.copyWith` overrides must accept
`Object? metadata = kUnsetSentinel`. Forward these parameters to `super.copyWith`
so omission preserves the value and explicit `null` clears it.

### Tool-Based Interactions

```dart
List<ToolCall> toolCalls = [];

// Collect tool calls from first run
await for (final event in client.runToolBasedGenerativeUi(input)) {
  if (event is MessagesSnapshotEvent) {
    for (final msg in event.messages) {
      if (msg is AssistantMessage && msg.toolCalls != null) {
        toolCalls.addAll(msg.toolCalls!);
      }
    }
  }
}

// Process tool calls and send results
final toolResults = toolCalls.map((call) => ToolMessage(
  id: newId(),
  toolCallId: call.id,
  content: processToolCall(call),
)).toList();

final followUp = SimpleRunAgentInput(
  threadId: input.threadId,
  runId: newId(),
  messages: [...?input.messages, ...toolResults],
);

// Get final response
await for (final event in client.runToolBasedGenerativeUi(followUp)) {
  if (event is TextMessageContentEvent) {
    print(event.delta);
  }
}
```

### State Management

This example tracks object-shaped state. `applyJsonPatch` is an
application-provided helper for RFC 6902 operations.

```dart
Map<String, dynamic> state = {};
List<Message> messages = [];

await for (final event in client.runSharedState(input)) {
  switch (event.eventType) {
    case EventType.stateSnapshot:
      final snapshot = (event as StateSnapshotEvent).snapshot;
      if (snapshot is Map<String, dynamic>) {
        state = snapshot;
      }
      break;
    case EventType.stateDelta:
      // Apply JSON Patch (RFC 6902) operations
      applyJsonPatch(state, (event as StateDeltaEvent).delta);
      break;
    case EventType.messagesSnapshot:
      messages = (event as MessagesSnapshotEvent).messages;
      break;
    default:
      break;
  }
}
```

### Error Handling

The Dart SDK errors form a single hierarchy under [`AGUIError`](https://pub.dev/documentation/ag_ui/latest/ag_ui/AGUIError-class.html). Catch that base if you want one handler for everything; catch the specific subclasses below for targeted recovery. Through [`EventDecoder`](https://pub.dev/documentation/ag_ui/latest/ag_ui/EventDecoder-class.html) the wire-decode side throws [`DecodingError`]; the client-side request/transport layer throws [`TransportError`] and [`ValidationError`]; cancellation surfaces as [`CancellationError`].

```dart
final cancelToken = CancelToken();

try {
  await for (final event in client.runAgent('agent', input, cancelToken: cancelToken)) {
    // Process events
    if (shouldCancel(event)) {
      cancelToken.cancel();
      break;
    }
  }
} on TransportError catch (e) {
  print('Connection error: ${e.message}');
} on DecodingError catch (e) {
  print('Decode error: ${e.message}');
} on ValidationError catch (e) {
  print('Validation error: ${e.message}');
} on CancellationError {
  print('Request cancelled');
} on AGUIError catch (e) {
  // Catch-all for any AG-UI-originated error (covers
  // AGUIValidationError thrown directly from a `Type.fromJson` call
  // when the event isn't routed through the EventDecoder pipeline).
  print('AG-UI error: $e');
}
```

> **Cancellation note:** `CancelToken.cancel()` ends a request while it waits
> for the HTTP response. After the response arrives, it does not stop event
> delivery. Cancel the stream subscription or break out of `await for` before
> calling `await client.close()`. `close()` closes registered SSE clients and
> its HTTP client, including an injected `http.Client`, but does not cancel the
> `runAgent` stream subscription itself. An injected HTTP client can leave an
> existing response stream open after `close()`. Token cancellation does not
> abort the HTTP socket while waiting for the response. Give each `AgUiClient`
> that must close independently its own HTTP client. Closing one instance
> affects every instance that shares the same injected HTTP client.

### Proxy notes: wire-spelling normalization

The Dart SDK accepts both **camelCase** (TypeScript-canonical, e.g. `threadId`,
`runId`, `parentRunId`, `encryptedValue`, `rawEvent`) and **snake_case**
(Python-canonical, e.g. `thread_id`, `run_id`, `parent_run_id`,
`encrypted_value`, `raw_event`) on every `fromJson` factory, but always
emits **camelCase** on `toJson` — there is no opt-in to snake_case wire
output.

If you use the Dart SDK as a proxy between a snake_case-emitting Python
server and a strictly snake_case-only consumer, you must convert keys
back at the boundary. The TypeScript and Python canonical SDKs both
tolerate the camelCase form on input, so this is rarely an issue in
practice — but a strict snake_case consumer is technically protocol-valid
and will see a normalized payload from a Dart middle-tier.

Within a single `BaseEvent.rawEvent` round-trip the spelling is
preserved by the helper that reads both keys (`rawEvent` /
`raw_event`); the camelCase emit on the Dart side is the only
normalization point.

## Complete Example

```dart
import 'dart:io';
import 'dart:math';
import 'package:ag_ui/ag_ui.dart';

final _idRandom = Random.secure();

String newId() => List.generate(
  16,
  (_) => _idRandom.nextInt(256).toRadixString(16).padLeft(2, '0'),
).join();

void main() async {
  // Initialize client from environment
  final client = AgUiClient(
    config: AgUiClientConfig(
      baseUrl: Platform.environment['AGUI_BASE_URL'] ?? 'http://localhost:8000',
      defaultHeaders: Platform.environment['AGUI_API_KEY'] != null
          ? {'Authorization': 'Bearer ${Platform.environment['AGUI_API_KEY']}'}
          : const {},
    ),
  );

  final threadId = newId();

  // Interactive chat loop
  stdout.write('You: ');
  final userInput = stdin.readLineSync() ?? '';

  final input = SimpleRunAgentInput(
    threadId: threadId,
    runId: newId(),
    messages: [
      UserMessage(
        id: newId(),
        content: userInput,
      ),
    ],
  );

  stdout.write('Assistant: ');
  await for (final event in client.runAgent('agentic_chat', input)) {
    if (event is TextMessageContentEvent) {
      stdout.write(event.delta);
    } else if (event is ToolCallStartEvent) {
      print('\nCalling tool: ${event.toolCallName}');
    } else if (event.eventType == EventType.runFinished) {
      print('\nDone!');
      break;
    }
  }

  await client.close();
}
```

## Migrating from 0.1.0

0.2.0 introduces one source-breaking change for callers that construct
events directly:

- **`ToolCallResultEvent.role` is now `ToolCallResultRole?` instead of
  `String?`.** Update direct constructions:

  ```dart
  // Before (0.1.0)
  ToolCallResultEvent(
    messageId: '...',
    toolCallId: '...',
    content: '...',
    role: 'tool',
  );

  // After (0.2.0)
  ToolCallResultEvent(
    messageId: '...',
    toolCallId: '...',
    content: '...',
    role: ToolCallResultRole.tool,
  );
  ```

  Wire decoding is unaffected: an unknown `role` string on the wire is
  absorbed via `ToolCallResultRole.fromString` and falls back to
  `ToolCallResultRole.tool` for forward compatibility. See
  [`CHANGELOG.md`](CHANGELOG.md) "Breaking Changes" for the full
  rationale.

- **`TimeoutError` was renamed to `AGUITimeoutError`** to avoid
  shadowing `dart:async.TimeoutError` (raised by `Future.timeout(...)` /
  `Stream.timeout(...)`). The bare name is preserved as a deprecated
  typedef alias and will be removed in 1.0.0:

  ```dart
  // Before (0.1.0)
  } on TimeoutError catch (e) { /* ... */ }

  // After (0.2.0)
  } on AGUITimeoutError catch (e) { /* ... */ }
  ```

  If you import both `package:ag_ui/ag_ui.dart` and `dart:async`, prefer
  the new name to avoid a symbol collision and to ensure raw
  `dart:async.TimeoutError` instances (very common from any
  `.timeout(...)` call) are not silently absorbed by an `on TimeoutError`
  arm targeting the SDK type.

  Note for the inverse case: if you previously meant
  `dart:async.TimeoutError` and were accidentally catching SDK instances
  (because `package:ag_ui/ag_ui.dart`'s `TimeoutError` won the unqualified
  name resolution), the rename surfaces the prior collision. After you
  migrate to `AGUITimeoutError`, the bare `TimeoutError` arm now
  unambiguously refers to `dart:async.TimeoutError` — runtime behavior
  changes accordingly.

The `THINKING_TEXT_MESSAGE_*` event types are also deprecated in 0.2.0
in favor of the canonical `REASONING_*` events; decoding remains
supported until 1.0.0. See `CHANGELOG.md` "Deprecated" for the migration
mapping.

## Errors

The SDK exposes a small error hierarchy that is intentionally split by origin:

- `AGUIError` — the SDK-wide root. Catching `on AGUIError` covers every
  error the SDK can raise: runtime, transport, decoding, AND direct-factory
  validation. Use this when you want a single catch-all.
- `AgUiError` — extends `AGUIError`. Covers runtime / transport / decoding:
  `TransportError`, `AGUITimeoutError`, `CancellationError`, `DecodingError`,
  and the client-side `ValidationError`. Catch this when you want to scope
  to "the SDK encountered a runtime problem" but explicitly do NOT want to
  catch direct-factory validation errors. (`TimeoutError` is preserved as
  a deprecated alias for `AGUITimeoutError`; prefer the new name to avoid
  shadowing `dart:async.TimeoutError`.)
- `AGUIValidationError` — extends `AGUIError` (NOT `AgUiError`). Thrown by
  `*.fromJson` factory constructors at the wire-decoding boundary. When
  events flow through `EventDecoder`, this is wrapped as `DecodingError`,
  so consumers using the decoder pipeline never see this directly. Direct
  factory callers (`TextMessageStartEvent.fromJson(...)`) do.
- `EncoderError` and its subtypes (`DecodeError`, `EncodeError`,
  encoder-side `ValidationError`) extend `AGUIError`. The `EventDecoder`
  pipeline rethrows these unchanged so callers can pattern-match by type.

Recommended catch recipe in production code that uses `EventDecoder`:

```dart
try {
  for (final event in stream) { handle(event); }
} on DecodingError catch (e) {
  // Wire-format problem — log e.field, e.expectedType, e.actualValue.
} on TransportError catch (e) {
  // HTTP / SSE transport failure.
} on AgUiError catch (e) {
  // Anything else from the runtime/transport family.
} on AGUIError catch (e) {
  // Catch-all (would also catch direct-factory AGUIValidationError if you
  // ever bypass the decoder).
}
```

## Examples

The [Flutter example](example/README.md) connects to the Go example server
and demonstrates chat, tool interactions, state updates, and streamed messages.
Its README describes the Flutter toolchain and server setup.

## Testing

Run these commands from `sdks/community/dart`:

```bash
dart pub get --no-example
AGUI_SKIP_DOJO=1 dart test
```

The suite includes local integration tests. The environment variable skips
live Dojo cases while keeping local decoder and in-process HTTP tests enabled.
See [the test guide](TEST_GUIDE.md) to run against a Dojo server.

## Contributing

Contributions are welcome! Please:
1. Fork the repository
2. Create a feature branch
3. Add tests for new functionality
4. Ensure all tests pass
5. Submit a pull request

## Cipher-data preservation

Some AG-UI events (`ReasoningEncryptedValueEvent`, `ReasoningMessage`, `ToolMessage`) carry
opaque cipher payloads that must be forwarded verbatim between agents. This SDK implements
defense-in-depth around those payloads:

**Success paths** preserve an explicitly supplied `rawEvent` or `raw_event`
field on ordinary events. The SDK does not automatically store the entire SSE
payload in `BaseEvent.rawEvent`.

- `ReasoningEncryptedValueEvent` always sets `rawEvent` to null, in both its
  constructor and `fromJson` factory. Its constructor has no `rawEvent` argument.
- `RunStartedEvent.fromJson` checks cipher fields in `input.messages`.
  `MessagesSnapshotEvent.fromJson` checks its `messages`. Both clear `rawEvent`
  when those messages carry cipher data. These checks do not sanitize
  `input.state`, other application data, or arbitrary fields in a supplied raw
  map. Handle sensitive data in those locations explicitly.
- When directly constructing `RunStartedEvent` or `MessagesSnapshotEvent`
  with cipher data, pass `rawEvent: null`. Their constructor guards do not
  sanitize supplied maps or detect every cipher field in arbitrary data.

Retain the original bytes before decoding for byte-exact forwarding. A decoded
map preserves parsed data, but loses JSON whitespace and escape spelling.
`toJson()` serializes parsed fields and cannot preserve exact wire bytes.

**Error paths** omit the enclosing error's raw `json` map on specific decoding
paths. `RunStartedEvent.fromJson` does this when input decoding throws an
`AGUIValidationError`; `MessagesSnapshotEvent.fromJson` does this when wrapping
a nested message error. Cipher-specific field readers also omit that map.
Outer field checks can still attach the original event map to
`AGUIValidationError.json`, and error values or causes may contain application
data. Treat exceptions as potentially sensitive and redact diagnostics before
logging them.

**`copyWith` and `rawEvent`** usually preserve the existing value when passed
null. `RunStartedEvent` and `MessagesSnapshotEvent` apply additional cipher
checks and allow explicit clearing. To clear an ordinary event's `rawEvent`,
construct a new event with `rawEvent: null`.

## License

This SDK is part of the AG-UI Protocol project. See the [main repository](https://github.com/ag-ui-protocol/ag-ui) for license information.
