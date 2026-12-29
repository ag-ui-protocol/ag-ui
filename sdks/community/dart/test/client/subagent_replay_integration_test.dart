import 'dart:async';
import 'dart:convert';

import 'package:ag_ui/ag_ui.dart';
import 'package:http/http.dart' as http;
import 'package:test/test.dart';

class _Transport extends http.BaseClient {
  _Transport(this.open);
  final Future<http.StreamedResponse> Function(http.BaseRequest) open;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) => open(request);
}

const _applicationData = <String, dynamic>{
  'encryptedValue': 'ordinary application data',
  'wide': 9007199254740992,
  'nested': [null, false],
};
const _usage = [
  {
    'model': 'model',
    'inputTokens': 1,
    'outputTokens': 2,
    'totalTokens': 3,
    'cacheWriteInputTokens': 1,
  },
];
Map<String, dynamic> _start(String id) => {
      'type': 'RUN_STARTED',
      'threadId': 't',
      'runId': id,
    };
Map<String, dynamic> _child(String id) => {
      'type': 'SUBAGENT_STARTED',
      'subagentRunId': id,
      'name': 'worker',
      'metadata': _applicationData,
    };
Map<String, dynamic> _childFinish(String id) => {
      'type': 'SUBAGENT_FINISHED',
      'subagentRunId': id,
      'metadata': _applicationData,
      'result': _applicationData,
    };
Map<String, dynamic> _finish(String id) => {
      'type': 'RUN_FINISHED',
      'threadId': 't',
      'runId': id,
      'metadata': _applicationData,
      'usage': _usage,
    };
List<int> _frames(List<Map<String, dynamic>> events) => utf8.encode(
      events.map((event) => 'data: ${jsonEncode(event)}\n\n').join(),
    );
http.StreamedResponse _response(Stream<List<int>> bytes) =>
    http.StreamedResponse(
      bytes,
      200,
      headers: {'content-type': 'text/event-stream'},
    );
Stream<BaseEvent> _run(
  AgUiClient client, {
  bool typed = true,
  CancelToken? token,
}) =>
    typed
        ? client.runAgentInput(
            'run',
            const RunAgentInput(
              threadId: 't',
              runId: 'requested',
              messages: [],
              tools: [],
              context: [],
            ),
            cancelToken: token,
          )
        : client.runAgent(
            'run',
            const SimpleRunAgentInput(
              threadId: 't',
              runId: 'requested',
              messages: [],
            ),
            cancelToken: token,
          );

void main() {
  for (final typed in [false, true]) {
    test(
        '${typed ? 'typed' : 'simple'} replay and children do not drain the requested response',
        () async {
      final source = StreamController<List<int>>();
      final timers = <Timer>[];
      var responseCancelled = false;
      source.onCancel = () {
        responseCancelled = true;
      };
      final client = AgUiClient(
        config: AgUiClientConfig(
          baseUrl: 'http://localhost',
          maxRetries: 0,
          connectionTimeout: const Duration(milliseconds: 60),
        ),
        httpClient: _Transport((request) async {
          source.add(
            _frames([
              _start('history-success'),
              _child('shared'),
              _childFinish('shared'),
              _finish('history-success'),
            ]),
          );
          return _response(source.stream);
        }),
      );
      void afterHistoricalOrChildTerminal(List<Map<String, dynamic>> next) {
        // Exceeds the configured drain bound. These terminals must not arm it.
        timers.add(
          Timer(const Duration(milliseconds: 130), () {
            expect(responseCancelled, isFalse);
            source.add(_frames(next));
          }),
        );
      }

      timers.add(
        Timer.periodic(const Duration(milliseconds: 5), (_) {
          source.add(utf8.encode(': heartbeat\n\n'));
        }),
      );
      try {
        final events = await _run(client, typed: typed)
            .map((event) {
              if (event is RunFinishedEvent &&
                  event.runId == 'history-success') {
                afterHistoricalOrChildTerminal([
                  _start('history-error'),
                  _child('shared'),
                  {
                    'type': 'RUN_ERROR',
                    'message': 'history failed',
                    'usage': _usage,
                  },
                ]);
              } else if (event is RunErrorEvent &&
                  event.message == 'history failed') {
                afterHistoricalOrChildTerminal([
                  _start('requested'),
                  _child('shared'),
                  {..._child('sibling'), 'parentSubagentRunId': 'shared'},
                  {
                    'type': 'SUBAGENT_ERROR',
                    'subagentRunId': 'sibling',
                    'message': 'child failed',
                  },
                ]);
              } else if (event is SubagentErrorEvent) {
                afterHistoricalOrChildTerminal([
                  {
                    ..._childFinish('shared'),
                    'outcome': {
                      'type': 'suspended',
                      'interruptIds': ['approval'],
                    },
                  },
                ]);
              } else if (event is SubagentFinishedEvent &&
                  event.outcome is SubagentFinishedSuspendedOutcome) {
                afterHistoricalOrChildTerminal([
                  {
                    'type': 'TEXT_MESSAGE_START',
                    'messageId': 'parent',
                    'role': 'assistant',
                  },
                  {
                    'type': 'TEXT_MESSAGE_CONTENT',
                    'messageId': 'parent',
                    'delta': 'parent continues',
                  },
                  {'type': 'TEXT_MESSAGE_END', 'messageId': 'parent'},
                  {
                    ..._finish('requested'),
                    'outcome': {
                      'type': 'interrupt',
                      'interrupts': [
                        {
                          'id': 'approval',
                          'reason': 'approval',
                          'subagentRunId': 'shared',
                          'metadata': _applicationData,
                        },
                      ],
                    },
                  },
                ]);
              } else if (event is RunFinishedEvent &&
                  event.runId == 'requested') {
                timers.add(
                  Timer(const Duration(milliseconds: 10), () {
                    source.add(
                      _frames([
                        {
                          'type': 'RUN_ERROR',
                          'message': 'late flush failed',
                          'usage': _usage,
                        }
                      ]),
                    );
                  }),
                );
              }
              return event;
            })
            .toList()
            .timeout(const Duration(seconds: 3));
        expect(responseCancelled, isTrue);
        expect(
          events.whereType<RunStartedEvent>().map((event) => event.runId),
          ['history-success', 'history-error', 'requested'],
        );
        expect(
          events
              .whereType<SubagentStartedEvent>()
              .where((event) => event.subagentRunId == 'shared'),
          hasLength(3),
        );
        expect(
          events.whereType<TextMessageContentEvent>().single.delta,
          'parent continues',
        );
        expect(
          events.whereType<RunErrorEvent>().map((event) => event.message),
          ['history failed', 'late flush failed'],
        );
        final terminal = events.whereType<RunFinishedEvent>().last;
        expect(terminal.runId, 'requested');
        expect(terminal.metadata, _applicationData);
        expect(terminal.usage!.single.cacheWriteInputTokens, 1);
        final outcome = terminal.outcome! as RunFinishedInterruptOutcome;
        expect(outcome.interrupts.single.subagentRunId, 'shared');
        expect(outcome.interrupts.single.metadata, _applicationData);
        final child = events.whereType<SubagentFinishedEvent>().last;
        expect(child.result, _applicationData);
        expect(child.metadata, _applicationData);
      } finally {
        for (final timer in timers) {
          timer.cancel();
        }
        await client.close();
        await source.close();
      }
    });
  }

  for (final openChild in [false, true]) {
    test('combined client rejects a repeated active start, child=$openChild',
        () async {
      final events = <BaseEvent>[];
      final errors = <Object>[];
      final done = Completer<void>();
      final client = AgUiClient(
        config: AgUiClientConfig(baseUrl: 'http://localhost', maxRetries: 0),
        httpClient: _Transport(
          (request) async => _response(
            Stream.value(
              _frames([
                _start('history'),
                if (openChild) _child('shared'),
                _start('requested'),
                _finish('requested'),
              ]),
            ),
          ),
        ),
      );
      try {
        _run(client)
            .listen(events.add, onError: errors.add, onDone: done.complete);
        await done.future.timeout(const Duration(seconds: 2));
        expect(errors, hasLength(1));
        expect(errors.single, isA<ValidationError>());
        expect(events.whereType<RunStartedEvent>().single.runId, 'history');
        expect(events.whereType<RunFinishedEvent>(), isEmpty);
      } finally {
        await client.close();
      }
    });
  }

  test(
      'combined request cancellation remains responsive during terminal draining',
      () async {
    final source = StreamController<List<int>>();
    final token = CancelToken();
    final client = AgUiClient(
      config: AgUiClientConfig(
        baseUrl: 'http://localhost',
        connectionTimeout: const Duration(seconds: 30),
      ),
      httpClient: _Transport((request) async {
        source.add(
          _frames([
            _start('requested'),
            _child('shared'),
            _childFinish('shared'),
            _finish('requested'),
          ]),
        );
        return _response(source.stream);
      }),
    );
    try {
      final outcome = expectLater(
        _run(client, token: token).map((event) {
          if (event is RunFinishedEvent) {
            token.cancel();
          }
          return event;
        }).toList(),
        throwsA(isA<CancellationError>()),
      );
      await outcome.timeout(const Duration(seconds: 2));
    } finally {
      await client.close();
      await source.close();
    }
  });

  test('combined malformed known outcome is fatal after child completion',
      () async {
    final events = <BaseEvent>[];
    final errors = <Object>[];
    final done = Completer<void>();
    final client = AgUiClient(
      config: AgUiClientConfig(baseUrl: 'http://localhost', maxRetries: 0),
      httpClient: _Transport(
        (request) async => _response(
          Stream.value(
            _frames([
              _start('requested'),
              _child('shared'),
              _childFinish('shared'),
              {
                ..._finish('requested'),
                'outcome': {'type': 'interrupt', 'interrupts': true},
                'rawEvent': {'secret': 'private-malformed-outcome'},
              },
              _finish('requested'),
            ]),
          ),
        ),
      ),
    );
    try {
      _run(client)
          .listen(events.add, onError: errors.add, onDone: done.complete);
      await done.future.timeout(const Duration(seconds: 2));
      expect(errors, hasLength(1));
      final error = errors.single as DecodingError;
      expect(error.actualValue, isNull);
      expect(error.toString(), isNot(contains('private-malformed-outcome')));
      expect(events.whereType<SubagentFinishedEvent>(), hasLength(1));
      expect(events.whereType<RunFinishedEvent>(), isEmpty);
    } finally {
      await client.close();
    }
  });
}
