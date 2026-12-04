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
  ag_ui: ^0.4.0
```

## Features

- 🎯 **Dart-native** – Idiomatic Dart APIs with full type safety and null safety
- 🔗 **HTTP connectivity** – `AgUiClient` for direct server connections with SSE streaming
- 📡 **Event streaming** – Models for text messages, tool calls, state, activity, reasoning, and run lifecycle events.
- 🔄 **State management** – Models for message and state snapshots plus JSON Patch deltas
- 🛠️ **Tool interactions** – Full support for tool calls and generative UI
- ⚡ **High performance** – Efficient event decoding with backpressure handling

## Wire protocol version

Both `runAgent` and `runAgentInput` send `"protocolVersion": "1.0"`.
For an endpoint known to predate this field, set
`declareProtocolVersion: false` in its `AgUiClientConfig` to omit it.
A decoded `RunStartedEvent.protocolVersion` is the producer's own declaration
and can be absent even when the client declared its version.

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

## Bounded SSE byte parsing

`SseParser` and `SseClient` place finite limits on decoded SSE content. The
limits count UTF-16 code units, which is the unit reported by Dart
`String.length`.

- `maxDataCodeUnits` limits accumulated `data:` content and each `event:`
  value. Its default is 8 Mi code units.
- `maxLineCodeUnits` limits every decoded physical line, including comments,
  unknown fields, and unterminated lines. It defaults to
  `maxDataCodeUnits + 7`, which accommodates the `event: ` prefix.
- Both values must be positive and no greater than `9007199254740991`, the
  largest integer represented exactly on Dart JavaScript targets.

```dart
final client = SseClient(
  maxDataCodeUnits: 1024,
  maxLineCodeUnits: 2048,
);

await for (final message in client.parseStream(response.stream)) {
  handleMessage(message);
}
```

Raw byte parsing uses strict incremental UTF-8 decoding. It preserves LF, CR,
CRLF, initial BOM, and valid final unterminated-message behavior. An oversized
line or malformed UTF-8 sequence ends that parse call with a content-free
`FormatException`, discards partial message state, and cancels the input
subscription. `SseClient.connect` retains its existing reconnect behavior.

The parser bounds its own unfinished line, decoded slice, event fields, and
sticky ID. A paused stream may also retain one byte chunk supplied by the
producer. Transport queues and messages retained by the consumer remain under
their respective owners.

## Compact chunks in client streams

`AgUiClient.runAgent` and `runAgentInput` expand `TEXT_MESSAGE_CHUNK`,
`TOOL_CALL_CHUNK`, and `REASONING_MESSAGE_CHUNK` into start, content, and end
events. Each producer has one pending stream. A new message or a different
chunk kind closes that producer's previous stream. Parent and subagent streams
can interleave without closing each other.

A continuation can omit its ID and owner when the open stream is unambiguous.
An open parent stream takes precedence over subagent streams of the same kind.
Conflicting repeated opener fields and ambiguous continuations fail the request.
The existing optional-null compatibility remains supported.

Subagent success and error events close that invocation's pending stream before
the terminal event. Run boundaries and message snapshots close all pending
streams. Cancellation, source errors, and end of input discard pending state
without generating end events.

Standalone `EventDecoder` and `EventStreamAdapter` calls return one typed event
per wire record, including compact chunks. Client expansion happens after that
decoding boundary.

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

Redirects are not followed; configure the final URL. A 3xx response fails the
request with a `TransportError` that names the status and the origin of the
request URL. `SseClient.connect` fails the same way. In a browser, the browser
sends the request, and a redirect fails as a network error that does not name
the status. This needs package:http 1.3.0 or later, which the SDK requires
(it also requires Dart 3.4.0 or later).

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

### Interrupt and resume a run

`RunFinishedEvent.outcome` distinguishes `RunFinishedSuccessOutcome`,
`RunFinishedInterruptOutcome`, and `RunFinishedCancelledOutcome`. An absent
outcome means success. A success outcome can name `pendingToolCallIds` for the
application to answer through later input messages. A cancelled run has nothing
to resume.

A resume uses a new run ID on the same thread. Include one entry for every
interrupt from the most recent interrupted run, either resolved or explicitly
abandoned with `ResumeStatus.cancelled`. Omission does not abandon an interrupt.
Keep the conversation messages and state needed by your agent in the resumed
input. In this example, `run-1` on `thread-1` returned `approval-1` and
`optional-value-1`; `run-2` answers both.

```dart
final input = RunAgentInput(
  threadId: 'thread-1',
  runId: 'run-2',
  messages: [],
  tools: [],
  context: [],
  resume: [
    ResumeEntry(
      interruptId: 'approval-1',
      status: ResumeStatus.resolved,
      payload: {'approved': true},
    ),
    ResumeEntry(
      interruptId: 'optional-value-1',
      status: ResumeStatus.cancelled,
    ),
  ],
);
await for (final event in client.runAgentInput('agent', input)) {
  print(event.type);
}
```

`SimpleRunAgentInput` also accepts `resume`. The typed `runAgentInput` path
preserves arbitrary JSON values for `state` and `forwardedProps`, and omits
unset optional fields. Required fields and unlisted optional nulls remain
validated. The documented legacy whole-null `RUN_FINISHED.outcome`, resume
`payload`, and success `pendingToolCallIds` fields decode as absent, and
serializers omit them. Nulls nested in arbitrary JSON remain data. `copyWith`
methods accept null to clear optional values in memory.
Interrupt and outcome decoders ignore unrecognized protocol properties while
validating required fields and known field types. An unrecognized optional
outcome variant is omitted from the received terminal event. Serialization
emits declared fields and preserves arbitrary nested application JSON.
A response can replay earlier runs before the requested run. Historical
terminals remain in the stream and do not end the request. Transport EOF ends
the response immediately. After the requested run's terminal, the client keeps
reading for an allowed late `RUN_ERROR`; that event means the run failed even
if `RUN_FINISHED` came first. `connectionTimeout` bounds this drain with one
absolute deadline, including when the server keeps the response open. Heartbeat
comments do not extend it. Events arriving after this transport policy limit
cannot be observed.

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

On the SSE response path, `CancelToken.cancel()` or `cancelRun(runId)` cancels
the owned byte subscription, stops buffered event delivery, and surfaces
`CancellationError`. This applies to both `runAgent` and `runAgentInput`, including
while a requested terminal is being drained. Cleanup releases the local run ID
without closing the shared HTTP client. An encoder may translate the wire run
ID; `cancelRun` still takes the caller's local ID.

The header wait observes cancellation, but an already-cancelled token can still
initiate the POST before that cancellation is processed. Skip the call when the
token is already cancelled if dispatch must be avoided. HTTP error bodies with
status 400 or higher are collected before the token-aware SSE subscription, so
post-header cancellation does not interrupt that collection.

`await client.close()` cancels active requests and closes its HTTP client,
including an injected `http.Client`. Give each `AgUiClient` that must close
independently its own HTTP client. Closing one instance affects every instance
that shares the same injected HTTP client.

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

  String? activeRunId;
  RunFinishedEvent? requestedFinish;
  String? requestedError;

  stdout.write('Assistant: ');
  try {
    await for (final event in client.runAgent('agentic_chat', input)) {
      if (event is RunStartedEvent) {
        activeRunId = event.threadId == input.threadId ? event.runId : null;
      } else if (event is RunFinishedEvent) {
        if (event.threadId == input.threadId && event.runId == input.runId) {
          requestedFinish = event;
        }
      } else if (activeRunId == input.runId) {
        if (event is RunErrorEvent) {
          requestedError = event.message;
        } else if (event is TextMessageContentEvent) {
          stdout.write(event.delta);
        } else if (event is ToolCallStartEvent) {
          print('\nCalling tool: ${event.toolCallName}');
        }
      }
    }

    if (requestedError != null) {
      stderr.writeln('\nRun failed: $requestedError');
      exitCode = 1;
    } else if (requestedFinish == null) {
      stderr.writeln('\nStream ended without the requested run completing.');
      exitCode = 1;
    } else if (requestedFinish.outcome is RunFinishedInterruptOutcome) {
      print('\nRun interrupted.');
    } else if (requestedFinish.outcome is RunFinishedCancelledOutcome) {
      print('\nRun cancelled.');
    } else {
      print('\nDone!');
    }
  } finally {
    await client.close();
  }
}
```

The example scopes untagged `RUN_ERROR` events using `RUN_STARTED` and matches
completion to the requested thread and run. It reports the result after the
SDK stream ends, subject to the bounded terminal-drain policy described above.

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
