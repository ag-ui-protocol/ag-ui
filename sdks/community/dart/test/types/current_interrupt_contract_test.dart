import 'dart:async';
import 'dart:convert';

import 'package:ag_ui/ag_ui.dart';
import 'package:http/http.dart' as http;
import 'package:test/test.dart';

class _StreamingClient extends http.BaseClient {
  _StreamingClient(this.onRequest);
  final Future<http.StreamedResponse> Function(http.BaseRequest) onRequest;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) =>
      onRequest(request);
}

void main() {
  test('current success pending calls and cancelled outcomes round-trip', () {
    for (final outcome in <Map<String, dynamic>>[
      {'type': 'success'},
      {'type': 'success', 'pendingToolCallIds': <String>[]},
      {
        'type': 'success',
        'pendingToolCallIds': ['call-1', 'call-2'],
      },
      {'type': 'cancelled'},
      {
        'type': 'interrupt',
        'interrupts': [
          {
            'id': 'i',
            'reason': 'approval',
            'metadata': {'n': 9007199254740993},
          },
        ],
      },
    ]) {
      final wire = {
        'type': 'RUN_FINISHED',
        'threadId': 't',
        'runId': 'r',
        'outcome': outcome,
      };
      final event = const EventDecoder().decodeJson(wire) as RunFinishedEvent;
      expect(event.outcome!.toJson(), outcome);
      expect(
        const EventDecoder()
            .decodeSSE(EventEncoder().encodeSSE(event))
            .toJson(),
        wire,
      );
    }
    const success = RunFinishedSuccessOutcome(pendingToolCallIds: ['call-1']);
    expect(success.copyWith().pendingToolCallIds, ['call-1']);
    expect(
      success.copyWith(pendingToolCallIds: null).toJson(),
      {'type': 'success'},
    );
    expect(const RunFinishedCancelledOutcome().copyWith().type, 'cancelled');
  });

  test('known nested fields reject wrong types and unlisted nulls', () {
    for (final field in [
      'message',
      'toolCallId',
      'responseSchema',
      'expiresAt',
      'metadata',
      'subagentRunId',
    ]) {
      expect(
        () => Interrupt.fromJson({'id': 'i', 'reason': 'r', field: null}),
        throwsA(isA<AGUIValidationError>()),
        reason: field,
      );
    }
    for (final field in ['metadata']) {
      expect(
        () => ResumeEntry.fromJson(
          {'interruptId': 'i', 'status': 'resolved', field: null},
        ),
        throwsA(isA<AGUIValidationError>()),
        reason: field,
      );
    }
    for (final outcome in <Map<String, dynamic>>[
      {'type': 'success', 'pendingToolCallIds': true},
      {
        'type': 'success',
        'pendingToolCallIds': [1],
      },
      {'type': 'interrupt', 'interrupts': null},
      {
        'type': 'interrupt',
        'interrupts': [
          {'id': 'i', 'reason': null},
        ],
      },
    ]) {
      expect(
        () => RunFinishedOutcome.fromJson(outcome),
        throwsA(isA<AGUIValidationError>()),
      );
    }
  });

  test('enclosing factory failures scrub nested resume and outcome cipher data',
      () {
    const secret = 'nested-cipher-before-fields';
    final cases = <void Function()>[
      () => RunAgentInput.fromJson({
            'threadId': [secret],
            'runId': 'r',
            'messages': <Object>[],
            'tools': <Object>[],
            'context': <Object>[],
            'resume': [
              {
                'interruptId': 'i',
                'status': 'resolved',
                'payload': {'encryptedValue': secret},
              }
            ],
          }),
      () => RunFinishedEvent.fromJson({
            'type': 'RUN_FINISHED',
            'threadId': [secret],
            'runId': 'r',
            'outcome': {
              'type': 'interrupt',
              'interrupts': [
                {
                  'id': 'i',
                  'reason': 'approval',
                  'metadata': {'encryptedValue': secret},
                }
              ],
            },
          }),
    ];
    for (final decode in cases) {
      try {
        decode();
        fail('Expected validation error');
      } on AGUIValidationError catch (error) {
        expect(error.field, 'threadId');
        expect(error.json, isNull);
        expect(error.toString(), isNot(contains(secret)));
        expect(error.value?.toString(), isNot(contains(secret)));
        expect(error.cause?.toString(), isNot(contains(secret)));
      }
    }
  });

  test('ordinary encryptedValue keys in arbitrary JSON stay opaque', () {
    final payload = {
      'encryptedValue': [false, 9007199254740993],
    };
    final metadata = {
      'encrypted_value': {'nested': null},
    };
    final entry = ResumeEntry(
      interruptId: 'i',
      status: ResumeStatus.resolved,
      payload: payload,
      metadata: metadata,
    );
    expect(ResumeEntry.fromJson(entry.toJson()).toJson(), entry.toJson());
    final interrupt =
        Interrupt(id: 'i', reason: 'approval', metadata: metadata);
    expect(Interrupt.fromJson(interrupt.toJson()).toJson(), interrupt.toJson());
    final request = RunAgentInput(
      threadId: 't',
      runId: 'r',
      state: payload,
      forwardedProps: metadata,
      resume: [entry],
      messages: [],
      tools: [],
      context: [],
    );
    expect(RunAgentInput.fromJson(request.toJson()).toJson(), request.toJson());
    final terminal = RunFinishedEvent(
      threadId: 't',
      runId: 'r',
      result: payload,
      outcome: RunFinishedInterruptOutcome(interrupts: [interrupt]),
    );
    expect(
      RunFinishedEvent.fromJson(terminal.toJson()).toJson(),
      terminal.toJson(),
    );
  });

  test('resume arbitrary JSON retains scalars, arrays and large numbers', () {
    for (final payload in <Object>[
      false,
      9007199254740993,
      ['x', null],
      {'n': 9007199254740993},
    ]) {
      final entry = ResumeEntry(
        interruptId: 'i',
        status: ResumeStatus.resolved,
        payload: payload,
        metadata: const {'n': 9007199254740993},
      );
      final wire =
          jsonDecode(jsonEncode(entry.toJson())) as Map<String, dynamic>;
      expect(ResumeEntry.fromJson(wire).toJson(), entry.toJson());
    }
  });

  for (final outcome in <Map<String, dynamic>>[
    {
      'type': 'success',
      'pendingToolCallIds': ['call'],
    },
    {'type': 'cancelled'},
    {
      'type': 'interrupt',
      'interrupts': [
        {'id': 'i', 'reason': 'approval'},
      ],
    },
  ]) {
    test(
        'HTTP sends resume and terminates at ${outcome['type']} without waiting for socket EOF',
        () async {
      final sources = <StreamController<List<int>>>[];
      Map<String, dynamic>? sent;
      final transport = _StreamingClient((request) async {
        sent =
            jsonDecode((request as http.Request).body) as Map<String, dynamic>;
        final source = StreamController<List<int>>();
        sources.add(source);
        source.add(
          utf8.encode('data: ${jsonEncode({
                'type': 'RUN_FINISHED',
                'threadId': 't',
                'runId': 'r',
                'outcome': outcome,
              })}\n\n'),
        );
        return http.StreamedResponse(
          source.stream,
          200,
          headers: {'content-type': 'text/event-stream'},
        );
      });
      final client = AgUiClient(
        config: AgUiClientConfig(
          baseUrl: 'http://localhost:8000',
          connectionTimeout: const Duration(milliseconds: 30),
        ),
        httpClient: transport,
      );
      try {
        final events = await client
            .runAgentInput(
              'run',
              const RunAgentInput(
                threadId: 't',
                runId: 'r',
                messages: [],
                tools: [],
                context: [],
                resume: [
                  ResumeEntry(
                    interruptId: 'i',
                    status: ResumeStatus.resolved,
                    payload: false,
                  ),
                ],
              ),
            )
            .toList()
            .timeout(const Duration(seconds: 2));
        expect(events, hasLength(1));
        expect((events.single as RunFinishedEvent).outcome!.toJson(), outcome);
        expect(sent!['resume'], [
          {'interruptId': 'i', 'status': 'resolved', 'payload': false},
        ]);
        expect(sent, isNot(contains('forwardedProps')));
        expect(sent, isNot(contains('state')));
        // The same ID is reusable after terminal cleanup on either input path.
        final again = await client
            .runAgent(
              'run',
              const SimpleRunAgentInput(
                threadId: 't',
                runId: 'r',
                resume: [],
              ),
            )
            .toList()
            .timeout(const Duration(seconds: 2));
        expect(again, hasLength(1));
        expect(sources, hasLength(2));
      } finally {
        await client.close();
        for (final source in sources) {
          await source.close();
        }
      }
    });
  }
  for (final terminal in <Map<String, dynamic>>[
    {'type': 'RUN_FINISHED', 'threadId': 't', 'runId': 'r'},
    {'type': 'RUN_ERROR', 'message': 'Run stopped'},
  ]) {
    test('legacy ${terminal['type']} also closes its open response', () async {
      final source = StreamController<List<int>>();
      final transport = _StreamingClient((request) async {
        final frames = <Map<String, dynamic>>[
          if (terminal['type'] == 'RUN_ERROR')
            {'type': 'RUN_STARTED', 'threadId': 't', 'runId': 'r'},
          terminal,
        ];
        source.add(
          utf8.encode(
            frames.map((event) => 'data: ${jsonEncode(event)}\n\n').join(),
          ),
        );
        return http.StreamedResponse(
          source.stream,
          200,
          headers: {'content-type': 'text/event-stream'},
        );
      });
      final client = AgUiClient(
        config: AgUiClientConfig(
          baseUrl: 'http://localhost:8000',
          connectionTimeout: const Duration(milliseconds: 30),
        ),
        httpClient: transport,
      );
      try {
        final events = await client
            .runAgent(
              'run',
              const SimpleRunAgentInput(
                threadId: 't',
                runId: 'r',
              ),
            )
            .toList()
            .timeout(const Duration(seconds: 2));
        expect(events.last.toJson(), terminal);
      } finally {
        await client.close();
        await source.close();
      }
    });
  }
}
