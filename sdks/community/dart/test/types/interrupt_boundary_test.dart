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

  test('received interrupt ignores unknown fields and emits only known fields',
      () {
    final interrupt = Interrupt.fromJson({
      'id': 'i',
      'reason': 'approval',
      'priority': 1,
      'encryptedValue': true,
    });
    expect(interrupt.id, 'i');
    expect(interrupt.toJson(), {'id': 'i', 'reason': 'approval'});
  });

  Map<String, dynamic> futureOutcome() => {
        'type': 'interrupt',
        'priority': 1,
        'interrupts': [
          {'id': 'valid', 'reason': 'approval'},
          {'id': 'future', 'reason': 'approval', 'priority': 1},
        ],
      };

  test('outcome factory preserves interrupts while ignoring unknown properties',
      () {
    final outcome = RunFinishedOutcome.fromJson(futureOutcome())
        as RunFinishedInterruptOutcome;
    expect(outcome.interrupts.map((item) => item.id), ['valid', 'future']);
    expect(outcome.toJson(), {
      'type': 'interrupt',
      'interrupts': [
        {'id': 'valid', 'reason': 'approval'},
        {'id': 'future', 'reason': 'approval'},
      ],
    });
  });

  test('public RUN_FINISHED factory and SSE decoder retain a future interrupt',
      () {
    final wire = {
      'type': 'RUN_FINISHED',
      'threadId': 't',
      'runId': 'r',
      'outcome': {
        'type': 'interrupt',
        'interrupts': [
          {'id': 'i', 'reason': 'approval', 'priority': 1},
        ],
      },
    };
    for (final event in [
      RunFinishedEvent.fromJson(wire),
      const EventDecoder().decodeSSE('data: ${jsonEncode(wire)}\n\n')
          as RunFinishedEvent,
    ]) {
      final outcome = event.outcome! as RunFinishedInterruptOutcome;
      expect(outcome.interrupts.single.id, 'i');
      expect(event.toJson()['outcome'], {
        'type': 'interrupt',
        'interrupts': [
          {'id': 'i', 'reason': 'approval'},
        ],
      });
    }
  });

  test(
      'unknown fields do not excuse malformed or absent known interrupt fields',
      () {
    for (final wire in <Map<String, dynamic>>[
      {'reason': 'approval', 'priority': 1},
      {'id': 'i', 'priority': 1},
      {'id': 'i', 'reason': 42, 'priority': 1},
      {'id': 'i', 'reason': 'approval', 'metadata': null, 'priority': 1},
      {'id': 'i', 'reason': 'approval', 'responseSchema': true, 'priority': 1},
      {'id': 'i', 'reason': 'approval', 'expiresAt': null, 'priority': 1},
    ]) {
      expect(
        () => Interrupt.fromJson(wire),
        throwsA(isA<AGUIValidationError>()),
      );
      expect(
        () => const EventDecoder().decodeJson({
          'type': 'RUN_FINISHED',
          'threadId': 't',
          'runId': 'r',
          'outcome': {
            'type': 'interrupt',
            'interrupts': [wire],
          },
        }),
        throwsA(isA<DecodingError>()),
      );
    }
  });

  test('malformed known fields cannot expose nested encrypted data in errors',
      () {
    const secret = 'private-interrupt-body';
    final wire = {
      'id': 'i',
      'reason': [secret],
      'priority': 1,
      'metadata': {'encryptedValue': secret},
    };
    try {
      Interrupt.fromJson(wire);
      fail('Expected validation error');
    } on AGUIValidationError catch (error) {
      expect(error.json, isNull);
      expect(error.cause, isNull);
      expect(error.field, 'reason');
      expect(error.toString(), isNot(contains(secret)));
    }
  });

  test(
      'all known outcome variants ignore extras but emit their declared fields',
      () {
    final cases = <Map<String, dynamic>>[
      {
        'type': 'success',
        'pendingToolCallIds': ['c'],
        'priority': 1,
        'interrupts': false,
      },
      {'type': 'cancelled', 'priority': 1, 'pendingToolCallIds': false},
      futureOutcome(),
    ];
    for (final wire in cases) {
      final decoded = RunFinishedOutcome.fromJson(wire).toJson();
      expect(decoded['type'], wire['type']);
      expect(decoded, isNot(contains('priority')));
      switch (wire['type']) {
        case 'success':
          expect(decoded['pendingToolCallIds'], ['c']);
          expect(decoded, isNot(contains('interrupts')));
        case 'cancelled':
          expect(decoded, {'type': 'cancelled'});
        case 'interrupt':
          expect(decoded['interrupts'], hasLength(2));
      }
    }
    expect(RunFinishedSuccessOutcome.fromJson(cases[0]).toJson(), {
      'type': 'success',
      'pendingToolCallIds': ['c'],
    });
    expect(
      RunFinishedCancelledOutcome.fromJson(cases[1]).toJson(),
      {'type': 'cancelled'},
    );
  });

  test(
      'unrecognized optional outcome is omitted while the terminal event survives',
      () {
    final event = const EventDecoder().decodeJson({
      'type': 'RUN_FINISHED',
      'threadId': 't',
      'runId': 'r',
      'result': false,
      'outcome': {
        'type': 'paused',
        'futureData': {'encryptedValue': true},
      },
    }) as RunFinishedEvent;
    expect(event.outcome, isNull);
    expect(event.toJson(), {
      'type': 'RUN_FINISHED',
      'threadId': 't',
      'runId': 'r',
      'result': false,
    });
  });

  test('malformed known outcomes remain fatal even with unknown properties',
      () {
    for (final outcome in <Object?>[
      null,
      [],
      true,
      'paused',
      {'type': 42, 'priority': 1},
      {'priority': 1},
      {'type': 'interrupt', 'interrupts': <Object>[], 'priority': 1},
      {'type': 'interrupt', 'interrupts': true, 'priority': 1},
      {'type': 'success', 'pendingToolCallIds': false, 'priority': 1},
    ]) {
      expect(
        () => const EventDecoder().decodeJson({
          'type': 'RUN_FINISHED',
          'threadId': 't',
          'runId': 'r',
          'outcome': outcome,
        }),
        throwsA(isA<DecodingError>()),
      );
    }
  });
}
