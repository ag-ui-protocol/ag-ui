import 'dart:convert';

import 'package:ag_ui/ag_ui.dart';
import 'package:test/test.dart';

void main() {
  test(
      'constructor and factory preserve open interrupt metadata and response schema',
      () {
    const interrupt = Interrupt(
      id: 'approval',
      reason: 'approval',
      subagentRunId: 'child',
      metadata: {
        'unexpected': null,
        'encryptedValue': [false, 9007199254740993],
      },
      responseSchema: {
        'unexpected': true,
        'encryptedValue': {'arbitrary': null},
      },
    );
    final wire = interrupt.toJson();
    expect(Interrupt.fromJson(wire).toJson(), wire);
    expect(interrupt.copyWith().toJson(), wire);
    final terminal = RunFinishedEvent(
      threadId: 't',
      runId: 'r',
      outcome: RunFinishedInterruptOutcome(interrupts: [interrupt]),
    );
    expect(
      const EventDecoder().decode(jsonEncode(terminal.toJson())).toJson(),
      terminal.toJson(),
    );
  });

  test('direct interrupt factory rejects undeclared protocol fields', () {
    for (final extra in ['unexpected', 'encryptedValue']) {
      expect(
        () => Interrupt.fromJson({
          'id': 'i',
          'reason': 'approval',
          extra: true,
        }),
        throwsA(
          isA<AGUIValidationError>().having(
            (error) => error.field,
            'field',
            'fields',
          ),
        ),
        reason: extra,
      );
    }
  });

  Map<String, dynamic> malformedOutcome() => {
        'type': 'interrupt',
        'interrupts': [
          {'id': 'valid', 'reason': 'approval'},
          {'id': 'invalid', 'reason': 'approval', 'unexpected': true},
        ],
      };

  test('outcome factory rejects undeclared nested interrupt fields by index',
      () {
    expect(
      () => RunFinishedOutcome.fromJson(malformedOutcome()),
      throwsA(
        isA<AGUIValidationError>().having(
          (error) => error.field,
          'field',
          'interrupts[1].fields',
        ),
      ),
    );
  });

  test(
      'public terminal factory and SSE decoder reject malformed nested interrupts',
      () {
    final wire = {
      'type': 'RUN_FINISHED',
      'threadId': 't',
      'runId': 'r',
      'outcome': malformedOutcome(),
    };
    expect(
      () => RunFinishedEvent.fromJson(wire),
      throwsA(
        isA<AGUIValidationError>().having(
          (error) => error.field,
          'field',
          'outcome.interrupts[1].fields',
        ),
      ),
    );
    expect(
      () => const EventDecoder().decodeSSE('data: ${jsonEncode(wire)}\n\n'),
      throwsA(
        isA<DecodingError>().having(
          (error) => error.field,
          'field',
          'outcome.interrupts[1].fields',
        ),
      ),
    );
  });

  test('undeclared fields cannot expose nested encrypted data in errors', () {
    const secret = 'private-interrupt-body';
    final wire = {
      'id': 'i',
      'reason': 'approval',
      'unexpected': true,
      'metadata': {'encryptedValue': secret},
    };
    try {
      Interrupt.fromJson(wire);
      fail('Expected validation error');
    } on AGUIValidationError catch (error) {
      expect(error.json, isNull);
      expect(error.cause, isNull);
      expect(error.field, 'fields');
      expect(error.toString(), isNot(contains(secret)));
    }
  });
}
