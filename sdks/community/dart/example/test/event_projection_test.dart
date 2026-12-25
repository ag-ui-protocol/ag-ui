import 'dart:async';
import 'dart:convert';

import 'package:ag_ui/ag_ui.dart';
import 'package:ag_ui_example/models/chat_message.dart';
import 'package:ag_ui_example/models/endpoint_config.dart';
import 'package:ag_ui_example/pages/agui_event_handling.dart';
import 'package:ag_ui_example/pages/chat_page.dart';
import 'package:ag_ui_example/pages/client_tools_page.dart';
import 'package:ag_ui_example/services/ag_ui_service.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/testing.dart';
import 'package:http/http.dart' as http;

class _Projection extends ChangeNotifier with AgUiEventHandling {}

class _FakeService extends AgUiService {
  final List<Stream<BaseEvent>> runs;
  final List<List<Message>> requests = [];
  final StreamController<ConnectionStatus> statuses =
      StreamController<ConnectionStatus>.broadcast();
  int closeCalls = 0;

  _FakeService(this.runs)
    : super(httpClient: MockClient((_) async => http.Response('', 200)));

  @override
  Stream<BaseEvent> run(
    String endpoint, {
    required String threadId,
    required List<Message> messages,
    List<Tool> tools = const [],
    dynamic state,
    Map<String, String> extraQuery = const {},
  }) {
    requests.add(List<Message>.of(messages));
    return runs.removeAt(0);
  }

  @override
  Stream<ConnectionStatus> get connectionStatus => statuses.stream;

  @override
  Future<void> close() async {
    closeCalls++;
  }
}

Stream<BaseEvent> _partialThenError() async* {
  yield const TextMessageStartEvent(messageId: 'partial-answer');
  yield const TextMessageContentEvent(
    messageId: 'partial-answer',
    delta: 'visible',
  );
  yield const ReasoningMessageStartEvent(messageId: 'partial-reasoning');
  yield const ReasoningMessageContentEvent(
    messageId: 'partial-reasoning',
    delta: 'because',
  );
  throw StateError('transport failed');
}

const _endpoint = EndpointConfig(
  name: 'Chat',
  path: 'agentic_chat',
  description: 'Test',
  icon: Icons.chat,
);

void main() {
  test('stream and snapshot reconcile text and reasoning by protocol ID', () {
    final projection = _Projection()..beginRun();
    projection.handleCommonEvent(
      const TextMessageStartEvent(messageId: 'answer'),
    );
    projection.handleCommonEvent(
      const TextMessageContentEvent(messageId: 'answer', delta: 'hel'),
    );
    projection.handleCommonEvent(
      const ReasoningMessageStartEvent(messageId: 'reason'),
    );
    projection.handleCommonEvent(
      const ReasoningMessageContentEvent(messageId: 'reason', delta: 'why'),
    );
    projection.reconcileSnapshot(const [
      AssistantMessage(id: 'answer', content: 'hello'),
      ReasoningMessage(id: 'reason', content: 'why'),
    ]);
    expect(
      projection.messages.where((m) => m.id == 'answer').single.content,
      'hello',
    );
    expect(
      projection.messages.where((m) => m.id == 'reason').single.content,
      'why',
    );
    expect(projection.messages.length, 2);
  });

  test('run error is terminal and trailing content is ignored', () {
    final projection = _Projection()..beginRun();
    projection.handleCommonEvent(
      const TextMessageStartEvent(messageId: 'answer'),
    );
    projection.handleCommonEvent(
      const TextMessageContentEvent(messageId: 'answer', delta: 'kept'),
    );
    projection.handleCommonEvent(const RunErrorEvent(message: 'failed'));
    projection.handleCommonEvent(
      const TextMessageContentEvent(messageId: 'answer', delta: 'ignored'),
    );
    expect(projection.runIsTerminal, isTrue);
    expect(projection.messages.first.content, 'kept');
    expect(projection.messages.first.isStreaming, isFalse);
    expect(projection.messages.last.content, contains('failed'));
  });

  test(
    'ChatPageState ignores trailing events and recovers after error/interruption',
    () async {
      final service = _FakeService([
        Stream<BaseEvent>.fromIterable(const [
          TextMessageStartEvent(messageId: 'a'),
          TextMessageContentEvent(messageId: 'a', delta: 'kept'),
          RunErrorEvent(message: 'failed'),
          TextMessageContentEvent(messageId: 'a', delta: 'ignored'),
        ]),
        const Stream<BaseEvent>.empty(),
      ]);
      final state = ChatPageState(endpoint: _endpoint, service: service);
      state.sendMessage('first');
      await Future<void>.delayed(Duration.zero);
      await Future<void>.delayed(Duration.zero);
      expect(state.messages.where((m) => m.id == 'a').single.content, 'kept');
      expect(state.messages.last.content, contains('failed'));
      expect(state.isLoading, isFalse);

      state.sendMessage('second');
      await Future<void>.delayed(Duration.zero);
      await Future<void>.delayed(Duration.zero);
      expect(state.messages.last.content, contains('before the run finished'));
      expect(state.isLoading, isFalse);
      state.dispose();
      await Future<void>.delayed(Duration.zero);
      expect(service.closeCalls, 1);
    },
  );

  test(
    'ChatPageState disposal during a run causes no late notifications',
    () async {
      final controller = StreamController<BaseEvent>();
      final service = _FakeService([controller.stream]);
      final state = ChatPageState(endpoint: _endpoint, service: service);
      var notifications = 0;
      state.addListener(() => notifications++);
      state.sendMessage('hello');
      await Future<void>.delayed(Duration.zero);
      state.dispose();
      final atDispose = notifications;
      final statusAtDispose = state.connectionStatus;
      service.statuses.add(ConnectionStatus.connected);
      controller.add(const TextMessageStartEvent(messageId: 'late'));
      await controller.close();
      await Future<void>.delayed(Duration.zero);
      expect(notifications, atDispose);
      expect(state.connectionStatus, statusAtDispose);
      expect(service.closeCalls, 1);
      await service.statuses.close();
    },
  );

  test(
    'completed streamed replies remain in the next request without snapshots',
    () async {
      final service = _FakeService([
        Stream<BaseEvent>.fromIterable(const [
          TextMessageStartEvent(messageId: 'answer'),
          TextMessageContentEvent(messageId: 'answer', delta: 'kept'),
          TextMessageEndEvent(messageId: 'answer'),
          RunFinishedEvent(threadId: 'thread', runId: 'run'),
        ]),
        const Stream<BaseEvent>.empty(),
      ]);
      final state = ChatPageState(endpoint: _endpoint, service: service);
      addTearDown(() async {
        state.dispose();
        await service.statuses.close();
      });

      state.sendMessage('first');
      await Future<void>.delayed(Duration.zero);
      await Future<void>.delayed(Duration.zero);
      state.sendMessage('second');
      await Future<void>.delayed(Duration.zero);
      await Future<void>.delayed(Duration.zero);

      final answer = service.requests.last.whereType<AssistantMessage>().single;
      expect(answer.id, 'answer');
      expect(answer.content, 'kept');
    },
  );

  test(
    'next request preserves full authoritative snapshot history with reissued IDs',
    () async {
      const call = ToolCall(
        id: 'tool-1',
        function: FunctionCall(
          name: 'calculate',
          arguments: '{"expression":"2+2"}',
        ),
      );
      final service = _FakeService([
        Stream<BaseEvent>.fromIterable([
          const TextMessageStartEvent(messageId: 'streamed-answer'),
          const TextMessageContentEvent(
            messageId: 'streamed-answer',
            delta: 'done',
          ),
          const TextMessageEndEvent(messageId: 'streamed-answer'),
          MessagesSnapshotEvent(
            messages: [
              UserMessage(id: 'snapshot-user', content: 'first'),
              AssistantMessage(id: 'snapshot-proposal', toolCalls: [call]),
              ToolMessage(
                id: 'snapshot-result',
                toolCallId: 'tool-1',
                content: '4',
              ),
              AssistantMessage(id: 'snapshot-answer', content: 'done'),
            ],
          ),
          const RunFinishedEvent(threadId: 'thread', runId: 'run'),
        ]),
        const Stream<BaseEvent>.empty(),
      ]);
      final state = ChatPageState(endpoint: _endpoint, service: service);
      addTearDown(() async {
        state.dispose();
        await service.statuses.close();
      });

      state.sendMessage('first');
      await Future<void>.delayed(Duration.zero);
      await Future<void>.delayed(Duration.zero);
      state.sendMessage('second');
      await Future<void>.delayed(Duration.zero);
      await Future<void>.delayed(Duration.zero);

      expect(service.requests.last.map((message) => message.id).toList(), [
        'snapshot-user',
        'snapshot-proposal',
        'snapshot-result',
        'snapshot-answer',
        service.requests.last.last.id,
      ]);
      expect(service.requests.last.last, isA<UserMessage>());
      final result = service.requests.last.whereType<ToolMessage>().single;
      expect(result.toolCallId, 'tool-1');
      expect(result.content, '4');
      expect(
        state.messages.where(
          (message) =>
              message.type == ChatMessageType.assistant &&
              message.content == 'done',
        ),
        hasLength(1),
      );
      final row = state.messages
          .where((message) => message.toolCallId == 'tool-1')
          .single;
      expect(row.toolResult, '4');
    },
  );

  test('transport errors finalize partial text and reasoning', () async {
    final service = _FakeService([_partialThenError()]);
    final state = ChatPageState(endpoint: _endpoint, service: service);
    addTearDown(() async {
      state.dispose();
      await service.statuses.close();
    });

    state.sendMessage('hello');
    await Future<void>.delayed(Duration.zero);
    await Future<void>.delayed(Duration.zero);

    expect(state.isLoading, isFalse);
    expect(
      state.messages.where((message) => message.id == 'partial-answer').single,
      isA<ChatMessage>()
          .having((message) => message.content, 'content', 'visible')
          .having((message) => message.isStreaming, 'isStreaming', isFalse),
    );
    expect(
      state.messages
          .where((message) => message.id == 'partial-reasoning')
          .single,
      isA<ChatMessage>()
          .having((message) => message.content, 'content', 'because')
          .having((message) => message.isStreaming, 'isStreaming', isFalse),
    );
    expect(state.messages.last.content, contains('transport failed'));
  });

  test(
    'tool lifecycle and cumulative snapshot retain one settled row',
    () async {
      const toolCall = ToolCall(
        id: 'tool-1',
        function: FunctionCall(
          name: 'calculate',
          arguments: '{"expression":"2+2"}',
        ),
      );
      final service = _FakeService([
        Stream<BaseEvent>.fromIterable([
          const ToolCallStartEvent(
            toolCallId: 'tool-1',
            toolCallName: 'calculate',
          ),
          const ToolCallArgsEvent(
            toolCallId: 'tool-1',
            delta: '{"expression":',
          ),
          const ToolCallArgsEvent(toolCallId: 'tool-1', delta: '"2+2"}'),
          const ToolCallEndEvent(toolCallId: 'tool-1'),
          const ToolCallResultEvent.fromContent(
            messageId: 'tool-result-1',
            toolCallId: 'tool-1',
            content: TextToolResultContent('{"result":4}'),
          ),
          MessagesSnapshotEvent(
            messages: [
              AssistantMessage(id: 'assistant-1', toolCalls: [toolCall]),
            ],
          ),
          const RunFinishedEvent(threadId: 'thread', runId: 'run'),
        ]),
      ]);
      final state = ChatPageState(endpoint: _endpoint, service: service);
      addTearDown(() async {
        state.dispose();
        await service.statuses.close();
      });

      state.sendMessage('calculate');
      await Future<void>.delayed(Duration.zero);
      await Future<void>.delayed(Duration.zero);

      expect(
        state.messages.where((message) => message.type == ChatMessageType.tool),
        hasLength(1),
      );
      final tool = state.messages
          .where((message) => message.toolCallId == 'tool-1')
          .single;
      expect(tool.toolName, 'calculate');
      expect(tool.toolArgs, '{"expression":"2+2"}');
      expect(tool.toolResult, '{"result":4}');
      expect(tool.isStreaming, isFalse);
    },
  );
  test(
    'snapshot multipart tool result replaces streamed text, then empty '
    'parts clear the row (#3606)',
    () async {
      const toolCall = ToolCall(
        id: 'tool-1',
        function: FunctionCall(
          name: 'get_invoice',
          arguments: '{"id":"INV-2291"}',
        ),
      );
      final multipart = ToolMessage.multipart(
        id: 'snapshot-result',
        toolCallId: 'tool-1',
        parts: const [
          TextInputContent('Invoice INV-2291 attached.'),
          DocumentInputContent(
            id: 'toolparts-doc',
            source: UrlSource(
              value: 'https://example.com/invoices/INV-2291.pdf',
              mimeType: 'application/pdf',
            ),
          ),
        ],
      );
      final cleared = ToolMessage.multipart(
        id: 'snapshot-result',
        toolCallId: 'tool-1',
        parts: const [],
      );
      final service = _FakeService([
        Stream<BaseEvent>.fromIterable([
          const ToolCallStartEvent(
            toolCallId: 'tool-1',
            toolCallName: 'get_invoice',
          ),
          const ToolCallArgsEvent(
            toolCallId: 'tool-1',
            delta: '{"id":"INV-2291"}',
          ),
          const ToolCallEndEvent(toolCallId: 'tool-1'),
          const ToolCallResultEvent.fromContent(
            messageId: 'streamed-result',
            toolCallId: 'tool-1',
            content: TextToolResultContent('old streamed text'),
          ),
          MessagesSnapshotEvent(
            messages: [
              const AssistantMessage(id: 'assistant-1', toolCalls: [toolCall]),
              multipart,
            ],
          ),
          const RunFinishedEvent(threadId: 'thread', runId: 'run-1'),
        ]),
        Stream<BaseEvent>.fromIterable([
          MessagesSnapshotEvent(
            messages: [
              const AssistantMessage(id: 'assistant-1', toolCalls: [toolCall]),
              cleared,
            ],
          ),
          const RunFinishedEvent(threadId: 'thread', runId: 'run-2'),
        ]),
        const Stream<BaseEvent>.empty(),
      ]);
      final state = ChatPageState(endpoint: _endpoint, service: service);
      addTearDown(() async {
        state.dispose();
        await service.statuses.close();
      });

      state.sendMessage('invoice');
      await pumpEventQueue();
      var row = state.messages
          .where((message) => message.toolCallId == 'tool-1')
          .single;
      expect(row.toolResult, 'Invoice INV-2291 attached.');
      expect(row.content, isNot(contains('old streamed text')));

      // The full typed parts (not just the display text) stay in history
      // for the next request.
      state.sendMessage('again');
      await pumpEventQueue();
      final historyResult =
          service.requests[1].whereType<ToolMessage>().single;
      final historyParts =
          (historyResult.messageContent as PartsToolResultContent).parts;
      expect(historyParts, hasLength(2));
      expect(historyParts[1], isA<DocumentInputContent>());

      row = state.messages
          .where((message) => message.toolCallId == 'tool-1')
          .single;
      expect(row.toolResult, '');
      expect(row.content, isNot(contains('Invoice INV-2291 attached.')));
      expect(row.content, isNot(contains('Result:')));

      state.sendMessage('third');
      await pumpEventQueue();
      final clearedResult =
          service.requests[2].whereType<ToolMessage>().single;
      expect(
        (clearedResult.messageContent as PartsToolResultContent).parts,
        isEmpty,
      );
    },
  );

  test('reasoning span events do not create a message row', () {
    final projection = _Projection()..beginRun();
    projection.handleCommonEvent(const ReasoningStartEvent(messageId: 'span'));
    projection.handleCommonEvent(
      const ReasoningMessageStartEvent(messageId: 'reason'),
    );
    projection.handleCommonEvent(
      const ReasoningMessageContentEvent(messageId: 'reason', delta: 'why'),
    );
    projection.handleCommonEvent(
      const ReasoningMessageEndEvent(messageId: 'reason'),
    );
    projection.handleCommonEvent(const ReasoningEndEvent(messageId: 'span'));
    expect(projection.messages.map((message) => message.id), ['reason']);
    expect(projection.messages.single.isStreaming, isFalse);
  });

  test(
    'producer error ignores trailing content but permits the next run in the response',
    () async {
      final service = _FakeService([
        Stream<BaseEvent>.fromIterable([
          RunStartedEvent(threadId: 'thread', runId: 'a'),
          TextMessageStartEvent(messageId: 'a'),
          TextMessageContentEvent(messageId: 'a', delta: 'partial'),
          RunErrorEvent(message: 'producer failed'),
          TextMessageContentEvent(messageId: 'a', delta: 'ignored'),
          RunStartedEvent(threadId: 'thread', runId: 'b'),
          TextMessageStartEvent(messageId: 'b'),
          TextMessageContentEvent(messageId: 'b', delta: 'recovered'),
          TextMessageEndEvent(messageId: 'b'),
          RunFinishedEvent(threadId: 'thread', runId: 'b'),
        ]),
      ]);
      final state = ChatPageState(endpoint: _endpoint, service: service);
      addTearDown(() async {
        state.dispose();
        await service.statuses.close();
      });
      state.sendMessage('first');
      await pumpEventQueue();
      expect(
        state.messages.where((message) => message.id == 'a').single.content,
        'partial',
      );
      expect(
        state.messages.where((message) => message.id == 'b').single.content,
        'recovered',
      );
      expect(
        state.messages.any(
          (message) => message.content.contains('producer failed'),
        ),
        isTrue,
      );
      expect(state.isLoading, isFalse);
    },
  );

  test('synchronous error listener cannot overlap an active send', () async {
    final first = StreamController<BaseEvent>();
    final second = StreamController<BaseEvent>();
    final service = _FakeService([first.stream, second.stream]);
    final state = ChatPageState(endpoint: _endpoint, service: service);
    addTearDown(() async {
      state.dispose();
      await service.statuses.close();
    });
    var retried = false;
    state.addListener(() {
      if (!state.isLoading && !retried) {
        retried = true;
        state.sendMessage('retry');
      }
    });
    state.sendMessage('first');
    first.add(const RunErrorEvent(message: 'producer failed'));
    await pumpEventQueue();
    expect(service.requests, hasLength(1));
    await first.close();
    await pumpEventQueue();
    expect(service.requests, hasLength(2));
    expect(state.isLoading, isTrue);
    second.add(const RunFinishedEvent(threadId: 'thread', runId: 'retry'));
    await second.close();
    await pumpEventQueue();
    expect(state.isLoading, isFalse);
  });

  for (final includeMessageEnd in [false, true]) {
    test(
      'post-snapshot text is replayed with metadata, message-end=$includeMessageEnd',
      () async {
        final service = _FakeService([
          Stream<BaseEvent>.fromIterable([
            const TextMessageStartEvent(messageId: 'answer'),
            const TextMessageContentEvent(messageId: 'answer', delta: 'hel'),
            MessagesSnapshotEvent(
              messages: const [
                AssistantMessage(
                  id: 'answer',
                  content: 'hel',
                  name: 'owner',
                  encryptedValue: 'opaque',
                ),
              ],
            ),
            const TextMessageContentEvent(messageId: 'answer', delta: 'lo'),
            if (includeMessageEnd)
              const TextMessageEndEvent(messageId: 'answer'),
            const RunFinishedEvent(threadId: 'thread', runId: 'first'),
          ]),
          const Stream<BaseEvent>.empty(),
        ]);
        final state = ChatPageState(endpoint: _endpoint, service: service);
        addTearDown(() async {
          state.dispose();
          await service.statuses.close();
        });
        state.sendMessage('first');
        await pumpEventQueue();
        state.sendMessage('second');
        await pumpEventQueue();
        final answer = service.requests.last
            .whereType<AssistantMessage>()
            .single;
        expect(answer.content, 'hello');
        expect(answer.name, 'owner');
        expect(answer.encryptedValue, 'opaque');
      },
    );
  }

  for (final duplicateId in [false, true]) {
    test(
      'invalid snapshot retains replayable history over real HTTP, duplicate=$duplicateId',
      () async {
        final requests = <Map<String, dynamic>>[];
        final service = AgUiService(
          httpClient: MockClient((request) async {
            final input = jsonDecode(request.body) as Map<String, dynamic>;
            requests.add(input);
            final events = <Map<String, dynamic>>[
              {
                'type': 'RUN_STARTED',
                'threadId': input['threadId'],
                'runId': input['runId'],
              },
              if (requests.length == 1)
                {
                  'type': 'MESSAGES_SNAPSHOT',
                  'messages': [
                    {
                      'role': 'assistant',
                      'id': duplicateId ? 'duplicate' : '',
                      'content': 'bad',
                    },
                    if (duplicateId)
                      {
                        'role': 'assistant',
                        'id': 'duplicate',
                        'content': 'also bad',
                      },
                  ],
                },
              {
                'type': 'RUN_FINISHED',
                'threadId': input['threadId'],
                'runId': input['runId'],
              },
            ];
            return http.Response(
              events.map((event) => 'data: ${jsonEncode(event)}\n\n').join(),
              200,
              headers: {'content-type': 'text/event-stream'},
            );
          }),
        );
        final state = ChatPageState(endpoint: _endpoint, service: service);
        addTearDown(state.dispose);
        state.sendMessage('first');
        await pumpEventQueue();
        expect(
          state.messages.any(
            (message) =>
                message.content.contains('snapshot') &&
                message.content.contains('replay'),
          ),
          isTrue,
        );
        state.sendMessage('second');
        await pumpEventQueue();
        expect(requests, hasLength(2));
        final history = (requests.last['messages'] as List)
            .cast<Map<String, dynamic>>();
        expect(history.map((message) => message['content']), [
          'first',
          'second',
        ]);
      },
    );
  }

  test(
    'client tools reuse streamed reasoning identity across cumulative snapshots',
    () async {
      final service = _FakeService([
        Stream<BaseEvent>.fromIterable([
          const ReasoningMessageStartEvent(messageId: 'reason'),
          const ReasoningMessageContentEvent(messageId: 'reason', delta: 'why'),
          MessagesSnapshotEvent(
            messages: const [ReasoningMessage(id: 'reason', content: 'why')],
          ),
          MessagesSnapshotEvent(
            messages: const [
              ReasoningMessage(id: 'reason', content: 'why more'),
            ],
          ),
          const RunFinishedEvent(threadId: 'thread', runId: 'run'),
        ]),
      ]);
      final state = ClientToolsPageState(endpoint: _endpoint, service: service);
      addTearDown(() async {
        state.dispose();
        await service.statuses.close();
      });
      state.sendMessage('first');
      await pumpEventQueue();
      final reasoning = state.messages.where(
        (message) => message.type == ChatMessageType.reasoning,
      );
      expect(reasoning, hasLength(1));
      expect(reasoning.single.id, 'reason');
      expect(reasoning.single.content, 'why more');
    },
  );
  test(
    'scoped ordered snapshots preserve unrelated threads and local row anchors',
    () {
      final projection = _Projection()..projectionThreadId = 'thread-a';
      ChatMessage row(
        String id,
        ChatMessageType type,
        String content,
        String thread,
      ) => ChatMessage(
        id: id,
        type: type,
        content: content,
        threadId: thread,
        timestamp: DateTime(2026),
      );
      final local = row(
        'state',
        ChatMessageType.system,
        'local state',
        'thread-a',
      );
      final other = row(
        'other',
        ChatMessageType.assistant,
        'other thread',
        'thread-b',
      );
      projection.messages.addAll([
        row('u1', ChatMessageType.user, 'question 1', 'thread-a'),
        row('old', ChatMessageType.assistant, 'old answer', 'thread-a'),
        local,
        other,
        row('u2', ChatMessageType.user, 'question 2', 'thread-a'),
      ]);
      projection.reconcileSnapshot([
        UserMessage(id: 'u1-new', content: 'question 1'),
        const AssistantMessage(id: 'answer-1', content: 'answer 1'),
        UserMessage(id: 'u2-new', content: 'question 2'),
        const AssistantMessage(id: 'answer-2', content: 'answer 2'),
      ]);
      expect(projection.messages.map((message) => message.content), [
        'question 1',
        'answer 1',
        'local state',
        'other thread',
        'question 2',
        'answer 2',
      ]);
      expect(identical(projection.messages[2], local), isTrue);
      expect(identical(projection.messages[3], other), isTrue);
    },
  );
}
