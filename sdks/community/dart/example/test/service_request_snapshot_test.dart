import 'dart:convert';

import 'package:ag_ui/ag_ui.dart';
import 'package:ag_ui_example/services/ag_ui_service.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

class _ThrowingCloseClient extends MockClient {
  _ThrowingCloseClient() : super((_) async => http.Response('', 200));

  @override
  void close() => throw StateError('Close failed');
}

void main() {
  test('run snapshots nested request values before subscription', () async {
    final requests = <http.Request>[];
    final service = AgUiService(
      httpClient: MockClient((request) async {
        requests.add(request);
        return http.Response('', 200);
      }),
    );
    addTearDown(service.close);
    final parts = <InputContent>[const TextInputContent('original')];
    final messages = <Message>[
      UserMessage.multimodal(id: 'user', parts: parts),
    ];
    final properties = <String, dynamic>{
      'value': <String, dynamic>{'type': 'string'},
    };
    final tools = <Tool>[
      Tool(
        name: 'lookup',
        description: 'Lookup',
        parameters: {'type': 'object', 'properties': properties},
      ),
    ];
    final state = <String, dynamic>{
      'nested': <String, dynamic>{'value': 1},
    };
    final stream = service.run(
      'agentic_chat',
      threadId: 'thread',
      messages: messages,
      tools: tools,
      state: state,
    );
    parts.add(const TextInputContent('late'));
    messages.add(UserMessage(id: 'late', content: 'late'));
    properties.clear();
    tools.clear();
    (state['nested'] as Map<String, dynamic>)['value'] = 2;
    await stream.drain<void>();

    final payload = jsonDecode(requests.single.body) as Map<String, dynamic>;
    expect(payload['messages'], hasLength(1));
    expect((payload['messages'] as List).single['content'], hasLength(1));
    expect(payload['tools'], hasLength(1));
    expect((payload['tools'] as List).single['parameters']['properties'], {
      'value': {'type': 'string'},
    });
    expect(payload['state'], {
      'nested': {'value': 1},
    });
  });

  test('normalizes base URL and merges encoded query parameters', () async {
    late Uri requested;
    final service = AgUiService(
      baseUrl: ' http://localhost:8080/root/// ',
      httpClient: MockClient((request) async {
        requested = request.url;
        return http.Response('', 200);
      }),
    );
    addTearDown(service.close);
    await service
        .run(
          '/agentic_chat?existing=yes&approval=old',
          threadId: 'thread',
          messages: const [],
          extraQuery: {'approval': 'off & later', 'a&b': 'c=d'},
        )
        .drain<void>();
    expect(service.baseUrl, 'http://localhost:8080/root');
    expect(requested.path, '/root/agentic_chat');
    expect(requested.queryParameters, {
      'existing': 'yes',
      'approval': 'off & later',
      'a&b': 'c=d',
    });
  });

  test('rejects invalid configuration before sending requests', () async {
    for (final baseUrl in [
      '',
      'ftp://localhost',
      'not a url',
      'http://host/?q=x',
      'http://host/#fragment',
      'http://host/?',
      'http://host/#',
      'http://:8080',
    ]) {
      expect(() => AgUiService(baseUrl: baseUrl), throwsArgumentError);
    }
    var sends = 0;
    final service = AgUiService(
      httpClient: MockClient((_) async {
        sends++;
        return http.Response('', 200);
      }),
    );
    addTearDown(service.close);
    for (final endpoint in [
      '',
      'http://elsewhere/path',
      'https://elsewhere/path#fragment',
      'https://elsewhere/path#',
      '?query=only',
      '#fragment',
    ]) {
      expect(
        () => service.run(endpoint, threadId: 'thread', messages: const []),
        throwsArgumentError,
      );
    }
    expect(sends, 0);
    await service
        .run('agentic_chat', threadId: 'thread', messages: const [])
        .drain<void>();
    expect(sends, 1);
  });

  test(
    'preserves repeated query values unless explicitly overridden',
    () async {
      late Uri requested;
      final service = AgUiService(
        httpClient: MockClient((request) async {
          requested = request.url;
          return http.Response('', 200);
        }),
      );
      addTearDown(service.close);
      await service
          .run(
            'agentic_chat?tag=a%26b&tag=c%3Dd&approval=old&approval=older',
            threadId: 'thread',
            messages: const [],
            extraQuery: {'approval': 'off'},
          )
          .drain<void>();
      expect(requested.queryParametersAll, {
        'tag': ['a&b', 'c=d'],
        'approval': ['off'],
      });
    },
  );

  test(
    'invalid snapshots fail synchronously and do not reserve a run',
    () async {
      var sends = 0;
      final service = AgUiService(
        httpClient: MockClient((_) async {
          sends++;
          return http.Response('', 200);
        }),
      );
      addTearDown(service.close);
      expect(
        () => service.run(
          'agentic_chat',
          threadId: 'thread',
          messages: const [],
          state: {'bad': Object()},
        ),
        throwsA(isA<JsonUnsupportedObjectError>()),
      );
      expect(sends, 0);
      await service
          .run('agentic_chat', threadId: 'thread', messages: const [])
          .drain<void>();
      expect(sends, 1);
    },
  );
  test('status stream closes when HTTP client close fails', () async {
    final service = AgUiService(httpClient: _ThrowingCloseClient());
    var statusClosed = false;
    final statuses = service.connectionStatus.listen(
      (_) {},
      onDone: () => statusClosed = true,
    );
    await expectLater(service.close(), throwsStateError);
    await pumpEventQueue();
    expect(statusClosed, isTrue);
    await statuses.cancel();
  });
}
