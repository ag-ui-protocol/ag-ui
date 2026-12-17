import 'dart:convert';
import 'dart:io';

import 'package:ag_ui/ag_ui.dart';

void _check(bool condition, String message) {
  if (!condition) {
    throw StateError(message);
  }
}

bool _jsonEquals(Object? actual, Object? expected) {
  if (actual is Map && expected is Map) {
    return actual.length == expected.length &&
        expected.keys.every(
          (key) =>
              actual.containsKey(key) &&
              _jsonEquals(actual[key], expected[key]),
        );
  }
  if (actual is List && expected is List) {
    return actual.length == expected.length &&
        List.generate(actual.length, (index) => index)
            .every((index) => _jsonEquals(actual[index], expected[index]));
  }
  return actual == expected;
}

Future<void> main() async {
  const threadId = 'minimum-thread';
  const runId = 'minimum-run';
  const text = 'hello €';
  final frames = <Map<String, dynamic>>[
    {'type': 'RUN_STARTED', 'threadId': threadId, 'runId': runId},
    {'type': 'TEXT_MESSAGE_START', 'messageId': 'reply', 'role': 'assistant'},
    {'type': 'TEXT_MESSAGE_CONTENT', 'messageId': 'reply', 'delta': text},
    {'type': 'TEXT_MESSAGE_END', 'messageId': 'reply'},
    {
      'type': 'RUN_FINISHED',
      'threadId': threadId,
      'runId': runId,
      'result': {'ok': true},
      'outcome': {'type': 'success'},
      'usage': [
        {'inputTokens': 1, 'outputTokens': 2, 'totalTokens': 3},
      ],
    },
  ];
  final bytes = utf8.encode(
    frames.map((frame) => 'data: ${jsonEncode(frame)}\n\n').join(),
  );
  // Split a multi-byte character across writes to exercise streaming UTF-8.
  final split = bytes.indexOf(0xe2) + 1;
  _check(split > 0, 'Expected a multi-byte character in the response');

  final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
  Map<String, dynamic>? received;
  Object? serverError;
  final subscription = server.listen((request) async {
    try {
      _check(request.method == 'POST', 'Expected a POST request');
      _check(request.uri.path == '/minimum', 'Unexpected endpoint');
      received = jsonDecode(await utf8.decoder.bind(request).join())
          as Map<String, dynamic>;
      request.response.headers.contentType =
          ContentType('text', 'event-stream', charset: 'utf-8');
      request.response.bufferOutput = false;
      request.response.add(bytes.sublist(0, split));
      await request.response.flush();
      request.response.add(bytes.sublist(split));
      await request.response.close();
    } on Object catch (error) {
      serverError = error;
      request.response.statusCode = HttpStatus.internalServerError;
      await request.response.close();
    }
  });
  final client = AgUiClient(
    config: AgUiClientConfig(
      baseUrl: 'http://${server.address.address}:${server.port}',
      maxRetries: 0,
      connectionTimeout: const Duration(seconds: 5),
    ),
  );
  try {
    final input = RunAgentInput(
      threadId: threadId,
      runId: runId,
      messages: [UserMessage(id: 'caller-message', content: 'hello')],
      tools: const [],
      context: const [],
      state: const {
        'nested': [true, null],
      },
      forwardedProps: const {'consumer': 'minimum-sdk'},
    );
    final events = await client
        .runAgentInput('minimum', input)
        .toList()
        .timeout(const Duration(seconds: 10));
    _check(serverError == null, 'The local server failed: $serverError');
    _check(
      _jsonEquals(received, {...input.toJson(), 'protocolVersion': '1.0'}),
      'The canonical request changed in transit',
    );
    _check(events.length == frames.length, 'Unexpected event count');
    _check(events.first is RunStartedEvent, 'Missing typed run start');
    _check(
      _jsonEquals(events.first.toJson(), frames.first),
      'The legacy run start changed in transit',
    );
    _check(events[2] is TextMessageContentEvent, 'Missing typed text content');
    _check(
      (events[2] as TextMessageContentEvent).delta == text,
      'Streaming UTF-8 text changed',
    );
    final finished = events.last as RunFinishedEvent;
    _check(
      finished.runId == runId && finished.threadId == threadId,
      'The terminal lost the request identifiers',
    );
    _check(
      finished.outcome is RunFinishedSuccessOutcome,
      'The terminal lost its typed outcome',
    );
    _check(
      finished.usage?.single.totalTokens == 3,
      'The terminal lost its token usage',
    );
    _check(
      _jsonEquals(finished.result, {'ok': true}),
      'The terminal lost its result',
    );
    _check(
      _jsonEquals(finished.toJson(), frames.last),
      'The terminal wire representation changed',
    );
  } finally {
    await client.close();
    await subscription.cancel();
    await server.close(force: true);
  }
  stdout.writeln('Public package consumer passed on Dart ${Platform.version}');
}
