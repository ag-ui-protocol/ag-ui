import 'package:ag_ui/ag_ui.dart';
import 'package:test/test.dart';

DecodingError captureError(void Function() decode) {
  try {
    decode();
  } on DecodingError catch (error) {
    return error;
  }
  throw StateError('Expected a decoding error');
}

void expectSuppressed(DecodingError error, String field, String secret) {
  expect(error.field, field);
  expect(error.actualValue, isNull);
  expect(error.toString(), isNot(contains(secret)));
  final cause = error.cause;
  if (cause is DecodingError) {
    expect(cause.actualValue, isNull);
    expect(cause.field, field.replaceFirst('events[1].', ''));
    expectSuppressed(cause, cause.field!, secret);
  } else if (cause is AGUIValidationError) {
    expect(cause.json, isNull);
    expect(cause.value.toString(), isNot(contains(secret)));
    expect(cause.cause, isNull);
  } else {
    fail('Expected a preserved validation error cause');
  }
}

void main() {
  const secret = 'payload-must-stay-suppressed';
  final adapter = EventStreamAdapter();
  final valid = {'type': 'CUSTOM', 'name': 'before', 'value': null};
  final rejected = <(String, String, Map<String, dynamic>)>[
    (
      'cipher timestamp',
      'timestamp',
      {
        'type': 'REASONING_ENCRYPTED_VALUE',
        'subtype': 'message',
        'entityId': 'entity',
        'encryptedValue': secret,
        'timestamp': 'wrong-type',
      },
    ),
    (
      'usage safe-integer limit',
      'usage[0].cacheWriteInputTokens',
      {
        'type': 'RUN_FINISHED',
        'threadId': 'thread',
        'runId': 'run',
        'rawEvent': {'privateContext': secret},
        'usage': [
          {'cacheWriteInputTokens': maxTokenCount + 1},
        ],
      },
    ),
    (
      'usage item type',
      'usage[0]',
      {
        'type': 'RUN_ERROR',
        'message': 'failed',
        'rawEvent': {'privateContext': secret},
        'usage': [secret],
      },
    ),
  ];

  for (final (name, field, json) in rejected) {
    test('$name stays suppressed on direct and single adapter paths', () {
      expectSuppressed(
        captureError(() => const EventDecoder().decodeJson(json)),
        field,
        secret,
      );
      expectSuppressed(
        captureError(() => adapter.adaptJsonToEvents(json)),
        field,
        secret,
      );
    });

    test('$name stays suppressed through the indexed batch wrapper', () {
      expectSuppressed(
        captureError(() => adapter.adaptJsonToEvents([valid, json])),
        'events[1].$field',
        secret,
      );
    });
  }

  test('ordinary validation errors retain their existing diagnostic payload',
      () {
    final rejected = <String, dynamic>{
      'type': 'RUN_FINISHED',
      'threadId': 123,
      'runId': 'run',
      'result': {'ordinary': 'diagnostic context'},
    };
    final single = captureError(() => adapter.adaptJsonToEvents(rejected));
    expect(single.field, 'threadId');
    expect(single.actualValue, rejected);
    final batch =
        captureError(() => adapter.adaptJsonToEvents([valid, rejected]));
    expect(batch.field, 'events[1].threadId');
    expect(batch.actualValue, rejected);
    expect((batch.cause! as DecodingError).actualValue, rejected);
  });

  test('valid arbitrary JSON retains cipher-like keys and unrestricted numbers',
      () {
    final json = <String, dynamic>{
      'type': 'RUN_FINISHED',
      'threadId': 'thread',
      'runId': 'run',
      'result': {
        'encryptedValue': 'ordinary application key',
        'fraction': -0.5,
        'wide': maxTokenCount + 1,
      },
      'usage': [
        {'cacheWriteInputTokens': maxTokenCount},
      ],
    };
    expect(adapter.adaptJsonToEvents(json).single.toJson(), json);
    expect(adapter.adaptJsonToEvents([valid, json]).last.toJson(), json);
  });
}
