import 'dart:convert';

import 'package:ag_ui/ag_ui.dart';
import 'package:test/test.dart';

void _expectCipherSafe(AGUIValidationError error, String secret) {
  expect(error.message, isNot(contains(secret)));
  expect(error.value?.toString(), isNot(contains(secret)));
  expect(error.json?.toString(), isNot(contains(secret)));
  expect(error.cause?.toString(), isNot(contains(secret)));
}

void main() {
  group('subagent lifecycle events', () {
    test('started round-trips every optional link through public API', () {
      const event = SubagentStartedEvent(
        subagentRunId: 'child-1',
        name: 'researcher',
        description: 'Find evidence',
        parentSubagentRunId: 'parent-1',
        parentToolCallId: 'call-1',
        parentMessageId: 'message-1',
        timestamp: 1700000001,
        metadata: {'source': 'test'},
        rawEvent: {'source': 'wire'},
      );

      final decoded = BaseEvent.fromJson(
        event.toJson(),
      );
      expect(decoded, isA<SubagentStartedEvent>());
      expect(
        decoded.toJson(),
        event.toJson(),
      );
    });

    test('arbitrary carried JSON keeps large integers and encryptedValue keys',
        () {
      const payload = {
        'encryptedValue': 'ordinary application data',
        'wide': 9007199254740992,
        'nested': [
          null,
          false,
          {'encrypted_value': 'also ordinary'},
        ],
      };
      const events = <BaseEvent>[
        SubagentStartedEvent(
          subagentRunId: '',
          name: '',
          metadata: payload,
          rawEvent: payload,
        ),
        SubagentFinishedEvent(
          subagentRunId: '',
          result: payload,
          metadata: payload,
          rawEvent: payload,
        ),
        SubagentErrorEvent(
          subagentRunId: '',
          message: '',
          metadata: payload,
          rawEvent: payload,
        ),
      ];
      for (final event in events) {
        expect(
          const EventDecoder().decode(jsonEncode(event.toJson())).toJson(),
          event.toJson(),
        );
      }
    });

    test(
      'VM preserves exact carried integers beyond JavaScript precision',
      () {
        final wide = int.parse('9007199254740993');
        final event = SubagentFinishedEvent(
          subagentRunId: 'child',
          metadata: {'wide': wide},
          rawEvent: {'wide': wide},
          result: {'wide': wide},
        );
        final decoded = const EventDecoder().decode(event.toJsonString())
            as SubagentFinishedEvent;
        expect(decoded.toJson(), event.toJson());
        expect(decoded.toJsonString(), contains('9007199254740993'));
      },
      testOn: 'vm',
    );

    test('public decoder suppresses carried JSON on malformed nested outcomes',
        () {
      const secret = 'sensitive-subagent-input';
      for (final payload in <Map<String, dynamic>>[
        {'type': 'SUBAGENT_STARTED', 'subagentRunId': 1, 'name': 'worker'},
        {'type': 'SUBAGENT_ERROR', 'subagentRunId': 'child', 'message': 1},
        {
          'type': 'SUBAGENT_FINISHED',
          'subagentRunId': 'child',
          'outcome': {
            'type': 'suspended',
            'interruptIds': [secret, 1],
          },
        },
      ]) {
        payload['rawEvent'] = {'encryptedValue': secret};
        try {
          const EventDecoder().decode(jsonEncode(payload));
          fail('Expected DecodingError');
        } on DecodingError catch (error) {
          expect(error.actualValue, isNull);
          expect(error.toString(), isNot(contains(secret)));
          final cause = error.cause! as AGUIValidationError;
          _expectCipherSafe(cause, secret);
        }
      }
    });

    test('public event codecs tolerate extra event and outcome fields', () {
      const carried = {
        'future': {'encryptedValue': 'application data'},
        'wide': 9007199254740992,
      };
      for (final event in <Map<String, dynamic>>[
        {'type': 'SUBAGENT_STARTED', 'subagentRunId': 's', 'name': 'worker'},
        {
          'type': 'SUBAGENT_FINISHED',
          'subagentRunId': 's',
          'outcome': {
            'type': 'suspended',
            'interruptIds': <String>[],
            'futureOutcome': carried,
          },
        },
        {'type': 'SUBAGENT_ERROR', 'subagentRunId': 's', 'message': 'failed'},
      ]) {
        final decoded = const EventDecoder().decode(
          jsonEncode({
            ...event,
            'futureEvent': carried,
            'metadata': carried,
            'rawEvent': carried,
          }),
        );
        final encoded = decoded.toJson();
        expect(encoded.containsKey('futureEvent'), isFalse);
        expect(encoded['metadata'], carried);
        expect(encoded['rawEvent'], carried);
        if (decoded is SubagentFinishedEvent) {
          expect(
            encoded['outcome'],
            {'type': 'suspended', 'interruptIds': <String>[]},
          );
        }
      }
    });

    test('optional unknown outcomes are stripped while malformed outcomes fail',
        () {
      final event = const EventDecoder().decode(
        jsonEncode({
          'type': 'SUBAGENT_FINISHED',
          'subagentRunId': 'child',
          'outcome': {
            'type': 'future',
            'futureData': {'encryptedValue': 'data'},
          },
        }),
      ) as SubagentFinishedEvent;
      expect(event.outcome, isNull);
      expect(
        event.toJson(),
        {'type': 'SUBAGENT_FINISHED', 'subagentRunId': 'child'},
      );
      for (final outcome in <Object?>[
        null,
        1,
        <Object>[],
        <String, dynamic>{},
        {'type': 1},
        {'type': 'suspended', 'interruptIds': null},
        {
          'type': 'suspended',
          'interruptIds': [1],
        },
      ]) {
        expect(
          () => SubagentFinishedEvent.fromJson({
            'type': 'SUBAGENT_FINISHED',
            'subagentRunId': 'child',
            'outcome': outcome,
          }),
          throwsA(isA<AGUIValidationError>()),
        );
      }
    });

    test('started reads aliases with camelCase presence precedence', () {
      final snake = SubagentStartedEvent.fromJson({
        'type': 'SUBAGENT_STARTED',
        'subagent_run_id': 'snake-child',
        'name': 'worker',
        'parent_subagent_run_id': 'snake-parent',
        'parent_tool_call_id': 'snake-tool',
        'parent_message_id': 'snake-message',
        'raw_event': {'source': 'snake'},
      });
      expect(snake.subagentRunId, 'snake-child');
      expect(snake.parentSubagentRunId, 'snake-parent');
      expect(snake.parentToolCallId, 'snake-tool');
      expect(snake.parentMessageId, 'snake-message');

      final camel = SubagentStartedEvent.fromJson({
        'type': 'SUBAGENT_STARTED',
        'subagentRunId': 'camel-child',
        'subagent_run_id': 'snake-child',
        'name': 'worker',
        'parentSubagentRunId': null,
        'parent_subagent_run_id': 'snake-parent',
      });
      expect(camel.subagentRunId, 'camel-child');
      expect(camel.parentSubagentRunId, isNull);
    });

    test(
      'started copy preserves omissions and clears every optional field',
      () {
        const original = SubagentStartedEvent(
          subagentRunId: 'child',
          name: 'worker',
          description: 'description',
          parentSubagentRunId: 'parent',
          parentToolCallId: 'tool',
          parentMessageId: 'message',
          metadata: {'key': 'value'},
        );

        expect(original.copyWith().toJson(), original.toJson());
        expect(
          original
              .copyWith(
                description: null,
                parentSubagentRunId: null,
                parentToolCallId: null,
                parentMessageId: null,
                metadata: null,
              )
              .toJson(),
          {
            'type': 'SUBAGENT_STARTED',
            'subagentRunId': 'child',
            'name': 'worker',
          },
        );
      },
    );

    test('finished preserves result shapes beside typed outcome', () {
      final values = <Object>[
        false,
        0,
        'done',
        <Object?>[1, null, false],
        <String, Object?>{
          'nested': [null, 1],
        },
      ];
      for (final value in values) {
        final event = SubagentFinishedEvent(
          subagentRunId: 'child',
          result: value,
          outcome: const SubagentFinishedSuspendedOutcome(
            interruptIds: ['interrupt-1'],
          ),
        );
        expect(
          SubagentFinishedEvent.fromJson(event.toJson()).toJson(),
          event.toJson(),
          reason: value.toString(),
        );
      }
    });

    test(
        'finished normalizes absent/null results and absent outcomes to omission',
        () {
      for (final json in <Map<String, dynamic>>[
        {'type': 'SUBAGENT_FINISHED', 'subagentRunId': 'child'},
        {
          'type': 'SUBAGENT_FINISHED',
          'subagentRunId': 'child',
          'result': null,
        },
      ]) {
        final event = SubagentFinishedEvent.fromJson(json);
        expect(event.result, isNull);
        expect(event.outcome, isNull);
        expect(event.toJson().containsKey('result'), isFalse);
        expect(event.toJson().containsKey('outcome'), isFalse);
      }
    });

    test('finished copy can clear result, outcome, and metadata', () {
      const event = SubagentFinishedEvent(
        subagentRunId: 'child',
        result: {'ok': true},
        outcome: SubagentFinishedSuccessOutcome(),
        metadata: {'source': 'test'},
      );

      expect(
        event.copyWith().toJson(),
        event.toJson(),
      );
      expect(
        event.copyWith(result: null, outcome: null, metadata: null).toJson(),
        {'type': 'SUBAGENT_FINISHED', 'subagentRunId': 'child'},
      );
    });

    test('error round-trips optional code and copy can clear it', () {
      const event = SubagentErrorEvent(
        subagentRunId: 'child',
        message: 'failed',
        code: 'E_TOOL',
        metadata: {'source': 'test'},
      );
      expect(
        BaseEvent.fromJson(event.toJson()).toJson(),
        event.toJson(),
      );
      expect(event.copyWith(code: null, metadata: null).toJson(), {
        'type': 'SUBAGENT_ERROR',
        'subagentRunId': 'child',
        'message': 'failed',
      });
    });

    test('direct JSON and SSE codecs preserve all three event classes', () {
      const events = <BaseEvent>[
        SubagentStartedEvent(subagentRunId: 'child', name: 'worker'),
        SubagentFinishedEvent(
          subagentRunId: 'child',
          outcome: SubagentFinishedSuccessOutcome(),
        ),
        SubagentErrorEvent(subagentRunId: 'other', message: 'failed'),
      ];
      final encoder = EventEncoder();
      const decoder = EventDecoder();

      for (final event in events) {
        expect(
          decoder.decode(jsonEncode(event.toJson())).runtimeType,
          event.runtimeType,
        );
        expect(
          decoder.decodeSSE(encoder.encodeSSE(event)).toJson(),
          event.toJson(),
        );
      }
    });

    test('malformed IDs, outcome, and cipher-bearing errors are safe', () {
      for (final json in <Map<String, dynamic>>[
        {'type': 'SUBAGENT_STARTED', 'name': 'worker'},
        {'type': 'SUBAGENT_FINISHED', 'subagentRunId': 1},
        {
          'type': 'SUBAGENT_FINISHED',
          'subagentRunId': 'child',
          'outcome': {'type': 1},
        },
        {'type': 'SUBAGENT_ERROR', 'subagentRunId': 'child'},
      ]) {
        expect(
          () => BaseEvent.fromJson(json),
          throwsA(isA<AGUIValidationError>()),
          reason: json.toString(),
        );
      }

      const secret = 'cipher-secret-subagent-event';
      for (final json in <Map<String, dynamic>>[
        {
          'type': 'SUBAGENT_STARTED',
          'subagentRunId': 1,
          'name': 'worker',
          'metadata': {'encryptedValue': secret},
        },
        {
          'type': 'SUBAGENT_FINISHED',
          'subagentRunId': 'child',
          'result': {'encryptedValue': secret},
          'outcome': {
            'type': 'suspended',
            'interruptIds': [secret, 1],
          },
        },
        {
          'type': 'SUBAGENT_ERROR',
          'subagentRunId': 'child',
          'message': 1,
          'rawEvent': {'encryptedValue': secret},
        },
      ]) {
        try {
          BaseEvent.fromJson(json);
          fail('Expected validation error');
        } on AGUIValidationError catch (error) {
          _expectCipherSafe(error, secret);
        }
      }
    });

    test(
      'raw SSE codec delivers child terminal outcomes and results across run IDs',
      () async {
        final frames = <Map<String, dynamic>>[
          {'type': 'RUN_STARTED', 'threadId': 't', 'runId': 'r1'},
          {
            'type': 'SUBAGENT_STARTED',
            'subagentRunId': 'parent',
            'name': 'parent',
          },
          {
            'type': 'SUBAGENT_STARTED',
            'subagentRunId': 'child',
            'name': 'child',
            'parentSubagentRunId': 'parent',
          },
          {
            'type': 'TEXT_MESSAGE_CHUNK',
            'messageId': 'message',
            'delta': 'working',
          },
          {
            'type': 'SUBAGENT_FINISHED',
            'subagentRunId': 'child',
            'result': {'partial': true},
            'outcome': {
              'type': 'suspended',
              'interruptIds': ['interrupt-1'],
            },
          },
          {
            'type': 'SUBAGENT_FINISHED',
            'subagentRunId': 'parent',
            'outcome': {'type': 'suspended'},
          },
          {'type': 'RUN_FINISHED', 'threadId': 't', 'runId': 'r1'},
          {'type': 'RUN_STARTED', 'threadId': 't', 'runId': 'r2'},
          {
            'type': 'SUBAGENT_STARTED',
            'subagentRunId': 'child',
            'name': 'child',
          },
          {
            'type': 'SUBAGENT_ERROR',
            'subagentRunId': 'sibling',
            'message': 'failed independently',
          },
          {
            'type': 'SUBAGENT_FINISHED',
            'subagentRunId': 'child',
            'result': false,
            'outcome': {'type': 'success'},
          },
          {'type': 'RUN_FINISHED', 'threadId': 't', 'runId': 'r2'},
        ];
        final stream = Stream<String>.fromIterable(
          frames.map((json) => 'data: ${jsonEncode(json)}\n\n'),
        );

        final events =
            await EventStreamAdapter().fromRawSseStream(stream).toList();
        expect(events, hasLength(frames.length));
        expect(events.whereType<SubagentStartedEvent>(), hasLength(3));
        expect(
          events.whereType<SubagentStartedEvent>().last.subagentRunId,
          'child',
        );
        expect(events.whereType<SubagentErrorEvent>(), hasLength(1));
        final suspendedChild = events[4] as SubagentFinishedEvent;
        expect(suspendedChild.subagentRunId, 'child');
        expect(
          (suspendedChild.outcome! as SubagentFinishedSuspendedOutcome)
              .interruptIds,
          ['interrupt-1'],
        );
        expect(suspendedChild.result, {'partial': true});
        final suspendedParent = events[5] as SubagentFinishedEvent;
        expect(suspendedParent.subagentRunId, 'parent');
        expect(
          suspendedParent.outcome,
          isA<SubagentFinishedSuspendedOutcome>(),
        );
        expect(
          (suspendedParent.outcome! as SubagentFinishedSuspendedOutcome)
              .interruptIds,
          isNull,
        );
        final successfulChild = events[10] as SubagentFinishedEvent;
        expect(successfulChild.subagentRunId, 'child');
        expect(successfulChild.result, isFalse);
        expect(successfulChild.outcome, isA<SubagentFinishedSuccessOutcome>());
        // The raw adapter is stateless; HTTP tests enforce lifecycle ordering.
        expect(events.last, isA<RunFinishedEvent>());
      },
    );
  });
}
