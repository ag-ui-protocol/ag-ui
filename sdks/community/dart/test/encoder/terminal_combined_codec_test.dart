import 'package:ag_ui/ag_ui.dart';
import 'package:test/test.dart';

Map<String, dynamic> openJson() => {
      'encryptedValue': {'applicationData': true},
      'fraction': -0.5,
      'wide': maxTokenCount + 1,
      'nested': [
        null,
        false,
        {'fraction': 1.5},
      ],
    };

Map<String, dynamic> usageJson() => {
      'provider': 'provider',
      'model': 'model',
      'inputTokens': maxTokenCount,
      'outputTokens': 0,
      'totalTokens': maxTokenCount,
      'reasoningTokens': 0,
      'cachedInputTokens': 1,
      'cacheWriteInputTokens': 2,
    };

Map<String, dynamic> finishedJson(Map<String, dynamic> outcome) => {
      'type': 'RUN_FINISHED',
      'threadId': 'thread',
      'runId': 'run',
      'metadata': openJson(),
      'result': openJson(),
      'rawEvent': {'source': openJson()},
      'outcome': outcome,
      'usage': [usageJson()],
    };

Map<String, dynamic> errorJson() => {
      'type': 'RUN_ERROR',
      'message': 'failed after model call',
      'code': 'provider-error',
      'metadata': openJson(),
      'rawEvent': {'source': openJson()},
      'usage': [usageJson()],
    };

DecodingError captureError(void Function() action) {
  try {
    action();
  } on DecodingError catch (error) {
    return error;
  }
  throw StateError('Expected DecodingError');
}

void main() {
  const decoder = EventDecoder();
  final encoder = EventEncoder();
  final adapter = EventStreamAdapter();
  final outcomes = <Map<String, dynamic>>[
    {
      'type': 'success',
      'pendingToolCallIds': ['pending-tool'],
    },
    {
      'type': 'interrupt',
      'interrupts': [
        {
          'id': 'approval',
          'reason': 'approval',
          'metadata': openJson(),
          'responseSchema': {'type': 'object', 'default': openJson()},
        },
      ],
    },
    {'type': 'cancelled'},
  ];

  for (final outcome in outcomes) {
    final name = outcome['type'];
    test('JSON preserves metadata, $name outcome, usage, and open values', () {
      final wire = finishedJson(outcome);
      final event = decoder.decodeJson(wire) as RunFinishedEvent;
      expect(event.toJson(), wire);
      expect(event.metadata, wire['metadata']);
      expect(event.outcome?.type, name);
      expect(event.usage?.single.cacheWriteInputTokens, 2);
      expect(event.copyWith().toJson(), wire);
      expect(BaseEvent.fromJson(wire).toJson(), wire);
      expect(adapter.adaptJsonToEvents([wire]).single.toJson(), wire);
    });

    test('SSE preserves metadata, $name outcome, usage, and open values', () {
      final wire = finishedJson(outcome);
      final event = RunFinishedEvent.fromJson(wire);
      final decoded = decoder.decodeSSE(encoder.encodeSSE(event));
      expect(decoded.toJson(), wire);
      expect((decoded as RunFinishedEvent).usage?.single.inputTokens,
          maxTokenCount,);
    });
  }

  test('JSON preserves failed-run metadata, usage, and unrestricted values',
      () {
    final wire = errorJson();
    final event = decoder.decodeJson(wire) as RunErrorEvent;
    expect(event.toJson(), wire);
    expect(event.metadata, wire['metadata']);
    expect(event.usage?.single.inputTokens, maxTokenCount);
    expect(event.copyWith().toJson(), wire);
    expect(BaseEvent.fromJson(wire).toJson(), wire);
    expect(adapter.adaptJsonToEvents([wire]).single.toJson(), wire);
  });

  test('SSE preserves failed-run metadata, usage, and unrestricted values', () {
    final wire = errorJson();
    final event = RunErrorEvent.fromJson(wire);
    expect(decoder.decodeSSE(encoder.encodeSSE(event)).toJson(), wire);
  });

  test('copying clears each finished-run optional without dropping the others',
      () {
    final wire = finishedJson(outcomes.first);
    final event = RunFinishedEvent.fromJson(wire);
    for (final (key, copy) in <(String, RunFinishedEvent)>[
      ('metadata', event.copyWith(metadata: null)),
      ('outcome', event.copyWith(outcome: null)),
      ('usage', event.copyWith(usage: null)),
    ]) {
      final expected = {...wire}..remove(key);
      expect(copy.toJson(), expected);
    }
    expect(event.copyWith(usage: []).toJson()['usage'], isEmpty);
  });

  test('whole-null optionals normalize without dropping populated peers', () {
    final wire = finishedJson(outcomes.first);
    for (final key in ['metadata', 'outcome', 'usage']) {
      final input = {...wire, key: null};
      final expected = {...wire}..remove(key);
      final event = decoder.decodeJson(input);
      expect(event.toJson(), expected);
      expect(decoder.decodeSSE(encoder.encodeSSE(event)).toJson(), expected);
    }
    final failed = RunErrorEvent.fromJson(errorJson());
    expect(failed.copyWith(metadata: null).usage, hasLength(1));
    expect(failed.copyWith(usage: null).metadata, openJson());
  });

  for (final wire in [finishedJson(outcomes.first), errorJson()]) {
    test(
        '${wire['type']} limits only counts and keeps suppressed indexed errors',
        () {
      final invalid = {
        ...wire,
        'usage': [
          {'cacheWriteInputTokens': maxTokenCount + 1},
        ],
      };
      final single = captureError(() => decoder.decodeJson(invalid));
      expect(single.field, 'usage[0].cacheWriteInputTokens');
      expect(single.actualValue, isNull);
      final batch = captureError(() => adapter.adaptJsonToEvents([
            {'type': 'CUSTOM', 'name': 'before', 'value': null},
            invalid,
          ]),);
      expect(batch.field, 'events[1].usage[0].cacheWriteInputTokens');
      expect(batch.actualValue, isNull);
      expect((batch.cause! as DecodingError).actualValue, isNull);
    });
  }

  test('malformed combined outcome keeps its path and suppressed payload', () {
    final wire = finishedJson({
      'type': 'interrupt',
      'interrupts': [
        {'id': 'missing-reason'},
      ],
    });
    final single = captureError(() => decoder.decodeJson(wire));
    expect(single.field, 'outcome.interrupts[0].reason');
    expect(single.actualValue, isNull);
    final batch = captureError(() => adapter.adaptJsonToEvents([wire]));
    expect(batch.field, 'events[0].outcome.interrupts[0].reason');
    expect(batch.actualValue, isNull);
    expect((batch.cause! as DecodingError).actualValue, isNull);
  });
}
