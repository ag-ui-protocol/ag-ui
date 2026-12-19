import 'dart:async';
import 'dart:convert';

import 'package:ag_ui/ag_ui.dart';
import 'package:http/http.dart' as http;
import 'package:test/test.dart';

class _StreamingClient extends http.BaseClient {
  _StreamingClient(this.handler);
  final Future<http.StreamedResponse> Function(http.BaseRequest) handler;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) =>
      handler(request);
}

void main() {
  for (final canonical in [false, true]) {
    test(
        '${canonical ? 'typed' : 'simple'} cancellation stops events buffered in one response chunk',
        () async {
      final token = CancelToken();
      final transport = _StreamingClient((request) async {
        return http.StreamedResponse(
          Stream.value(
            utf8.encode(
              'data: {"type":"RUN_STARTED","threadId":"t","runId":"r"}\n\n'
              'data: {"type":"CUSTOM","name":"late","value":true}\n\n',
            ),
          ),
          200,
          headers: {'content-type': 'text/event-stream'},
        );
      });
      final client = AgUiClient(
        config: AgUiClientConfig(baseUrl: 'http://localhost:8000'),
        httpClient: transport,
      );
      final seen = <BaseEvent>[];
      try {
        final stream = canonical
            ? client.runAgentInput(
                'run',
                const RunAgentInput(
                  threadId: 't',
                  runId: 'r',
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
                  runId: 'r',
                ),
                cancelToken: token,
              );
        final result = stream.map((event) {
          seen.add(event);
          token.cancel();
          return event;
        }).toList();
        await expectLater(
          result.timeout(const Duration(seconds: 2)),
          throwsA(isA<CancellationError>()),
        );
        expect(seen, hasLength(1));
      } finally {
        await client.close();
      }
    });
    for (final cancelById in [false, true]) {
      test(
          '${canonical ? 'typed' : 'simple'} request supports ${cancelById ? 'cancelRun' : 'token cancellation'} after headers',
          () async {
        final source = StreamController<List<int>>();
        final byteStreamCancelled = Completer<void>();
        source.onCancel = byteStreamCancelled.complete;
        var requests = 0;
        final transport = _StreamingClient((request) async {
          requests++;
          if (requests == 1) {
            source.add(
              utf8.encode(
                'data: {"type":"RUN_STARTED","threadId":"t","runId":"r"}\n\n',
              ),
            );
            return http.StreamedResponse(
              source.stream,
              200,
              headers: {'content-type': 'text/event-stream'},
            );
          }
          return http.StreamedResponse(
            Stream.value(
              utf8.encode(
                'data: {"type":"RUN_FINISHED","threadId":"t","runId":"r"}\n\n',
              ),
            ),
            200,
            headers: {'content-type': 'text/event-stream'},
          );
        });
        final client = AgUiClient(
          config: AgUiClientConfig(baseUrl: 'http://localhost:8000'),
          httpClient: transport,
        );
        final token = CancelToken();
        final seen = <BaseEvent>[];
        final first = Completer<void>();
        try {
          final stream = canonical
              ? client.runAgentInput(
                  'run',
                  const RunAgentInput(
                    threadId: 't',
                    runId: 'r',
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
                    runId: 'r',
                  ),
                  cancelToken: token,
                );
          final future = stream.map((event) {
            seen.add(event);
            if (!first.isCompleted) {
              first.complete();
            }
            return event;
          }).toList();
          await first.future.timeout(const Duration(seconds: 2));
          final result = expectLater(
            future.timeout(const Duration(seconds: 2)),
            throwsA(isA<CancellationError>()),
          );
          if (cancelById) {
            await client.cancelRun('r');
          } else {
            token.cancel();
          }
          source.add(
            utf8.encode(
              'data: {"type":"CUSTOM","name":"late","value":true}\n\n',
            ),
          );
          await result;
          await byteStreamCancelled.future.timeout(const Duration(seconds: 2));
          expect(seen, hasLength(1));
          // Cancellation releases the ID without closing the shared HTTP client.
          final next = await client
              .runAgent(
                'run',
                const SimpleRunAgentInput(
                  threadId: 't',
                  runId: 'r',
                ),
              )
              .toList()
              .timeout(const Duration(seconds: 2));
          expect(next.single, isA<RunFinishedEvent>());
          expect(requests, 2);
        } finally {
          await source.close();
          await client.close();
        }
      });
    }
  }
}
