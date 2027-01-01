import 'dart:async';
import 'dart:convert';

import 'package:ag_ui/ag_ui.dart';
import 'package:http/http.dart' as http;
import 'package:test/test.dart';

class _Transport extends http.BaseClient {
  _Transport(this.handler);
  final Future<http.StreamedResponse> Function(http.BaseRequest) handler;
  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) =>
      handler(request);
}

class _TranslatedEncoder extends Encoder {
  const _TranslatedEncoder();
  @override
  Map<String, dynamic> encodeRunAgentInput(SimpleRunAgentInput input) => {
        ...super.encodeRunAgentInput(input),
        'runId': 'wire-id',
        'forwardedProps': {'encoded': true},
      };
  @override
  Map<String, dynamic> encodeCanonicalRunAgentInput(RunAgentInput input) => {
        ...super.encodeCanonicalRunAgentInput(input),
        'runId': 'wire-id',
        'forwardedProps': {'encoded': true},
      };
}

List<int> _frames(List<Map<String, dynamic>> events) =>
    utf8.encode(events.map((event) => 'data: ${jsonEncode(event)}\n\n').join());
Map<String, dynamic> _start(String id) =>
    {'type': 'RUN_STARTED', 'threadId': 't', 'runId': id};
Map<String, dynamic> _finish(String id) =>
    {'type': 'RUN_FINISHED', 'threadId': 't', 'runId': id};
Map<String, dynamic> _error() =>
    {'type': 'RUN_ERROR', 'message': 'flush failed'};
http.StreamedResponse _response(Stream<List<int>> stream) =>
    http.StreamedResponse(
      stream,
      200,
      headers: {'content-type': 'text/event-stream'},
    );
AgUiClientConfig _config() => AgUiClientConfig(
      baseUrl: 'http://localhost:8000',
      connectionTimeout: const Duration(milliseconds: 40),
    );
Stream<BaseEvent> _run(
  AgUiClient client,
  bool canonical, {
  String? id = 'requested',
  CancelToken? token,
}) =>
    canonical
        ? client.runAgentInput(
            'run',
            RunAgentInput(
              threadId: 't',
              runId: id!,
              messages: const [],
              tools: const [],
              context: const [],
            ),
            cancelToken: token,
          )
        : client.runAgent(
            'run',
            SimpleRunAgentInput(threadId: 't', runId: id),
            cancelToken: token,
          );

void main() {
  test(
      'version declarations round-trip independently on a producer event and its input',
      () {
    for (final eventVersion in [null, '1.1']) {
      for (final inputVersion in [null, '1.0']) {
        final input = {
          'threadId': 't',
          'runId': 'requested',
          'messages': <Object?>[],
          'tools': <Object?>[],
          'context': <Object?>[],
          if (inputVersion != null) 'protocolVersion': inputVersion,
        };
        final wire = {
          ..._start('requested'),
          'input': input,
          if (eventVersion != null) 'protocolVersion': eventVersion,
        };
        final event = RunStartedEvent.fromJson(wire);
        expect(event.copyWith().toJson(), wire);
        expect(event.input!.copyWith().toJson(), input);
        expect(
          event.copyWith(protocolVersion: null).toJson(),
          isNot(contains('protocolVersion')),
        );
        expect(
          event.input!.copyWith(protocolVersion: null).toJson(),
          isNot(contains('protocolVersion')),
        );
      }
    }
  });

  for (final canonical in [false, true]) {
    for (final legacy in [false, true]) {
      test(
          'canonical=$canonical legacy=$legacy declares the version on the HTTP request',
          () async {
        final config = _config();
        final client = AgUiClient(
          config:
              legacy ? config.copyWith(declareProtocolVersion: false) : config,
          httpClient: _Transport((request) async {
            final body = jsonDecode((request as http.Request).body)
                as Map<String, dynamic>;
            if (legacy) {
              expect(body, isNot(contains('protocolVersion')));
            } else {
              expect(body['protocolVersion'], '1.0');
            }
            final events = [_start('requested'), _finish('requested')];
            return _response(Stream.value(_frames(events)));
          }),
        );
        addTearDown(client.close);
        await _run(client, canonical).drain<void>();
      });
    }
    for (final historicalError in [false, true]) {
      test(
          '${canonical ? 'typed' : 'simple'} request reads past historical ${historicalError ? 'error' : 'success'}',
          () async {
        final source = StreamController<List<int>>();
        Timer? producer;
        final client = AgUiClient(
          config: _config(),
          httpClient: _Transport((request) async {
            source.add(
              _frames([
                _start('history'),
                if (historicalError) _error() else _finish('history'),
              ]),
            );
            producer = Timer(
              const Duration(milliseconds: 80),
              () => source.add(
                _frames([
                  _start('requested'),
                  {
                    ..._finish('requested'),
                    'outcome': {
                      'type': 'interrupt',
                      'interrupts': [
                        {'id': 'approval', 'reason': 'approval'},
                      ],
                    },
                  },
                ]),
              ),
            );
            return _response(source.stream);
          }),
        );
        try {
          final events = await _run(client, canonical)
              .toList()
              .timeout(const Duration(seconds: 2));
          expect(events, hasLength(4));
          final terminal = events.last as RunFinishedEvent;
          expect(terminal.runId, 'requested');
          expect(
            (terminal.outcome! as RunFinishedInterruptOutcome)
                .interrupts
                .single
                .id,
            'approval',
          );
        } finally {
          producer?.cancel();
          await client.close();
          await source.close();
        }
      });
    }

    test(
        '${canonical ? 'typed' : 'simple'} handled malformed outcome ends delivery and releases ID',
        () async {
      final source = StreamController<List<int>>();
      final cancelled = Completer<void>();
      source.onCancel = cancelled.complete;
      var requests = 0;
      final client = AgUiClient(
        config: _config(),
        httpClient: _Transport((request) async {
          requests++;
          if (requests != 1) {
            return _response(
              Stream.value(
                _frames([
                  {
                    ..._finish('requested'),
                    'outcome': {'type': 'future'},
                  },
                ]),
              ),
            );
          }
          source.add(
            _frames([
              {
                ..._finish('requested'),
                'result': {'encryptedValue': 'private-result'},
                'outcome': {'type': 'interrupt', 'interrupts': true},
              },
              {'type': 'CUSTOM', 'name': 'must-not-arrive', 'value': true},
              _finish('requested'),
            ]),
          );
          return _response(source.stream);
        }),
      );
      final seen = <BaseEvent>[];
      final errors = <Object>[];
      final done = Completer<void>();
      try {
        _run(client, canonical)
            .listen(seen.add, onError: errors.add, onDone: done.complete);
        await done.future.timeout(const Duration(seconds: 2));
        expect(errors, hasLength(1));
        expect(
          errors.single,
          isA<DecodingError>()
              .having((error) => error.field, 'field', 'outcome.interrupts'),
        );
        expect(errors.single.toString(), isNot(contains('private-result')));
        expect(seen, isEmpty);
        await cancelled.future.timeout(const Duration(seconds: 2));
        final next = await _run(client, canonical)
            .toList()
            .timeout(const Duration(seconds: 2));
        expect((next.single as RunFinishedEvent).outcome, isNull);
      } finally {
        await client.close();
        await source.close();
      }
    });

    test(
        '${canonical ? 'typed' : 'simple'} translated wire ID and local cancellation ID remain distinct',
        () async {
      final source = StreamController<List<int>>();
      final started = Completer<void>();
      Map<String, dynamic>? body;
      final client = AgUiClient(
        config: _config(),
        encoder: const _TranslatedEncoder(),
        httpClient: _Transport((request) async {
          body = jsonDecode((request as http.Request).body)
              as Map<String, dynamic>;
          source.add(
            _frames([
              _start(body!['runId'] as String),
              _finish(body!['runId'] as String),
            ]),
          );
          return _response(source.stream);
        }),
      );
      try {
        final events = await _run(client, canonical)
            .toList()
            .timeout(const Duration(seconds: 2));
        expect(body!['runId'], 'wire-id');
        expect(body!['forwardedProps'], {'encoded': true});
        expect((events.last as RunFinishedEvent).runId, 'wire-id');
      } finally {
        await client.close();
        await source.close();
      }
      // A separate active request proves cancelRun still uses the caller's ID.
      final active = StreamController<List<int>>();
      final second = AgUiClient(
        config: _config(),
        encoder: const _TranslatedEncoder(),
        httpClient: _Transport((request) async {
          active.add(_frames([_start('wire-id')]));
          return _response(active.stream);
        }),
      );
      final outcome = expectLater(
        _run(second, canonical).map((event) {
          if (!started.isCompleted) {
            started.complete();
          }
          return event;
        }).toList(),
        throwsA(isA<CancellationError>()),
      );
      try {
        await started.future.timeout(const Duration(seconds: 2));
        await second.cancelRun('requested');
        await outcome;
      } finally {
        await second.close();
        await active.close();
      }
    });
  }

  for (final delayed in [false, true]) {
    test(
        'late requested RUN_ERROR is delivered ${delayed ? 'in a later frame' : 'in the same byte chunk'}',
        () async {
      final source = StreamController<List<int>>();
      Timer? producer;
      final client = AgUiClient(
        config: delayed
            ? AgUiClientConfig(
                baseUrl: 'http://localhost:8000',
                connectionTimeout: const Duration(milliseconds: 300),
              )
            : _config(),
        httpClient: _Transport((request) async {
          source.add(
            _frames([
              _start('requested'),
              _finish('requested'),
              if (!delayed) _error(),
            ]),
          );
          return _response(source.stream);
        }),
      );
      try {
        final events = await _run(client, true)
            .map((event) {
              if (event is RunFinishedEvent && delayed) {
                producer = Timer(
                  const Duration(milliseconds: 150),
                  () => source.add(_frames([_error()])),
                );
              }
              return event;
            })
            .toList()
            .timeout(const Duration(seconds: 2));
        expect(
          events.map((event) => event.type),
          ['RUN_STARTED', 'RUN_FINISHED', 'RUN_ERROR'],
        );
      } finally {
        producer?.cancel();
        await client.close();
        await source.close();
      }
    });
  }

  test('initial unassociated error can precede the requested run', () async {
    final source = StreamController<List<int>>();
    Timer? producer;
    final client = AgUiClient(
      config: _config(),
      httpClient: _Transport((request) async {
        source.add(_frames([_error()]));
        producer = Timer(
          const Duration(milliseconds: 80),
          () =>
              source.add(_frames([_start('requested'), _finish('requested')])),
        );
        return _response(source.stream);
      }),
    );
    try {
      final events =
          await _run(client, true).toList().timeout(const Duration(seconds: 2));
      expect(
        events.map((event) => event.type),
        ['RUN_ERROR', 'RUN_STARTED', 'RUN_FINISHED'],
      );
    } finally {
      producer?.cancel();
      await client.close();
      await source.close();
    }
  });

  test('heartbeats cannot extend the absolute requested-terminal drain limit',
      () async {
    final source = StreamController<List<int>>();
    Timer? heartbeats;
    final client = AgUiClient(
      config: _config(),
      httpClient: _Transport((request) async {
        source.add(_frames([_start('requested'), _finish('requested')]));
        heartbeats = Timer.periodic(
          const Duration(milliseconds: 1),
          (_) => source.add(utf8.encode(': heartbeat\n\n')),
        );
        return _response(source.stream);
      }),
    );
    try {
      final events =
          await _run(client, true).toList().timeout(const Duration(seconds: 1));
      expect(events, hasLength(2));
    } finally {
      heartbeats?.cancel();
      await client.close();
      await source.close();
    }
  });

  test(
      'cancellation remains responsive while the requested terminal is drained',
      () async {
    final source = StreamController<List<int>>();
    final cancelled = Completer<void>();
    source.onCancel = cancelled.complete;
    final token = CancelToken();
    final client = AgUiClient(
      config: AgUiClientConfig(
        baseUrl: 'http://localhost:8000',
        connectionTimeout: const Duration(seconds: 30),
      ),
      httpClient: _Transport((request) async {
        source.add(_frames([_start('requested'), _finish('requested')]));
        return _response(source.stream);
      }),
    );
    try {
      final events = _run(client, true, token: token).map((event) {
        if (event is RunFinishedEvent) {
          token.cancel();
        }
        return event;
      }).toList();
      await expectLater(
        events.timeout(const Duration(seconds: 1)),
        throwsA(isA<CancellationError>()),
      );
      await cancelled.future.timeout(const Duration(seconds: 1));
    } finally {
      await client.close();
      await source.close();
    }
  });

  test(
      'conforming EOF completes without waiting for the configured drain limit',
      () async {
    final client = AgUiClient(
      config: AgUiClientConfig(baseUrl: 'http://localhost:8000'),
      httpClient: _Transport(
        (request) async => _response(
          Stream.value(
            _frames([_start('requested'), _finish('requested')]),
          ),
        ),
      ),
    );
    try {
      expect(
        await _run(client, true).toList().timeout(const Duration(seconds: 1)),
        hasLength(2),
      );
    } finally {
      await client.close();
    }
  });

  test(
      'omitted simple run ID is generated on the wire and correlated with its terminal',
      () async {
    final source = StreamController<List<int>>();
    Map<String, dynamic>? body;
    final client = AgUiClient(
      config: _config(),
      httpClient: _Transport((request) async {
        body =
            jsonDecode((request as http.Request).body) as Map<String, dynamic>;
        final id = body!['runId'] as String? ?? 'peer-generated';
        source.add(_frames([_start(id), _finish(id)]));
        return _response(source.stream);
      }),
    );
    try {
      final events = await _run(client, false, id: null)
          .toList()
          .timeout(const Duration(seconds: 2));
      expect(
        body!['runId'],
        isA<String>().having((value) => value.isNotEmpty, 'nonempty', isTrue),
      );
      expect((events.last as RunFinishedEvent).runId, body!['runId']);
    } finally {
      await client.close();
      await source.close();
    }
  });
}
