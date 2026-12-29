import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:ag_ui/ag_ui.dart';
import 'package:test/test.dart';

void main() {
  test(
      'public event factories and SSE decode normalize null run outcome to absence',
      () {
    final wire = <String, dynamic>{
      'type': 'RUN_FINISHED',
      'threadId': 't',
      'runId': 'r',
      'outcome': null,
      'result': {'selectedId': null},
    };
    for (final decode in <BaseEvent Function(Map<String, dynamic>)>[
      BaseEvent.fromJson,
      RunFinishedEvent.fromJson,
      const EventDecoder().decodeJson,
      (value) =>
          const EventDecoder().decodeSSE('data: ${jsonEncode(value)}\n\n'),
    ]) {
      final event = decode(wire) as RunFinishedEvent;
      expect(event.outcome, isNull);
      expect(event.toJson(), {
        'type': 'RUN_FINISHED',
        'threadId': 't',
        'runId': 'r',
        'result': {'selectedId': null},
      });
    }
  });

  test('nonnull malformed outcomes and required nested nulls remain fatal', () {
    for (final outcome in <Object>[
      false,
      0,
      'success',
      <Object>[],
      {'type': null},
      {'type': 'interrupt'},
      {'type': 'interrupt', 'interrupts': null},
      {'type': 'interrupt', 'interrupts': <Object>[]},
      {
        'type': 'interrupt',
        'interrupts': [null],
      },
      {
        'type': 'interrupt',
        'interrupts': [
          {'id': null, 'reason': 'approval'},
        ],
      },
    ]) {
      expect(
        () => BaseEvent.fromJson({
          'type': 'RUN_FINISHED',
          'threadId': 't',
          'runId': 'r',
          'outcome': outcome,
        }),
        throwsA(isA<AGUIValidationError>()),
      );
    }
  });

  test('legacy resume payload null is omitted while nested null values survive',
      () {
    for (final status in ['resolved', 'cancelled']) {
      for (final payload in <Object?>[
        null,
        {'selectedId': null},
        [null],
      ]) {
        final entry = ResumeEntry.fromJson({
          'interruptId': 'i',
          'status': status,
          'payload': payload,
        });
        expect(entry.toJson().containsKey('payload'), payload != null);
        if (payload != null) {
          expect(entry.toJson()['payload'], payload);
        }
        final event = BaseEvent.fromJson({
          'type': 'RUN_STARTED',
          'threadId': 't',
          'runId': 'r',
          'input': {
            'threadId': 't',
            'runId': 'r',
            'messages': <Object>[],
            'tools': <Object>[],
            'context': <Object>[],
            'resume': [
              {'interruptId': 'i', 'status': status, 'payload': payload},
            ],
          },
        }) as RunStartedEvent;
        expect(event.input!.resume!.single.toJson(), entry.toJson());
        expect(
          (event.toJson()['input'] as Map<String, dynamic>)['resume'],
          [entry.toJson()],
        );
      }
    }
    expect(
      () => ResumeEntry.fromJson(
        {'interruptId': null, 'status': 'resolved', 'payload': null},
      ),
      throwsA(isA<AGUIValidationError>()),
    );
    expect(
      () => ResumeEntry.fromJson(
        {'interruptId': 'i', 'status': null, 'payload': null},
      ),
      throwsA(isA<AGUIValidationError>()),
    );
  });

  test(
      'legacy success pending calls null normalizes without accepting malformed lists',
      () {
    final success = RunFinishedSuccessOutcome.fromJson({
      'type': 'success',
      'pendingToolCallIds': null,
    });
    expect(success.toJson(), {'type': 'success'});
    final terminal = const EventDecoder().decodeJson({
      'type': 'RUN_FINISHED',
      'threadId': 't',
      'runId': 'r',
      'outcome': {'type': 'success', 'pendingToolCallIds': null},
    }) as RunFinishedEvent;
    expect(terminal.outcome!.toJson(), {'type': 'success'});
    for (final value in <Object>[
      true,
      'call',
      [null],
      [1],
    ]) {
      expect(
        () => RunFinishedSuccessOutcome.fromJson({
          'type': 'success',
          'pendingToolCallIds': value,
        }),
        throwsA(isA<AGUIValidationError>()),
      );
    }
  });

  test(
      'loopback run accepts legacy nulls, terminates, and permits the next run',
      () async {
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    var requests = 0;
    Future<void> respond(HttpRequest request) async {
      request.response.bufferOutput = false;
      await request.drain<void>();
      final index = requests++;
      request.response.headers
          .set(HttpHeaders.contentTypeHeader, 'text/event-stream');
      final started = {
        'type': 'RUN_STARTED',
        'threadId': 't',
        'runId': 'r',
        'input': {
          'threadId': 't',
          'runId': 'r',
          'messages': <Object>[],
          'tools': <Object>[],
          'context': <Object>[],
          'resume': [
            {'interruptId': 'i', 'status': 'resolved', 'payload': null},
          ],
        },
      };
      final finished = {
        'type': 'RUN_FINISHED',
        'threadId': 't',
        'runId': 'r',
        'outcome':
            index == 0 ? null : {'type': 'success', 'pendingToolCallIds': null},
      };
      request.response.write(
        'data: ${jsonEncode(started)}\n\ndata: ${jsonEncode(finished)}\n\n',
      );
      // Leave the response open: the terminal event must finish the client run.
      await request.response.flush();
    }

    final listener = server.listen((request) => unawaited(respond(request)));
    final client = AgUiClient(
      config: AgUiClientConfig(
        baseUrl: 'http://127.0.0.1:${server.port}',
        connectionTimeout: const Duration(milliseconds: 30),
      ),
    );
    try {
      final first = await client
          .runAgentInput(
            'run',
            const RunAgentInput(
              threadId: 't',
              runId: 'r',
              messages: [],
              tools: [],
              context: [],
            ),
          )
          .toList()
          .timeout(const Duration(seconds: 3));
      expect(first, hasLength(2));
      expect((first.first as RunStartedEvent).input!.resume!.single.toJson(), {
        'interruptId': 'i',
        'status': 'resolved',
      });
      expect((first.last as RunFinishedEvent).outcome, isNull);
      final next = await client
          .runAgent(
            'run',
            const SimpleRunAgentInput(
              threadId: 't',
              runId: 'r',
            ),
          )
          .toList()
          .timeout(const Duration(seconds: 3));
      expect(next, hasLength(2));
      expect(
        (next.last as RunFinishedEvent).outcome!.toJson(),
        {'type': 'success'},
      );
      expect(requests, 2);
    } finally {
      await client.close();
      await server.close(force: true);
      await listener.cancel();
    }
  });
}
