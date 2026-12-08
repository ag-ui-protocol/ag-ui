import 'dart:async';
import 'dart:convert';

import 'package:ag_ui/ag_ui.dart';
import 'package:http/http.dart' as http;

class ChunkHttpClient extends http.BaseClient {
  ChunkHttpClient(this.frames, {this.batch = false, this.fail = false});
  final List<Map<String, dynamic>> frames;
  final bool batch;
  final bool fail;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async =>
      http.StreamedResponse(
        body(request),
        200,
        headers: {'content-type': 'text/event-stream'},
      );

  Stream<List<int>> body(http.BaseRequest request) async* {
    final runId = request is http.Request
        ? (jsonDecode(request.body) as Map<String, dynamic>)['runId']
        : null;
    for (final frame in batch ? <Object>[frames] : frames) {
      final encoded = jsonEncode(frame);
      final wire = runId == null
          ? encoded
          : encoded.replaceAll('"runId":"r"', '"runId":"$runId"');
      yield utf8.encode('data: $wire\n\n');
    }
    if (fail) {
      throw StateError('transport failed');
    }
  }
}

Future<({List<BaseEvent> events, List<Object> errors})> consumeChunks(
  List<Map<String, dynamic>> frames, {
  bool batch = false,
  bool fail = false,
  String runId = 'r',
  AgUiClient? client,
  CancelToken? cancelToken,
  void Function(BaseEvent)? onEvent,
}) async {
  final owned = client == null;
  client ??= AgUiClient(
    config: AgUiClientConfig(baseUrl: 'http://localhost', maxRetries: 0),
    httpClient: ChunkHttpClient(frames, batch: batch, fail: fail),
  );
  try {
    final events = <BaseEvent>[];
    final errors = <Object>[];
    final done = Completer<void>();
    client
        .runAgent(
      'chunks',
      SimpleRunAgentInput(threadId: 't', runId: runId, messages: const []),
      cancelToken: cancelToken,
    )
        .listen(
      (event) {
        events.add(event);
        onEvent?.call(event);
      },
      onError: errors.add,
      onDone: done.complete,
    );
    await done.future.timeout(const Duration(seconds: 5));
    return (events: events, errors: errors);
  } finally {
    if (owned) {
      await client.close();
    }
  }
}
