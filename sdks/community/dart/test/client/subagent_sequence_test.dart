import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:ag_ui/ag_ui.dart';
import 'package:http/http.dart' as http;
import 'package:test/test.dart';

class _StreamingClient extends http.BaseClient {
  _StreamingClient(this.frames, {this.batch = false});

  final List<Map<String, dynamic>> frames;
  final bool batch;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async =>
      http.StreamedResponse(
        Stream.fromIterable(
          (batch ? <Object>[frames] : frames)
              .map((frame) => utf8.encode('data: ${jsonEncode(frame)}\n\n')),
        ),
        200,
        headers: {'content-type': 'text/event-stream'},
      );
}

Future<({List<BaseEvent> events, List<Object> errors})> _consume(
  List<Map<String, dynamic>> frames, {
  bool batch = false,
}) async {
  final client = AgUiClient(
    config: AgUiClientConfig(baseUrl: 'http://localhost', maxRetries: 0),
    httpClient: _StreamingClient(frames, batch: batch),
  );
  try {
    return await _consumeClient(client);
  } finally {
    await client.close();
  }
}

Future<({List<BaseEvent> events, List<Object> errors})> _consumeClient(
  AgUiClient client, {
  String runId = 'r',
}) async {
  final events = <BaseEvent>[];
  final errors = <Object>[];
  final done = Completer<void>();
  client
      .runAgent(
        'subagents',
        SimpleRunAgentInput(threadId: 't', runId: runId, messages: const []),
      )
      .listen(events.add, onError: errors.add, onDone: done.complete);
  await done.future.timeout(const Duration(seconds: 5));
  return (events: events, errors: errors);
}

Map<String, dynamic> _start(String id, {String? parent}) => {
      'type': 'SUBAGENT_STARTED',
      'subagentRunId': id,
      'name': 'worker',
      if (parent != null) 'parentSubagentRunId': parent,
    };

Map<String, dynamic> _finish(String id) => {
      'type': 'SUBAGENT_FINISHED',
      'subagentRunId': id,
    };

const _runFinished = {'type': 'RUN_FINISHED', 'threadId': 't', 'runId': 'r'};

void main() {
  group('HTTP subagent sequence validation', () {
    for (final fixture in [
      'subagent-finished-unstarted-fatal',
      'subagent-started-missing-name-fatal',
      'run-finished-with-active-subagent-fatal',
      'subagent-attribution-mismatch-fatal',
      'subagent-unannounced-attribution-accepted',
    ]) {
      test('canonical fixture $fixture', () async {
        final document = jsonDecode(
          File('../../../spec/1.0/conformance/streams/$fixture.json')
              .readAsStringSync(),
        ) as Map<String, dynamic>;
        final frames =
            (document['stream'] as List<dynamic>).cast<Map<String, dynamic>>();
        final expected = document['expect'] as Map<String, dynamic>;
        final result = await _consume(frames);
        if (expected['outcome'] == 'failed') {
          expect(result.errors, isNotEmpty);
          expect(result.errors.join(), contains(expected['errorContains']));
          expect(result.events.whereType<RunFinishedEvent>(), isEmpty);
        } else {
          expect(result.errors, isEmpty);
          expect(result.events, hasLength(frames.length));
        }
      });
    }

    test(
        'unannounced error, duplicate starts, ID reuse and unknown parent fail',
        () async {
      for (final frames in <List<Map<String, dynamic>>>[
        [
          {
            'type': 'SUBAGENT_ERROR',
            'subagentRunId': 'child',
            'message': 'bad',
          },
        ],
        [_start('child'), _start('child')],
        [_start('child'), _finish('child'), _start('child')],
        [_start('child'), _finish('child'), _finish('child')],
        [_start('child', parent: 'unknown')],
        [
          {
            'type': 'CUSTOM',
            'name': 'work',
            'value': 1,
            'subagentRunId': 'child',
          },
          _start('child'),
        ],
      ]) {
        final result = await _consume([...frames, _runFinished]);
        expect(result.errors, hasLength(1), reason: frames.toString());
        expect(result.events.whereType<RunFinishedEvent>(), isEmpty);
      }
    });

    test('a fatal batched lifecycle error prevents later delivery', () async {
      final result =
          await _consume([_finish('unknown'), _runFinished], batch: true);
      expect(result.errors, hasLength(1));
      expect(result.errors.single, isA<ValidationError>());
      expect(result.events, isEmpty);
    });

    test(
        'parallel children close independently and root errors abandon active children',
        () async {
      final closed = await _consume([
        _start('parent'),
        _start('first', parent: 'parent'),
        _start('second', parent: 'parent'),
        _finish('parent'),
        _finish('first'),
        {'type': 'SUBAGENT_ERROR', 'subagentRunId': 'second', 'message': 'bad'},
        _runFinished,
      ]);
      expect(closed.errors, isEmpty);
      expect(closed.events.last, isA<RunFinishedEvent>());
      expect(
        closed.events.whereType<SubagentFinishedEvent>().last.outcome,
        isNull,
      );
      final abandoned = await _consume([
        _start('child'),
        {'type': 'RUN_ERROR', 'message': 'run failed'},
      ]);
      expect(abandoned.errors, isEmpty);
      expect(abandoned.events.last, isA<RunErrorEvent>());
    });

    test('entity continuations accept omitted tags and reject conflicting tags',
        () async {
      final families = <(Map<String, dynamic>, Map<String, dynamic>)>[
        (
          {'type': 'TEXT_MESSAGE_START', 'messageId': 'm', 'role': 'assistant'},
          {'type': 'TEXT_MESSAGE_CONTENT', 'messageId': 'm', 'delta': 'text'}
        ),
        (
          {
            'type': 'REASONING_MESSAGE_START',
            'messageId': 'm',
            'role': 'reasoning',
          },
          {
            'type': 'REASONING_MESSAGE_CONTENT',
            'messageId': 'm',
            'delta': 'reason',
          }
        ),
        (
          {
            'type': 'TOOL_CALL_START',
            'toolCallId': 'tc',
            'toolCallName': 'lookup',
          },
          {'type': 'TOOL_CALL_ARGS', 'toolCallId': 'tc', 'delta': '{}'}
        ),
        (
          {
            'type': 'ACTIVITY_SNAPSHOT',
            'messageId': 'm',
            'activityType': 'card',
            'content': <String, dynamic>{},
          },
          {
            'type': 'ACTIVITY_DELTA',
            'messageId': 'm',
            'activityType': 'card',
            'patch': <Map<String, dynamic>>[],
          }
        ),
      ];
      for (final (opener, continuation) in families) {
        final accepted = await _consume([
          {...opener, 'subagentRunId': 'unannounced'},
          continuation,
          _runFinished,
        ]);
        expect(accepted.errors, isEmpty, reason: opener['type'] as String);
        final rejected = await _consume([
          {...opener, 'subagentRunId': 'one'},
          {...continuation, 'subagentRunId': 'two'},
          _runFinished,
        ]);
        expect(rejected.errors, hasLength(1), reason: opener['type'] as String);
        expect(rejected.errors.single.toString(), contains('does not match'));
      }
    });

    test('step names are per owner and snapshots seed message ownership',
        () async {
      final steps = await _consume([
        {'type': 'STEP_STARTED', 'stepName': 'plan'},
        {'type': 'STEP_STARTED', 'stepName': 'plan', 'subagentRunId': 'child'},
        {'type': 'STEP_FINISHED', 'stepName': 'plan'},
        {'type': 'STEP_FINISHED', 'stepName': 'plan', 'subagentRunId': 'child'},
        _runFinished,
      ]);
      expect(steps.errors, isEmpty);
      final snapshot = await _consume([
        {
          'type': 'MESSAGES_SNAPSHOT',
          'messages': [
            {
              'id': 'm',
              'role': 'assistant',
              'content': 'history',
              'subagentRunId': 'one',
            },
          ],
        },
        {
          'type': 'TEXT_MESSAGE_START',
          'messageId': 'm',
          'role': 'assistant',
          'subagentRunId': 'two',
        },
        _runFinished,
      ]);
      expect(snapshot.errors, hasLength(1));
      expect(snapshot.errors.single.toString(), contains('does not match'));
    });

    test('tool calls inherit their parent message owner', () async {
      final result = await _consume([
        {
          'type': 'TEXT_MESSAGE_START',
          'messageId': 'child-message',
          'role': 'assistant',
          'subagentRunId': 'child',
        },
        {
          'type': 'TEXT_MESSAGE_START',
          'messageId': 'root-message',
          'role': 'assistant',
        },
        {
          'type': 'TOOL_CALL_START',
          'toolCallId': 'tc',
          'toolCallName': 'lookup',
          'parentMessageId': 'child-message',
        },
        {
          'type': 'TOOL_CALL_START',
          'toolCallId': 'tc',
          'toolCallName': 'lookup',
          'parentMessageId': 'root-message',
        },
        _runFinished,
      ]);
      expect(result.errors, hasLength(1));
      expect(result.errors.single.toString(), contains('does not match'));
    });

    test('later runs and concurrent requests may reuse invocation IDs',
        () async {
      final frames = [_start('child'), _finish('child'), _runFinished];
      final client = AgUiClient(
        config: AgUiClientConfig(baseUrl: 'http://localhost', maxRetries: 0),
        httpClient: _StreamingClient(frames),
      );
      try {
        final first = await _consumeClient(client, runId: 'first');
        final later = await _consumeClient(client, runId: 'later');
        final parallel = await Future.wait([
          _consumeClient(client, runId: 'parallel-one'),
          _consumeClient(client, runId: 'parallel-two'),
        ]);
        for (final result in [first, later, ...parallel]) {
          expect(result.errors, isEmpty);
          expect(result.events, hasLength(frames.length));
        }
      } finally {
        await client.close();
      }
    });
  });
}
