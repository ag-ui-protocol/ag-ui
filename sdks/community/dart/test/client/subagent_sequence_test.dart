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
      final families = <(
        Map<String, dynamic>,
        Map<String, dynamic>,
        Map<String, dynamic>?,
      )>[
        (
          {'type': 'TEXT_MESSAGE_START', 'messageId': 'm', 'role': 'assistant'},
          {'type': 'TEXT_MESSAGE_CONTENT', 'messageId': 'm', 'delta': 'text'},
          {'type': 'TEXT_MESSAGE_END', 'messageId': 'm'},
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
          },
          {'type': 'REASONING_MESSAGE_END', 'messageId': 'm'},
        ),
        (
          {
            'type': 'TOOL_CALL_START',
            'toolCallId': 'tc',
            'toolCallName': 'lookup',
          },
          {'type': 'TOOL_CALL_ARGS', 'toolCallId': 'tc', 'delta': '{}'},
          {'type': 'TOOL_CALL_END', 'toolCallId': 'tc'},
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
          },
          // Activities have no close event; the delta is the last frame.
          null,
        ),
      ];
      for (final (opener, continuation, closer) in families) {
        final accepted = await _consume([
          {...opener, 'subagentRunId': 'unannounced'},
          continuation,
          if (closer != null) closer,
          _runFinished,
        ]);
        expect(accepted.errors, isEmpty, reason: opener['type'] as String);
        final rejected = await _consume([
          {...opener, 'subagentRunId': 'one'},
          {...continuation, 'subagentRunId': 'two'},
          if (closer != null) closer,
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

    test('snapshot tool aliases respect a present null canonical key',
        () async {
      final result = await _consume([
        {
          'type': 'MESSAGES_SNAPSHOT',
          'messages': [
            {
              'id': 'm',
              'role': 'assistant',
              'content': 'history',
              'subagentRunId': 'one',
              'toolCalls': null,
              'tool_calls': [
                {
                  'id': 'ghost',
                  'type': 'function',
                  'function': {'name': 'lookup', 'arguments': '{}'},
                },
              ],
            },
          ],
        },
        // Probe that 'ghost' was NOT seeded with owner 'one': a
        // differently-tagged TOOL_CALL_START for it must open cleanly.
        // (A bare TOOL_CALL_ARGS here would violate sequence rules, so the
        // opener carries the probe instead.)
        {
          'type': 'TOOL_CALL_START',
          'toolCallId': 'ghost',
          'toolCallName': 'lookup',
          'subagentRunId': 'two',
        },
        {'type': 'TOOL_CALL_END', 'toolCallId': 'ghost'},
        _runFinished,
      ]);
      expect(result.errors, isEmpty);
      final snapshot = result.events.first as MessagesSnapshotEvent;
      expect((snapshot.messages.single as AssistantMessage).toolCalls, isNull);
    });

    test('batched decoding preserves suppressed payloads and the failing index',
        () async {
      const secret = 'batch-redaction-round-two';
      final result = await _consume(
        [
          {'type': 'CUSTOM', 'name': 'ok', 'value': 0},
          {
            'type': 'SUBAGENT_STARTED',
            'subagentRunId': 1,
            'name': 'worker',
            'metadata': {'encryptedValue': secret},
            'rawEvent': {'secret': secret},
          },
        ],
        batch: true,
      );
      expect(result.errors, hasLength(1));
      final error = result.errors.single as DecodingError;
      expect(error.field, 'events[1].subagentRunId');
      expect(error.actualValue, isNull);
      final decoded = error.cause! as DecodingError;
      expect(decoded.actualValue, isNull);
      final validation = decoded.cause! as AGUIValidationError;
      expect(validation.json, isNull);
      expect(validation.value?.toString(), isNot(contains(secret)));
      expect(error.toString(), isNot(contains(secret)));
    });

    test(
        'encrypted reasoning values check known targets without rejecting unknown ones',
        () async {
      final openers = <(
        Map<String, dynamic>,
        String,
        Map<String, dynamic>,
      )>[
        (
          {
            'type': 'TEXT_MESSAGE_START',
            'messageId': 'target',
            'role': 'assistant',
          },
          'message',
          {'type': 'TEXT_MESSAGE_END', 'messageId': 'target'},
        ),
        (
          {
            'type': 'REASONING_MESSAGE_START',
            'messageId': 'target',
            'role': 'reasoning',
          },
          'message',
          {'type': 'REASONING_MESSAGE_END', 'messageId': 'target'},
        ),
        (
          {
            'type': 'TOOL_CALL_START',
            'toolCallId': 'target',
            'toolCallName': 'lookup',
          },
          'tool-call',
          {'type': 'TOOL_CALL_END', 'toolCallId': 'target'},
        ),
      ];
      for (final (opener, subtype, closer) in openers) {
        for (final tag in <String?>['other', null, 'one']) {
          final result = await _consume([
            {...opener, 'subagentRunId': 'one'},
            {
              'type': 'REASONING_ENCRYPTED_VALUE',
              'subtype': subtype,
              'entityId': 'target',
              'encryptedValue': 'cipher',
              if (tag != null) 'subagentRunId': tag,
            },
            closer,
            _runFinished,
          ]);
          if (tag == 'other') {
            expect(result.errors, hasLength(1));
            expect(
              result.events.whereType<ReasoningEncryptedValueEvent>(),
              isEmpty,
            );
          } else {
            expect(result.errors, isEmpty);
            expect(
              result.events.whereType<ReasoningEncryptedValueEvent>(),
              hasLength(1),
            );
          }
        }
        final unknown = await _consume([
          {...opener, 'subagentRunId': 'one'},
          {
            'type': 'REASONING_ENCRYPTED_VALUE',
            'subtype': subtype,
            'entityId': 'unknown',
            'encryptedValue': 'cipher',
            'subagentRunId': 'other',
          },
          closer,
          _runFinished,
        ]);
        expect(unknown.errors, isEmpty);
      }
    });

    test('a second run start cannot erase an active root or its children',
        () async {
      for (final children in <List<Map<String, dynamic>>>[
        [],
        [_start('child')],
      ]) {
        final result = await _consume([
          {'type': 'RUN_STARTED', 'threadId': 't', 'runId': 'r'},
          ...children,
          {'type': 'RUN_STARTED', 'threadId': 't', 'runId': 'other'},
          {'type': 'RUN_FINISHED', 'threadId': 't', 'runId': 'other'},
        ]);
        expect(result.errors, hasLength(1));
        expect(result.events.whereType<RunStartedEvent>(), hasLength(1));
        expect(result.events.whereType<RunFinishedEvent>(), isEmpty);
      }
    });

    test(
        'completed replay followed by the requested run keeps both child segments',
        () async {
      final frames = <Map<String, dynamic>>[
        {'type': 'RUN_STARTED', 'threadId': 't', 'runId': 'history'},
        _start('child'),
        _finish('child'),
        {'type': 'RUN_FINISHED', 'threadId': 't', 'runId': 'history'},
        {'type': 'RUN_STARTED', 'threadId': 't', 'runId': 'r'},
        _start('child'),
        _finish('child'),
        _runFinished,
      ];
      final result = await _consume(frames);
      expect(result.errors, isEmpty);
      expect(
        result.events.map((event) => event.toJson()),
        frames.map((frame) => BaseEvent.fromJson(frame).toJson()),
      );
    });

    test(
        'multi-event batches expand chunks with each originating ownership tag',
        () async {
      final frames = <Map<String, dynamic>>[
        _start('one'),
        _start('two'),
        {
          'type': 'TEXT_MESSAGE_CHUNK',
          'messageId': 'm1',
          'delta': 'one',
          'subagentRunId': 'one',
        },
        {
          'type': 'TEXT_MESSAGE_CHUNK',
          'messageId': 'm2',
          'delta': 'two',
          'subagentRunId': 'two',
        },
        _finish('one'),
        _finish('two'),
        _runFinished,
      ];
      final result = await _consume(frames, batch: true);
      expect(result.errors, isEmpty);
      expect(result.events.map((event) => event.type), [
        'SUBAGENT_STARTED',
        'SUBAGENT_STARTED',
        'TEXT_MESSAGE_START',
        'TEXT_MESSAGE_CONTENT',
        'TEXT_MESSAGE_START',
        'TEXT_MESSAGE_CONTENT',
        'TEXT_MESSAGE_END',
        'SUBAGENT_FINISHED',
        'TEXT_MESSAGE_END',
        'SUBAGENT_FINISHED',
        'RUN_FINISHED',
      ]);
      expect(
          result.events
              .whereType<TextMessageStartEvent>()
              .map((event) => (event.messageId, event.subagentRunId)),
          [('m1', 'one'), ('m2', 'two')]);
      expect(
          result.events
              .whereType<TextMessageEndEvent>()
              .map((event) => (event.messageId, event.subagentRunId)),
          [('m1', 'one'), ('m2', 'two')]);
      expect(result.events.whereType<TextMessageChunkEvent>(), isEmpty);
    });

    test('canonical null alias fields do not invent owners or entity IDs',
        () async {
      final aliases = <(Map<String, dynamic>, Map<String, dynamic>, String)>[
        (
          {
            'type': 'TEXT_MESSAGE_CHUNK',
            'messageId': null,
            'message_id': 'ghost',
            'delta': 'text',
            'subagentRunId': 'one',
          },
          {
            'type': 'TEXT_MESSAGE_CONTENT',
            'messageId': 'ghost',
            'delta': 'text',
            'subagentRunId': 'two',
          },
          'messageId'
        ),
        (
          {
            'type': 'TOOL_CALL_CHUNK',
            'toolCallId': null,
            'tool_call_id': 'ghost',
            'toolCallName': 'lookup',
            'subagentRunId': 'one',
          },
          {
            'type': 'TOOL_CALL_ARGS',
            'toolCallId': 'ghost',
            'delta': '{}',
            'subagentRunId': 'two',
          },
          'toolCallId'
        ),
      ];
      for (final (opener, continuation, key) in aliases) {
        final missing = await _consume([opener, continuation, _runFinished]);
        expect(missing.errors.single, isA<ValidationError>());
        expect(missing.events, isEmpty);
        // Sequence verification rejects a bare 'ghost' continuation with
        // no START, so probe ownership with an explicit opener instead:
        // it opens cleanly under 'two' only if the null-alias chunk
        // recorded no owner for 'ghost'.
        final isText = key == 'messageId';
        final endType = isText ? 'TEXT_MESSAGE_END' : 'TOOL_CALL_END';
        final result = await _consume([
          {...opener, key: 'existing'},
          opener,
          {
            'type': isText ? 'TEXT_MESSAGE_START' : 'TOOL_CALL_START',
            key: 'ghost',
            if (isText) 'role': 'assistant',
            if (!isText) 'toolCallName': 'lookup',
            'subagentRunId': 'two',
          },
          {'type': endType, key: 'ghost'},
          _runFinished,
        ]);
        expect(result.errors, isEmpty);
        expect(result.events.first.toJson()[key], 'existing');
        expect(
            result.events
                .where((event) => event.type.endsWith('_START'))
                .map((event) => event.toJson()[key]),
            ['existing', 'ghost']);
      }
      final attribution = await _consume([
        {
          'type': 'TEXT_MESSAGE_START',
          'messageId': 'm',
          'role': 'assistant',
          'subagentRunId': null,
          'subagent_run_id': 'phantom',
        },
        {
          'type': 'TEXT_MESSAGE_CONTENT',
          'messageId': 'm',
          'delta': 'text',
          'subagentRunId': 'phantom',
        },
        _runFinished,
      ]);
      expect(attribution.errors, hasLength(1));
      expect(
        attribution.events.first.toJson().containsKey('subagentRunId'),
        isFalse,
      );
    });

    for (final withChild in [false, true]) {
      test(
          'mismatched finish cannot release the guard or requested cleanup, child=$withChild',
          () async {
        final result = await _consume([
          {'type': 'RUN_STARTED', 'threadId': 't', 'runId': 'history'},
          if (withChild) _start('child'),
          {'type': 'RUN_FINISHED', 'threadId': 't', 'runId': 'r'},
          {'type': 'RUN_STARTED', 'threadId': 't', 'runId': 'history'},
          {'type': 'RUN_FINISHED', 'threadId': 't', 'runId': 'history'},
        ]);
        expect(result.errors, hasLength(1));
        expect((result.errors.single as ValidationError).field, 'runId');
        expect(result.events.whereType<RunStartedEvent>(), hasLength(1));
        expect(result.events.whereType<RunFinishedEvent>(), isEmpty);
      });
    }

    for (final withChild in [false, true]) {
      test(
          'real HTTP mismatched finish is fatal before draining, child=$withChild',
          () async {
        final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
        final requests = server.listen((request) async {
          await request.drain<void>();
          request.response.bufferOutput = false;
          request.response.headers.contentType =
              ContentType('text', 'event-stream');
          for (final frame in [
            {'type': 'RUN_STARTED', 'threadId': 't', 'runId': 'history'},
            if (withChild) _start('child'),
            _runFinished,
          ]) {
            request.response.write('data: ${jsonEncode(frame)}\n\n');
          }
          await request.response.flush();
          // Keep the HTTP response open. A mismatched requested terminal must
          // fail immediately, before arming the 30-second terminal drain.
        });
        final client = AgUiClient(
          config: AgUiClientConfig(
            baseUrl: 'http://127.0.0.1:${server.port}',
            maxRetries: 0,
            connectionTimeout: const Duration(seconds: 30),
          ),
        );
        try {
          final events = <BaseEvent>[];
          final errors = <Object>[];
          final done = Completer<void>();
          client
              .runAgent(
                'run',
                const SimpleRunAgentInput(
                  threadId: 't',
                  runId: 'r',
                  messages: [],
                ),
              )
              .listen(events.add, onError: errors.add, onDone: done.complete);
          await done.future.timeout(const Duration(seconds: 2));
          expect(errors, hasLength(1));
          expect((errors.single as ValidationError).field, 'runId');
          expect(events.whereType<RunFinishedEvent>(), isEmpty);
          expect(events.whereType<RunStartedEvent>().single.runId, 'history');
        } finally {
          await client.close();
          await server.close(force: true);
          await requests.cancel();
        }
      });
    }

    test('an omitted step owner means the parent and cannot infer a child',
        () async {
      final result = await _consume([
        {'type': 'STEP_STARTED', 'stepName': 'plan', 'subagentRunId': 'child'},
        {'type': 'STEP_FINISHED', 'stepName': 'plan'},
        _runFinished,
      ]);
      expect(result.errors, hasLength(1));
      expect((result.errors.single as ValidationError).field, 'subagentRunId');
      expect(result.events.whereType<StepFinishedEvent>(), isEmpty);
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
