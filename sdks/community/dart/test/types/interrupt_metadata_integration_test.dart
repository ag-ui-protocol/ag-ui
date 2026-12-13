import 'package:ag_ui/ag_ui.dart';
import 'package:test/test.dart';

void main() {
  test(
      'landed terminal metadata and typed outcome survive public JSON SSE and copies',
      () {
    final event = RunFinishedEvent(
      threadId: 't',
      runId: 'r',
      metadata: const {
        'encryptedValue': [false, 9007199254740993],
      },
      result: const {'selectedId': null},
      outcome: RunFinishedInterruptOutcome(
        interrupts: const [
          Interrupt(
            id: 'approval',
            reason: 'approval',
            metadata: {'nested': null},
            responseSchema: {'encryptedValue': true},
          ),
        ],
      ),
    );
    for (final decoded in [
      BaseEvent.fromJson(event.toJson()) as RunFinishedEvent,
      const EventDecoder().decodeSSE(EventEncoder().encodeSSE(event))
          as RunFinishedEvent,
    ]) {
      expect(decoded.toJson(), event.toJson());
      expect(decoded.copyWith().toJson(), event.toJson());
      expect(decoded.copyWith(outcome: null).metadata, event.metadata);
      expect(
        decoded.copyWith(metadata: null).outcome!.toJson(),
        event.outcome!.toJson(),
      );
      expect(
        decoded.copyWith(metadata: null).toJson(),
        isNot(contains('metadata')),
      );
    }
  });

  test(
      'landed run-start scrub logic keeps ordinary open JSON beside resume input',
      () {
    const metadata = {
      'encryptedValue': {'ordinary': null},
    };
    const raw = {'opaque': true};
    final wire = {
      'type': 'RUN_STARTED',
      'threadId': 't',
      'runId': 'r',
      'metadata': metadata,
      'rawEvent': raw,
      'input': {
        'threadId': 't',
        'runId': 'r',
        'messages': <Object>[],
        'tools': <Object>[],
        'context': <Object>[],
        'state': {'encryptedValue': false},
        'forwardedProps': {
          'encrypted_value': [null],
        },
        'resume': [
          {
            'interruptId': 'i',
            'status': 'resolved',
            'payload': {
              'encryptedValue': [false, null],
            },
          }
        ],
      },
    };
    final event = const EventDecoder().decodeJson(wire) as RunStartedEvent;
    expect(event.metadata, metadata);
    expect(event.rawEvent, raw);
    expect(event.input!.resume!.single.payload, {
      'encryptedValue': [false, null],
    });
    expect(event.copyWith().toJson(), event.toJson());
    expect(event.copyWith(input: event.input!.copyWith()).rawEvent, raw);
    expect(
      const EventDecoder().decodeSSE(EventEncoder().encodeSSE(event)).toJson(),
      event.toJson(),
    );
  });

  test(
      'landed metadata with malformed typed outcome preserves cipher-safe diagnostic',
      () {
    const secret = 'integrated-private-cipher';
    try {
      const EventDecoder().decodeJson({
        'type': 'RUN_FINISHED',
        'threadId': 't',
        'runId': 'r',
        'metadata': {'trace': 'safe'},
        'result': {'encryptedValue': secret},
        'outcome': {
          'type': 'interrupt',
          'interrupts': [
            {
              'id': [secret],
              'reason': 'approval',
            }
          ],
        },
      });
      fail('Expected malformed outcome rejection');
    } on DecodingError catch (error) {
      expect(error.field, 'outcome.interrupts[0].id');
      expect(error.actualValue, isNull);
      expect(error.toString(), isNot(contains(secret)));
      expect(error.cause?.toString(), isNot(contains(secret)));
    }
  });
}
