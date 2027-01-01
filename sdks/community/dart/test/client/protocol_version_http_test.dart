@TestOn('vm')
library;

import 'dart:convert';
import 'dart:io';

import 'package:ag_ui/ag_ui.dart';
import 'package:test/test.dart';

List<Map<String, dynamic>> _fixture(String name) {
  final file = File('../../../spec/1.0/conformance/streams/$name.json');
  final document = jsonDecode(file.readAsStringSync()) as Map<String, dynamic>;
  return (document['stream'] as List<dynamic>).cast<Map<String, dynamic>>();
}

Future<RunStartedEvent> _exchange(
  List<Map<String, dynamic>> frames, {
  required bool canonical,
  bool declare = true,
}) async {
  final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
  addTearDown(() => server.close(force: true));
  late final Map<String, dynamic> body;
  final subscription = server.listen((request) async {
    body = jsonDecode(await utf8.decoder.bind(request).join())
        as Map<String, dynamic>;
    request.response.headers.contentType = ContentType('text', 'event-stream');
    for (final frame in frames) {
      request.response.write('data: ${jsonEncode(frame)}\n\n');
    }
    await request.response.close();
  });
  addTearDown(subscription.cancel);

  final config = AgUiClientConfig(
    baseUrl: 'http://${server.address.address}:${server.port}',
    maxRetries: 0,
  );
  final client = AgUiClient(
    config: declare ? config : config.copyWith(declareProtocolVersion: false),
  );
  addTearDown(client.close);
  final threadId = frames.first['threadId'] as String;
  final runId = frames.first['runId'] as String;
  final stream = canonical
      ? client.runAgentInput(
          'run',
          RunAgentInput(
            threadId: threadId,
            runId: runId,
            // A caller-supplied version must not override the client policy.
            protocolVersion: '0.0.57',
            messages: const [],
            tools: const [],
            context: const [],
          ),
        )
      : client.runAgent(
          'run',
          SimpleRunAgentInput(threadId: threadId, runId: runId),
        );
  final events = await stream.toList().timeout(const Duration(seconds: 5));
  if (declare) {
    expect(body['protocolVersion'], '1.0');
  } else {
    expect(body, isNot(contains('protocolVersion')));
  }
  final start = events.first as RunStartedEvent;
  expect(start.toJson(), frames.first);
  expect(events.last, isA<RunFinishedEvent>());
  return start;
}

void main() {
  for (final canonical in [false, true]) {
    group(canonical ? 'runAgentInput' : 'runAgent', () {
      test('preserves the current peer declaration', () async {
        final start = await _exchange(
          _fixture('current-peer-declares-protocol-version'),
          canonical: canonical,
        );
        expect(start.protocolVersion, '1.0');
      });

      test('omits the version in both directions for a legacy peer', () async {
        final start = await _exchange(
          _fixture('era-pinned-peer-omits-protocol-version'),
          canonical: canonical,
          declare: false,
        );
        expect(start.protocolVersion, isNull);
        expect(start.toJson(), isNot(contains('protocolVersion')));
      });

      test('keeps producer and input versions independent of the request',
          () async {
        final frames = _fixture('current-peer-declares-protocol-version');
        frames.first['protocolVersion'] = '1.1';
        frames.first['input'] = {
          'threadId': frames.first['threadId'],
          'runId': frames.first['runId'],
          'protocolVersion': '1.0',
          'messages': <Object>[],
          'tools': <Object>[],
          'context': <Object>[],
        };
        for (final declare in [true, false]) {
          final start = await _exchange(
            frames,
            canonical: canonical,
            declare: declare,
          );
          expect(start.protocolVersion, '1.1');
          expect(start.input?.protocolVersion, '1.0');
        }
      });
    });
  }
}
