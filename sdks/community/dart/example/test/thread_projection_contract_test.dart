import 'dart:convert';

import 'package:ag_ui_example/models/chat_message.dart';
import 'package:ag_ui_example/models/endpoint_config.dart';
import 'package:ag_ui_example/pages/chat_page.dart';
import 'package:ag_ui_example/pages/multimodal_chat_page.dart';
import 'package:ag_ui_example/services/ag_ui_service.dart';
import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:provider/provider.dart';

http.Response _response(Iterable<Map<String, dynamic>> events) => http.Response(
  events.map((event) => 'data: ${jsonEncode(event)}\n\n').join(),
  200,
  headers: {'content-type': 'text/event-stream'},
);

Map<String, dynamic> _started(Map<String, dynamic> input, [String? run]) => {
  'type': 'RUN_STARTED',
  'threadId': input['threadId'],
  'runId': run ?? input['runId'],
};
Map<String, dynamic> _finished(Map<String, dynamic> input, [String? run]) => {
  'type': 'RUN_FINISHED',
  'threadId': input['threadId'],
  'runId': run ?? input['runId'],
};
List<Map<String, dynamic>> _reply(String id, String content) => [
  {'type': 'TEXT_MESSAGE_START', 'messageId': id},
  {'type': 'TEXT_MESSAGE_CONTENT', 'messageId': id, 'delta': content},
  {'type': 'TEXT_MESSAGE_END', 'messageId': id},
];

void main() {
  testWidgets(
    'two successful runs in one HTTP response both reach the chat view',
    (tester) async {
      final service = AgUiService(
        httpClient: MockClient((request) async {
          final input = jsonDecode(request.body) as Map<String, dynamic>;
          return _response([
            _started(input),
            ..._reply('first', 'first run'),
            _finished(input),
            _started(input, 'second-run'),
            ..._reply('second', 'second run'),
            _finished(input, 'second-run'),
          ]);
        }),
      );
      final state = ChatPageState(
        endpoint: EndpointConfig.availableEndpoints.first,
        service: service,
      );
      addTearDown(state.dispose);
      await tester.pumpWidget(
        MaterialApp(
          home: ChangeNotifierProvider<ChatPageState>.value(
            value: state,
            child: const ChatPageView(),
          ),
        ),
      );
      await tester.runAsync(() async {
        state.sendMessage('hello');
        await pumpEventQueue();
      });
      await tester.pumpAndSettle();
      expect(find.text('first run'), findsOneWidget);
      expect(find.text('second run'), findsOneWidget);
      expect(state.isLoading, isFalse);
    },
  );

  test(
    'a late producer error after RUN_FINISHED is delivered before EOF',
    () async {
      final service = AgUiService(
        httpClient: MockClient((request) async {
          final input = jsonDecode(request.body) as Map<String, dynamic>;
          return _response([
            _started(input),
            ..._reply('answer', 'kept'),
            _finished(input),
            {'type': 'RUN_ERROR', 'message': 'late producer failure'},
          ]);
        }),
      );
      final state = ChatPageState(
        endpoint: EndpointConfig.availableEndpoints.first,
        service: service,
      );
      addTearDown(state.dispose);
      state.sendMessage('hello');
      await pumpEventQueue();
      expect(
        state.messages.any(
          (message) => message.content.contains('late producer failure'),
        ),
        isTrue,
      );
      expect(
        state.messages.any((message) => message.content == 'kept'),
        isTrue,
      );
      expect(state.isLoading, isFalse);
    },
  );

  test(
    'ordinary content after a successful terminal is rejected visibly',
    () async {
      final service = AgUiService(
        httpClient: MockClient((request) async {
          final input = jsonDecode(request.body) as Map<String, dynamic>;
          return _response([
            _started(input),
            _finished(input),
            ..._reply('invalid', 'must not render'),
          ]);
        }),
      );
      final state = ChatPageState(
        endpoint: EndpointConfig.availableEndpoints.first,
        service: service,
      );
      addTearDown(state.dispose);
      state.sendMessage('hello');
      await pumpEventQueue();
      expect(
        state.messages.any((message) => message.content == 'must not render'),
        isFalse,
      );
      expect(
        state.messages.any((message) => message.content.startsWith('Error:')),
        isTrue,
      );
    },
  );

  for (final emptySnapshot in [false, true]) {
    testWidgets(
      'independent uploads retain result rows across wire threads, empty=$emptySnapshot',
      (tester) async {
        final requests = <Map<String, dynamic>>[];
        final mediaBytes = base64Decode(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        );
        final service = AgUiService(
          httpClient: MockClient((request) async {
            final input = jsonDecode(request.body) as Map<String, dynamic>;
            requests.add(input);
            final index = requests.length;
            if (index > 2) {
              return _response([_started(input), _finished(input)]);
            }
            return _response([
              _started(input),
              ..._reply('reused', 'upload reply $index'),
              {
                'type': 'MESSAGES_SNAPSHOT',
                'messages': emptySnapshot
                    ? []
                    : [
                        ...input['messages'] as List,
                        {
                          'role': 'assistant',
                          'id': 'reused',
                          'content': 'upload reply $index',
                        },
                      ],
              },
              _finished(input),
            ]);
          }),
        );
        final state = MultimodalChatPageState(
          endpoint: EndpointConfig.availableEndpoints.firstWhere(
            (endpoint) => endpoint.path == 'vision',
          ),
          service: service,
          filePicker: (_) async => PlatformFile(
            name: 'tiny.png',
            size: mediaBytes.length,
            bytes: mediaBytes,
          ),
        );
        addTearDown(state.dispose);
        await tester.pumpWidget(
          MaterialApp(
            home: ChangeNotifierProvider<MultimodalChatPageState>.value(
              value: state,
              child: const MultimodalChatPageView(),
            ),
          ),
        );
        final context = tester.element(find.byType(Scaffold));
        for (var index = 1; index <= 2; index++) {
          await state.pickFile(['png'], context);
          await tester.runAsync(() async {
            state.sendMultimodal('upload $index');
            await pumpEventQueue();
          });
          await tester.pumpAndSettle();
          expect(find.text('upload reply 1'), findsOneWidget);
          if (index == 2) expect(find.text('upload reply 2'), findsOneWidget);
        }
        expect(requests[0]['threadId'], isNot(requests[1]['threadId']));
        await tester.runAsync(() async {
          state.sendMessage('follow-up');
          await pumpEventQueue();
        });
        await tester.pumpAndSettle();
        expect(requests, hasLength(3));
        final later = (requests.last['messages'] as List)
            .cast<Map<String, dynamic>>();
        // The separate text thread must not import uncorrelated foreign wire IDs.
        expect(later.map((message) => message['content']), ['follow-up']);
        expect(find.text('upload reply 1'), findsOneWidget);
        expect(find.text('upload reply 2'), findsOneWidget);
      },
    );
  }

  testWidgets(
    'a tool call and an assistant with the same wire ID stay separate',
    (tester) async {
      final service = AgUiService(
        httpClient: MockClient((request) async {
          final input = jsonDecode(request.body) as Map<String, dynamic>;
          return _response([
            _started(input),
            ..._reply('same', 'assistant answer'),
            {
              'type': 'TOOL_CALL_START',
              'toolCallId': 'same',
              'toolCallName': 'calculate',
            },
            {
              'type': 'TOOL_CALL_ARGS',
              'toolCallId': 'same',
              'delta': '{"expression":"2+2"}',
            },
            {'type': 'TOOL_CALL_END', 'toolCallId': 'same'},
            {
              'type': 'TOOL_CALL_RESULT',
              'messageId': 'result',
              'toolCallId': 'same',
              'content': '4',
            },
            {
              'type': 'MESSAGES_SNAPSHOT',
              'messages': [
                {
                  'role': 'assistant',
                  'id': 'same',
                  'content': 'assistant answer',
                  'toolCalls': [
                    {
                      'id': 'same',
                      'type': 'function',
                      'function': {
                        'name': 'calculate',
                        'arguments': '{"expression":"2+2"}',
                      },
                    },
                  ],
                },
                {
                  'role': 'tool',
                  'id': 'result',
                  'toolCallId': 'same',
                  'content': '4',
                },
              ],
            },
            _finished(input),
          ]);
        }),
      );
      final state = ChatPageState(
        endpoint: EndpointConfig.availableEndpoints.first,
        service: service,
      );
      addTearDown(state.dispose);
      await tester.pumpWidget(
        MaterialApp(
          home: ChangeNotifierProvider<ChatPageState>.value(
            value: state,
            child: const ChatPageView(),
          ),
        ),
      );
      await tester.runAsync(() async {
        state.sendMessage('calculate');
        await pumpEventQueue();
      });
      await tester.pumpAndSettle();
      expect(find.text('assistant answer'), findsOneWidget);
      expect(
        state.messages.where(
          (message) => message.type == ChatMessageType.assistant,
        ),
        hasLength(1),
      );
      final tools = state.messages.where(
        (message) => message.type == ChatMessageType.tool,
      );
      expect(tools, hasLength(1));
      expect(tools.single.toolResult, '4');
      expect(tools.single.toolArgs, '{"expression":"2+2"}');
      expect(tools.single.toolCallId, 'same');
      expect(tools.single.id, isNot('same'));
      expect(
        state.messages.map((message) => message.displayKey).toSet(),
        hasLength(state.messages.length),
      );
    },
  );

  test('an empty first chunk ID is rejected without poisoning the next actual HTTP request', () async {
    final requests = <Map<String, dynamic>>[];
    final service = AgUiService(
      httpClient: MockClient((request) async {
        final input = jsonDecode(request.body) as Map<String, dynamic>;
        requests.add(input);
        return _response([
          _started(input),
          if (requests.length == 1)
            {
              'type': 'TEXT_MESSAGE_CHUNK',
              'messageId': '',
              'delta': 'invalid reply',
            },
          if (requests.length == 2) ..._reply('valid', 'valid reply'),
          _finished(input),
        ]);
      }),
    );
    final state = ChatPageState(
      endpoint: EndpointConfig.availableEndpoints.first,
      service: service,
    );
    addTearDown(state.dispose);
    state.sendMessage('first');
    await pumpEventQueue();
    expect(state.isLoading, isFalse);
    expect(
      state.messages.where((message) => message.type == ChatMessageType.system),
      hasLength(1),
    );
    expect(
      state.messages
          .where((message) => message.type == ChatMessageType.system)
          .single
          .content,
      startsWith('Error:'),
    );
    expect(
      state.messages.where(
        (message) => message.type == ChatMessageType.assistant,
      ),
      isEmpty,
    );
    state.sendMessage('second');
    await pumpEventQueue();
    expect(requests, hasLength(2));
    final history = (requests.last['messages'] as List)
        .cast<Map<String, dynamic>>();
    expect(history.where((message) => message['role'] == 'assistant'), isEmpty);
    expect(history.where((message) => message['role'] == 'user'), hasLength(2));
    final reply = state.messages.singleWhere(
      (message) => message.type == ChatMessageType.assistant,
    );
    expect(reply.id, 'valid');
    expect(reply.content, 'valid reply');
    expect(state.isLoading, isFalse);
    state.sendMessage('third');
    await pumpEventQueue();
    expect(requests, hasLength(3));
    final replayed = (requests.last['messages'] as List)
        .cast<Map<String, dynamic>>()
        .where((message) => message['role'] == 'assistant')
        .single;
    expect(replayed['id'], 'valid');
    expect(replayed['content'], 'valid reply');
  });

  test(
    'empty text snapshots remain authoritative for the same wire thread',
    () async {
      final requests = <Map<String, dynamic>>[];
      final service = AgUiService(
        httpClient: MockClient((request) async {
          final input = jsonDecode(request.body) as Map<String, dynamic>;
          requests.add(input);
          return _response([
            _started(input),
            if (requests.length == 1) ...[
              ..._reply('removed', 'old text'),
              {'type': 'MESSAGES_SNAPSHOT', 'messages': []},
            ],
            _finished(input),
          ]);
        }),
      );
      final state = ChatPageState(
        endpoint: EndpointConfig.availableEndpoints.first,
        service: service,
      );
      addTearDown(state.dispose);
      state.sendMessage('first');
      await pumpEventQueue();
      expect(
        state.messages.where(
          (message) => message.type == ChatMessageType.assistant,
        ),
        isEmpty,
      );
      state.sendMessage('second');
      await pumpEventQueue();
      expect(
        (requests.last['messages'] as List).map(
          (message) => message['content'],
        ),
        ['second'],
      );
    },
  );
  for (final replacementRole in ['reasoning', 'user', 'system']) {
    test(
      'snapshot wire message identity replaces roles with $replacementRole',
      () async {
        final requests = <Map<String, dynamic>>[];
        final service = AgUiService(
          httpClient: MockClient((request) async {
            final input = jsonDecode(request.body) as Map<String, dynamic>;
            requests.add(input);
            return _response([
              _started(input),
              if (requests.length == 1) ...[
                {
                  'type': 'MESSAGES_SNAPSHOT',
                  'messages': [
                    {
                      'id': 'replace-me',
                      'role': 'assistant',
                      'content': 'old assistant',
                    },
                  ],
                },
                {
                  'type': 'MESSAGES_SNAPSHOT',
                  'messages': [
                    {
                      'id': 'replace-me',
                      'role': replacementRole,
                      'content': 'new role content',
                    },
                  ],
                },
              ],
              _finished(input),
            ]);
          }),
        );
        final state = ChatPageState(
          endpoint: EndpointConfig.availableEndpoints.first,
          service: service,
        );
        addTearDown(state.dispose);
        state.sendMessage('first');
        await pumpEventQueue();
        expect(
          state.messages.any((message) => message.content == 'old assistant'),
          isFalse,
        );
        final producerRows = state.messages.where(
          (message) =>
              message.type == ChatMessageType.assistant ||
              message.type == ChatMessageType.reasoning,
        );
        expect(producerRows, hasLength(replacementRole == 'reasoning' ? 1 : 0));
        if (replacementRole == 'reasoning') {
          expect(producerRows.single.content, 'new role content');
        }
        state.sendMessage('second');
        await pumpEventQueue();
        final replacement = (requests.last['messages'] as List).singleWhere(
          (message) => message['id'] == 'replace-me',
        );
        expect(replacement['role'], replacementRole);
        expect(replacement['content'], 'new role content');
      },
    );
  }
  for (final reissueUsers in [false, true]) {
    testWidgets(
      'ordered snapshots preserve questions and reissued replies, users=$reissueUsers',
      (tester) async {
        final requests = <Map<String, dynamic>>[];
        late String firstUserId;
        final service = AgUiService(
          httpClient: MockClient((request) async {
            final input = jsonDecode(request.body) as Map<String, dynamic>;
            requests.add(input);
            final messages = (input['messages'] as List)
                .cast<Map<String, dynamic>>();
            if (requests.length == 1) {
              firstUserId = messages.single['id'] as String;
              return _response([
                _started(input),
                ..._reply('stream-first', 'first answer'),
                _finished(input),
              ]);
            }
            if (requests.length == 2) {
              return _response([
                _started(input),
                {
                  'type': 'MESSAGES_SNAPSHOT',
                  'messages': [
                    {
                      'id': reissueUsers ? 'snapshot-user-1' : firstUserId,
                      'role': 'user',
                      'content': 'first question',
                      'metadata': {'question': 1},
                    },
                    {
                      'id': 'snapshot-answer-1',
                      'role': 'assistant',
                      'content': 'first answer',
                      'metadata': {'answer': 1},
                      'encryptedValue': 'opaque-first',
                    },
                    {
                      'id': reissueUsers
                          ? 'snapshot-user-2'
                          : messages.last['id'],
                      'role': 'user',
                      'content': 'second question',
                      'metadata': {'question': 2},
                    },
                    {
                      'id': 'snapshot-answer-2',
                      'role': 'assistant',
                      'content': 'second answer',
                      'metadata': {'answer': 2},
                    },
                  ],
                },
                _finished(input),
              ]);
            }
            return _response([_started(input), _finished(input)]);
          }),
        );
        final state = ChatPageState(
          endpoint: EndpointConfig.availableEndpoints.first,
          service: service,
        );
        addTearDown(state.dispose);
        await tester.pumpWidget(
          MaterialApp(
            home: ChangeNotifierProvider<ChatPageState>.value(
              value: state,
              child: const ChatPageView(),
            ),
          ),
        );
        await tester.runAsync(() async {
          state.sendMessage('first question');
          await pumpEventQueue();
        });
        await tester.pumpAndSettle();
        await tester.runAsync(() async {
          state.sendMessage('second question');
          await pumpEventQueue();
        });
        await tester.pumpAndSettle();
        expect(
          state.messages
              .where(
                (message) => message.displayKey.$2 == ChatRowNamespace.message,
              )
              .map((message) => message.content),
          [
            'first question',
            'first answer',
            'second question',
            'second answer',
          ],
        );
        final positions = [
          'first question',
          'first answer',
          'second question',
          'second answer',
        ].map((text) => tester.getTopLeft(find.text(text)).dy).toList();
        expect(positions[0], lessThan(positions[1]));
        expect(positions[1], lessThan(positions[2]));
        expect(positions[2], lessThan(positions[3]));
        await tester.runAsync(() async {
          state.sendMessage('follow-up');
          await pumpEventQueue();
        });
        final history = (requests.last['messages'] as List)
            .cast<Map<String, dynamic>>();
        expect(history.take(4).map((message) => message['content']), [
          'first question',
          'first answer',
          'second question',
          'second answer',
        ]);
        expect(history.take(4).map((message) => message['role']), [
          'user',
          'assistant',
          'user',
          'assistant',
        ]);
        expect(history[0]['metadata'], {'question': 1});
        expect(history[1]['metadata'], {'answer': 1});
        expect(history[1]['encryptedValue'], 'opaque-first');
      },
    );
  }

  for (final existingResult in [false, true]) {
    test(
      'streamed tool results replay once with snapshot metadata, existing=$existingResult',
      () async {
        final requests = <Map<String, dynamic>>[];
        final service = AgUiService(
          httpClient: MockClient((request) async {
            final input = jsonDecode(request.body) as Map<String, dynamic>;
            requests.add(input);
            return _response([
              _started(input),
              if (requests.length == 1) ...[
                {
                  'type': 'MESSAGES_SNAPSHOT',
                  'messages': [
                    {
                      'id': 'proposal',
                      'role': 'assistant',
                      'metadata': {'proposal': 'kept'},
                      'toolCalls': [
                        {
                          'id': 'call',
                          'type': 'function',
                          'function': {'name': 'calculate', 'arguments': '{}'},
                          'metadata': {'tool': 'kept'},
                        },
                      ],
                    },
                    if (existingResult)
                      {
                        'id': 'result',
                        'role': 'tool',
                        'toolCallId': 'call',
                        'content': 'old',
                        'encryptedValue': 'opaque-result',
                        'error': 'snapshot diagnostic',
                        'metadata': {'snapshot': 'kept'},
                        'subagentRunId': 'snapshot-child',
                      },
                  ],
                },
                for (var duplicate = 0; duplicate < 2; duplicate++)
                  {
                    'type': 'TOOL_CALL_RESULT',
                    'messageId': 'result',
                    'toolCallId': 'call',
                    'content': 'new result',
                    'metadata': {'event': 'arrived'},
                  },
              ],
              _finished(input),
            ]);
          }),
        );
        final state = ChatPageState(
          endpoint: EndpointConfig.availableEndpoints.first,
          service: service,
        );
        addTearDown(state.dispose);
        state.sendMessage('calculate');
        await pumpEventQueue();
        state.sendMessage('next');
        await pumpEventQueue();
        expect(requests, hasLength(2));
        final history = (requests.last['messages'] as List)
            .cast<Map<String, dynamic>>();
        final results = history
            .where((message) => message['role'] == 'tool')
            .toList();
        expect(results, hasLength(1));
        expect(results.single['id'], 'result');
        expect(results.single['toolCallId'], 'call');
        expect(results.single['content'], 'new result');
        expect(results.single['metadata'], {
          if (existingResult) 'snapshot': 'kept',
          'event': 'arrived',
        });
        if (existingResult) {
          expect(results.single['encryptedValue'], 'opaque-result');
          expect(results.single['error'], 'snapshot diagnostic');
          expect(results.single['subagentRunId'], 'snapshot-child');
        }
        final proposal = history.singleWhere(
          (message) => message['id'] == 'proposal',
        );
        expect(proposal['metadata'], {'proposal': 'kept'});
        expect((proposal['toolCalls'] as List).single['metadata'], {
          'tool': 'kept',
        });
        expect(
          state.messages.where(
            (message) => message.type == ChatMessageType.tool,
          ),
          hasLength(1),
        );
      },
    );
  }
}
