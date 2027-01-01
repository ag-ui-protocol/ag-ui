// Conformance harness: drives the public [AgUiClient] with the shared
// 1.0 fixtures in `spec/1.0/conformance/streams/*.json` and asserts the
// outcome the specification requires.
//
// Mirrors the TypeScript lane (`sdks/typescript/packages/client/src/
// conformance/`): one replayed stream plus the observable outcome. The
// Dart client has no agent/reducer of its own, so "assembled messages"
// are built here from the delivered events with the same rules the
// TypeScript reducer applies (a TOOL_CALL_RESULT mints the tool message
// after the assistant message that made the call; a MESSAGES_SNAPSHOT
// restates the conversation).
//
// Warnings have no Dart channel, so `noWarnings` is not asserted here.
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:ag_ui/src/client/client.dart';
import 'package:ag_ui/src/client/config.dart';
import 'package:ag_ui/src/events/events.dart';
import 'package:http/http.dart' as http;
import 'package:test/test.dart';

class _MockStreamingClient extends http.BaseClient {
  _MockStreamingClient(this._handler);

  final Future<http.StreamedResponse> Function(http.BaseRequest) _handler;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) =>
      _handler(request);
}

/// The events a fixture stream delivered before completion or rejection,
/// plus the rejection error, if any.
typedef _DriveResult = ({List<BaseEvent> delivered, Object? error});

Future<_DriveResult> _drive(List<dynamic> stream) async {
  final sse = stream
      .map((event) => utf8.encode('data: ${json.encode(event)}\n\n'))
      .toList();
  final mock = _MockStreamingClient(
    (_) async => http.StreamedResponse(
      Stream.fromIterable(sse),
      200,
      headers: {'content-type': 'text/event-stream'},
    ),
  );
  final client = AgUiClient(
    config: AgUiClientConfig(baseUrl: 'https://api.example.com'),
    httpClient: mock,
  );
  final delivered = <BaseEvent>[];
  Object? error;
  try {
    await for (final event
        in client.runAgent('test_endpoint', const SimpleRunAgentInput())) {
      delivered.add(event);
    }
  } on Object catch (e) {
    error = e;
  } finally {
    await client.close();
  }
  return (delivered: delivered, error: error);
}

Map<String, dynamic> _loadFixture(String name) {
  final file = File('../../../spec/1.0/conformance/streams/$name.json');
  return json.decode(file.readAsStringSync()) as Map<String, dynamic>;
}

/// Assembles the conversation messages from delivered events.
///
/// Only the shapes the fixtures in this file assert on are assembled:
/// text messages (START/CONTENT/END), tool calls (START/ARGS/END on the
/// parent assistant message) and tool results (minted after the parent
/// assistant message). A MESSAGES_SNAPSHOT restates the conversation.
List<Map<String, dynamic>> _assembleMessages(List<BaseEvent> events) {
  final messages = <Map<String, dynamic>>[];
  Map<String, dynamic>? findMessage(String id) {
    for (final message in messages) {
      if (message['id'] == id) {
        return message;
      }
    }
    return null;
  }

  for (final event in events) {
    switch (event) {
      case TextMessageStartEvent(:final messageId, :final role):
        messages.add({
          'id': messageId,
          'role': role.value,
          'content': '',
        });
      case TextMessageContentEvent(:final messageId, :final delta):
        final message = findMessage(messageId);
        if (message != null) {
          message['content'] = '${message['content']}$delta';
        }
      case ToolCallStartEvent(
          :final toolCallId,
          :final toolCallName,
          :final parentMessageId,
        ):
        var parent =
            parentMessageId == null ? null : findMessage(parentMessageId);
        parent ??= {
          'id': parentMessageId,
          'role': 'assistant',
          'content': '',
          'toolCalls': <Map<String, dynamic>>[],
        };
        if (!messages.contains(parent)) {
          messages.add(parent);
        }
        (parent['toolCalls'] as List).add({
          'id': toolCallId,
          'name': toolCallName,
          'args': '',
        });
      case ToolCallArgsEvent(:final toolCallId, :final delta):
        for (final message in messages) {
          final calls = message['toolCalls'] as List?;
          if (calls == null) {
            continue;
          }
          for (final call in calls.cast<Map<String, dynamic>>()) {
            if (call['id'] == toolCallId) {
              call['args'] = '${call['args']}$delta';
            }
          }
        }
      case ToolCallResultEvent(
          :final messageId,
          :final toolCallId,
          :final content,
        ):
        var parentIndex = -1;
        for (var i = 0; i < messages.length; i++) {
          final calls = messages[i]['toolCalls'] as List?;
          if (calls != null &&
              calls.any(
                (call) => (call as Map<String, dynamic>)['id'] == toolCallId,
              )) {
            parentIndex = i;
            break;
          }
        }
        final toolMessage = <String, dynamic>{
          'id': messageId,
          'role': 'tool',
          'toolCallId': toolCallId,
          // Plain-text today; #3573 switches this to the multipart
          // union's `toJson()` once `content` is a `ToolResultContent`.
          'content': content,
        };
        messages.insert(parentIndex + 1, toolMessage);
      case MessagesSnapshotEvent(messages: final snapshotMessages):
        messages
          ..clear()
          ..addAll(
            snapshotMessages.map(
              (message) => message.toJson(),
            ),
          );
      default:
        break;
    }
  }
  return messages;
}

/// Projects [actual] onto the keys [expected] names, recursing into maps
/// and lists, so a fixture can subset-match a message without naming
/// every field.
Object? _project(Object? actual, Object? expected) {
  if (expected is Map<String, dynamic>) {
    final actualMap = actual! as Map<String, dynamic>;
    return {
      for (final key in expected.keys)
        key: _project(actualMap[key], expected[key]),
    };
  }
  if (expected is List) {
    final actualList = actual! as List;
    return [
      for (var i = 0; i < expected.length; i++)
        _project(actualList[i], expected[i]),
    ];
  }
  return actual;
}

void _assertMessages(
  List<Map<String, dynamic>> actual,
  Map<String, dynamic> expected,
) {
  expect(actual.length, equals(expected['messageCount']));
  final expectedMessages = expected['messages'] as List;
  for (var i = 0; i < expectedMessages.length; i++) {
    final expected = expectedMessages[i] as Map<String, dynamic>;
    expect(_project(actual[i], expected), equals(expected));
  }
}

void main() {
  group('conformance fixtures (#3572 sequence verification)', () {
    // The three reproduced cases from the issue: each stream must be
    // rejected at the public client boundary, surfacing the fixture's
    // errorContains substring, and only the prefix before the violating
    // event may reach application code.
    test('content-without-start-fatal', () async {
      final fixture = _loadFixture('content-without-start-fatal');
      final expected = fixture['expect'] as Map<String, dynamic>;
      final result = await _drive(fixture['stream'] as List<dynamic>);
      expect(result.error, isNotNull);
      expect(result.error.toString(), contains(expected['errorContains']));
      expect(
        result.delivered.map((event) => event.type).toList(),
        equals(['RUN_STARTED']),
      );
    });

    test('step-finished-without-start-fatal', () async {
      final fixture = _loadFixture('step-finished-without-start-fatal');
      final expected = fixture['expect'] as Map<String, dynamic>;
      final result = await _drive(fixture['stream'] as List<dynamic>);
      expect(result.error, isNotNull);
      expect(result.error.toString(), contains(expected['errorContains']));
      expect(
        result.delivered.map((event) => event.type).toList(),
        equals(['RUN_STARTED']),
      );
    });

    test('open-message-at-run-finished-fatal', () async {
      final fixture = _loadFixture('open-message-at-run-finished-fatal');
      final expected = fixture['expect'] as Map<String, dynamic>;
      final result = await _drive(fixture['stream'] as List<dynamic>);
      expect(result.error, isNotNull);
      expect(result.error.toString(), contains(expected['errorContains']));
      expect(
        result.delivered.map((event) => event.type).toList(),
        equals(['RUN_STARTED', 'TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT']),
      );
    });

    // The same boundaries, beyond the three reproduced cases.
    test('tool and reasoning boundaries reject orphaned continuations',
        () async {
      for (final stream in [
        [
          {'type': 'RUN_STARTED', 'threadId': 't', 'runId': 'r'},
          {'type': 'TOOL_CALL_ARGS', 'toolCallId': 'tc', 'delta': '{}'},
        ],
        [
          {'type': 'RUN_STARTED', 'threadId': 't', 'runId': 'r'},
          {
            'type': 'REASONING_MESSAGE_CONTENT',
            'messageId': 'm',
            'delta': 'x',
          },
        ],
        [
          {'type': 'RUN_STARTED', 'threadId': 't', 'runId': 'r'},
          {'type': 'REASONING_END', 'messageId': 'm'},
        ],
        [
          {'type': 'RUN_STARTED', 'threadId': 't', 'runId': 'r'},
          {
            'type': 'TEXT_MESSAGE_START',
            'messageId': 'm',
            'role': 'assistant',
          },
          {
            'type': 'TEXT_MESSAGE_START',
            'messageId': 'm',
            'role': 'assistant',
          },
        ],
        [
          {'type': 'RUN_STARTED', 'threadId': 't', 'runId': 'r'},
          {
            'type': 'TOOL_CALL_START',
            'toolCallId': 'tc',
            'toolCallName': 'lookup',
            'parentMessageId': 'm',
          },
          {'type': 'RUN_FINISHED', 'threadId': 't', 'runId': 'r'},
        ],
      ]) {
        final result = await _drive(stream);
        expect(result.error, isNotNull, reason: json.encode(stream));
      }
    });

    test('a run cannot be re-started while it is active', () async {
      final result = await _drive([
        {'type': 'RUN_STARTED', 'threadId': 't', 'runId': 'r'},
        {'type': 'RUN_STARTED', 'threadId': 't', 'runId': 'other'},
      ]);
      expect(result.error, isNotNull);
      // SubagentSequence rejects first with its own wording; the
      // SequenceVerifier carries the parallel rule for the same boundary.
      expect(
        result.error.toString(),
        contains('Cannot start another run while the current run is active'),
      );
    });

    test('events after RUN_FINISHED are rejected', () async {
      final result = await _drive([
        {'type': 'RUN_STARTED', 'threadId': 't', 'runId': 'r'},
        {'type': 'RUN_FINISHED', 'threadId': 't', 'runId': 'r'},
        {
          'type': 'TEXT_MESSAGE_START',
          'messageId': 'm',
          'role': 'assistant',
        },
      ]);
      expect(result.error, isNotNull);
      expect(result.error.toString(), contains('already finished'));
    });
  });

  group('sequence verification preserves legitimate traffic (#3572)', () {
    test('replay: a snapshotted message may be re-opened', () async {
      final result = await _drive([
        {
          'type': 'MESSAGES_SNAPSHOT',
          'messages': [
            {'id': 'm', 'role': 'assistant', 'content': 'history'},
          ],
        },
        {'type': 'RUN_STARTED', 'threadId': 't', 'runId': 'r'},
        {'type': 'TEXT_MESSAGE_START', 'messageId': 'm', 'role': 'assistant'},
        {'type': 'TEXT_MESSAGE_CONTENT', 'messageId': 'm', 'delta': 'more'},
        {'type': 'TEXT_MESSAGE_END', 'messageId': 'm'},
        {'type': 'RUN_FINISHED', 'threadId': 't', 'runId': 'r'},
      ]);
      expect(result.error, isNull);
      expect(
        result.delivered.map((event) => event.type).toList(),
        equals([
          'MESSAGES_SNAPSHOT',
          'RUN_STARTED',
          'TEXT_MESSAGE_START',
          'TEXT_MESSAGE_CONTENT',
          'TEXT_MESSAGE_END',
          'RUN_FINISHED',
        ]),
      );
    });

    test('child attribution passes through untouched', () async {
      final result = await _drive([
        {'type': 'RUN_STARTED', 'threadId': 't', 'runId': 'r'},
        {
          'type': 'SUBAGENT_STARTED',
          'subagentRunId': 's1',
          'name': 'worker',
        },
        {
          'type': 'TEXT_MESSAGE_START',
          'messageId': 'm',
          'role': 'assistant',
          'subagentRunId': 's1',
        },
        {
          'type': 'TEXT_MESSAGE_CONTENT',
          'messageId': 'm',
          'delta': 'from the child',
          'subagentRunId': 's1',
        },
        {
          'type': 'TEXT_MESSAGE_END',
          'messageId': 'm',
          'subagentRunId': 's1',
        },
        {'type': 'SUBAGENT_FINISHED', 'subagentRunId': 's1'},
        {'type': 'RUN_FINISHED', 'threadId': 't', 'runId': 'r'},
      ]);
      expect(result.error, isNull);
      expect(result.delivered, hasLength(7));
    });

    test('late RUN_ERROR after RUN_FINISHED is delivered', () async {
      final result = await _drive([
        {'type': 'RUN_STARTED', 'threadId': 't', 'runId': 'r'},
        {'type': 'TEXT_MESSAGE_START', 'messageId': 'm', 'role': 'assistant'},
        {'type': 'TEXT_MESSAGE_CONTENT', 'messageId': 'm', 'delta': 'done'},
        {'type': 'TEXT_MESSAGE_END', 'messageId': 'm'},
        {'type': 'RUN_FINISHED', 'threadId': 't', 'runId': 'r'},
        {'type': 'RUN_ERROR', 'message': 'late failure'},
      ]);
      expect(result.error, isNull);
      expect(
        result.delivered.map((event) => event.type).toList(),
        equals([
          'RUN_STARTED',
          'TEXT_MESSAGE_START',
          'TEXT_MESSAGE_CONTENT',
          'TEXT_MESSAGE_END',
          'RUN_FINISHED',
          'RUN_ERROR',
        ]),
      );
      final messages = _assembleMessages(result.delivered);
      expect(messages, hasLength(1));
      expect(messages.single['content'], equals('done'));
    });

    test('a new run may start after RUN_ERROR', () async {
      final fixture = _loadFixture('run-error-then-new-run-continues');
      final expected = fixture['expect'] as Map<String, dynamic>;
      final result = await _drive(fixture['stream'] as List<dynamic>);
      expect(result.error, isNull);
      expect(
        result.delivered.map((event) => event.type).toList(),
        equals(expected['eventTypes']),
      );
      _assertMessages(_assembleMessages(result.delivered), expected);
    });

    // Paired control: the frozen cancelled-outcome fixture is accepted
    // whole (partial text retained, outcome intact), while omitting
    // only its explicit TEXT_MESSAGE_END rejects the terminal — a
    // cancelled outcome does not excuse an open message.
    test('cancelled outcome accepted; missing TEXT_MESSAGE_END rejected',
        () async {
      final fixture = _loadFixture('run-finished-cancelled-outcome-accepted');
      final expected = fixture['expect'] as Map<String, dynamic>;
      final stream = fixture['stream'] as List<dynamic>;

      final accepted = await _drive(stream);
      expect(accepted.error, isNull);
      expect(
        accepted.delivered.map((event) => event.type).toList(),
        equals(expected['eventTypes']),
      );
      _assertMessages(_assembleMessages(accepted.delivered), expected);
      final terminal = accepted.delivered.last as RunFinishedEvent;
      expect(terminal.outcome?.type, equals('cancelled'));

      final withoutEnd = [
        for (final event in stream)
          if ((event as Map<String, dynamic>)['type'] != 'TEXT_MESSAGE_END')
            event,
      ];
      final rejected = await _drive(withoutEnd);
      expect(rejected.error, isNotNull);
      expect(
        rejected.error.toString(),
        contains("Cannot send 'RUN_FINISHED' while text messages are "
            'still active'),
      );
      expect(
        rejected.delivered.map((event) => event.type).toList(),
        equals(['RUN_STARTED', 'TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT']),
      );
      // The partial text delivered before the stop stays delivered.
      final messages = _assembleMessages(rejected.delivered);
      expect(messages, hasLength(1));
      expect(messages.single['content'], equals('delivered before the stop'));
    });

    // Paired control: with a pending child compact stream, the
    // synthesized child END is delivered before SUBAGENT_FINISHED
    // whether or not the explicit parent END is present; only the
    // former accepts RUN_FINISHED, because the parent message is
    // otherwise still open at the terminal.
    test('pending child compact stream closes before SUBAGENT_FINISHED',
        () async {
      List<dynamic> stream({required bool parentEnd}) => [
            {'type': 'RUN_STARTED', 'threadId': 't', 'runId': 'r'},
            {
              'type': 'SUBAGENT_STARTED',
              'subagentRunId': 's1',
              'name': 'worker',
            },
            {
              'type': 'TEXT_MESSAGE_START',
              'messageId': 'parent-m',
              'role': 'assistant',
            },
            {
              'type': 'TEXT_MESSAGE_CONTENT',
              'messageId': 'parent-m',
              'delta': 'parent ',
            },
            {
              'type': 'TEXT_MESSAGE_CHUNK',
              'messageId': 'child-m',
              'role': 'assistant',
              'delta': 'child ',
              'subagentRunId': 's1',
            },
            if (parentEnd)
              {'type': 'TEXT_MESSAGE_END', 'messageId': 'parent-m'},
            {'type': 'SUBAGENT_FINISHED', 'subagentRunId': 's1'},
            {'type': 'RUN_FINISHED', 'threadId': 't', 'runId': 'r'},
          ];

      void expectChildEndBeforeSubagentFinished(List<BaseEvent> delivered) {
        final childEndIndex = delivered.indexWhere(
          (event) =>
              event is TextMessageEndEvent && event.messageId == 'child-m',
        );
        final subagentFinishedIndex = delivered.indexWhere(
          (event) => event.type == 'SUBAGENT_FINISHED',
        );
        expect(childEndIndex, isNonNegative);
        expect(subagentFinishedIndex, isNonNegative);
        expect(childEndIndex, lessThan(subagentFinishedIndex));
        final childEnd = delivered[childEndIndex] as TextMessageEndEvent;
        expect(childEnd.subagentRunId, equals('s1'));
      }

      final accepted = await _drive(stream(parentEnd: true));
      expect(accepted.error, isNull);
      expectChildEndBeforeSubagentFinished(accepted.delivered);
      expect(accepted.delivered.last.type, equals('RUN_FINISHED'));

      final rejected = await _drive(stream(parentEnd: false));
      expectChildEndBeforeSubagentFinished(rejected.delivered);
      expect(rejected.error, isNotNull);
      expect(
        rejected.error.toString(),
        contains("Cannot send 'RUN_FINISHED' while text messages are "
            'still active: parent-m'),
      );
      expect(
        rejected.delivered.map((event) => event.type),
        isNot(contains('RUN_FINISHED')),
      );
    });
  });
}
