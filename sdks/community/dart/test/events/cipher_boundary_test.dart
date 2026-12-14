import 'package:ag_ui/ag_ui.dart';
import 'package:test/test.dart';

AGUIValidationError _capture(void Function() action) {
  try {
    action();
  } on AGUIValidationError catch (error) {
    return error;
  }
  fail('Expected a validation error');
}

Map<String, dynamic> _runInput(Object? messages) => {
      'threadId': 'thread',
      'runId': 'run',
      'messages': messages,
      'tools': <dynamic>[],
      'context': <dynamic>[],
    };

void _expectPrivate(AGUIValidationError error, String secret) {
  expect(error.json, isNull);
  expect(error.cause, isNull);
  expect(error.value.toString(), isNot(contains(secret)));
  expect(error.message, isNot(contains(secret)));
  expect(error.toString(), isNot(contains(secret)));
}

void main() {
  const secret = 'cipher-boundary-secret';
  for (final alias in ['encryptedValue', 'encrypted_value']) {
    test('run input list error scrubs the $alias map value', () {
      final error = _capture(
        () => RunStartedEvent.fromJson({
          'type': 'RUN_STARTED',
          'threadId': 'thread',
          'runId': 'run',
          'input': _runInput({alias: secret}),
        }),
      );
      expect(error.field, 'input.messages');
      _expectPrivate(error, secret);
    });

    test('invalid outer input scrubs the $alias list value', () {
      final error = _capture(
        () => RunStartedEvent.fromJson({
          'type': 'RUN_STARTED',
          'threadId': 'thread',
          'runId': 'run',
          'input': [
            {alias: secret},
          ],
        }),
      );
      expect(error.field, 'input');
      _expectPrivate(error, secret);
    });

    test('snapshot list error scrubs the $alias map value', () {
      final error = _capture(
        () => MessagesSnapshotEvent.fromJson({
          'type': 'MESSAGES_SNAPSHOT',
          'messages': {alias: secret},
        }),
      );
      expect(error.field, 'messages');
      _expectPrivate(error, secret);
    });

    test('snapshot nested field scrubs a $alias-bearing map', () {
      final error = _capture(
        () => MessagesSnapshotEvent.fromJson({
          'type': 'MESSAGES_SNAPSHOT',
          'messages': [
            {
              'id': 'message',
              'role': {alias: secret},
            },
          ],
        }),
      );
      expect(error.field, 'messages[0].role');
      _expectPrivate(error, secret);
    });

    test('run input errors do not interpolate a $alias-bearing role', () {
      final error = _capture(
        () => RunStartedEvent.fromJson({
          'type': 'RUN_STARTED',
          'threadId': 'thread',
          'runId': 'run',
          'input': _runInput([
            {'id': 'message', 'role': secret, alias: secret},
          ]),
        }),
      );
      expect(error.field, 'input.messages[0].role');
      _expectPrivate(error, secret);
    });

    test('snapshot errors do not interpolate a $alias-bearing role', () {
      final error = _capture(
        () => MessagesSnapshotEvent.fromJson({
          'type': 'MESSAGES_SNAPSHOT',
          'messages': [
            {'id': 'message', 'role': secret, alias: secret},
          ],
        }),
      );
      expect(error.field, 'messages[0].role');
      _expectPrivate(error, secret);
    });
  }

  test('cipher-free malformed input keeps its actual value', () {
    final value = {'ordinary': 'diagnostic detail'};
    final error = _capture(
      () => RunStartedEvent.fromJson({
        'type': 'RUN_STARTED',
        'threadId': 'thread',
        'runId': 'run',
        'input': _runInput(value),
      }),
    );
    expect(error.field, 'input.messages');
    expect(error.value, same(value));
    expect(error.toString(), contains('diagnostic detail'));
  });
}
