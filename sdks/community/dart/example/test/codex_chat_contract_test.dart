import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:ag_ui/ag_ui.dart';
import 'package:ag_ui_example/models/chat_message.dart';
import 'package:ag_ui_example/models/endpoint_config.dart';
import 'package:ag_ui_example/pages/client_tools_page.dart';
import 'package:ag_ui_example/services/ag_ui_service.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test(
    'Codex chat preserves thread, full history, and assistant IDs over HTTP',
    () async {
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      final requests = <Map<String, dynamic>>[];
      server.listen((request) async {
        expect(request.uri.path, '/agentic_chat');
        final payload = jsonDecode(
          await utf8.decoder.bind(request).join(),
        ) as Map<String, dynamic>;
        requests.add(payload);
        final turn = requests.length;
        request.response.headers.contentType = ContentType(
          'text',
          'event-stream',
        );
        void emit(Map<String, dynamic> event) =>
            request.response.write('data: ${jsonEncode(event)}\n\n');
        emit({
          'type': 'RUN_STARTED',
          'threadId': payload['threadId'],
          'runId': payload['runId'],
        });
        final replies = turn == 1
            ? {
                'codex_first': ['Hello ', 'Alex'],
                'codex_second': ['How can I help?'],
              }
            : {
                'codex_recall': ['Your name is Alex.'],
              };
        for (final reply in replies.entries) {
          emit({
            'type': 'TEXT_MESSAGE_START',
            'messageId': reply.key,
            'role': 'assistant',
          });
          for (final delta in reply.value) {
            emit({
              'type': 'TEXT_MESSAGE_CONTENT',
              'messageId': reply.key,
              'delta': delta,
            });
          }
          emit({'type': 'TEXT_MESSAGE_END', 'messageId': reply.key});
        }
        emit({
          'type': 'RUN_FINISHED',
          'threadId': payload['threadId'],
          'runId': payload['runId'],
        });
        await request.response.close();
      });
      final service = AgUiService(baseUrl: 'http://127.0.0.1:${server.port}');
      final state = ClientToolsPageState(
        endpoint: EndpointConfig.endpointsFor('codex').single,
        service: service,
      );
      addTearDown(() async {
        state.dispose();
        await service.close();
        await server.close(force: true);
      });
      Future<void> waitForIdle() async {
        while (state.busy) {
          await Future<void>.delayed(const Duration(milliseconds: 10));
        }
      }

      state.sendMessage('Hi, my name is Alex');
      await waitForIdle().timeout(const Duration(seconds: 5));
      state.sendMessage('What is my name?');
      await waitForIdle().timeout(const Duration(seconds: 5));
      expect(
        requests,
        hasLength(2),
        reason: 'Text chat must not trigger a tool continuation.',
      );
      expect(requests.last['threadId'], requests.first['threadId']);
      expect(requests.last['runId'], isNot(requests.first['runId']));
      for (final request in requests) {
        expect(request['tools'], isEmpty);
        expect(request['forwardedProps'], isEmpty);
      }
      final history = (requests.last['messages'] as List)
          .cast<Map<String, dynamic>>();
      expect(history.map((message) => message['role']), [
        'user',
        'assistant',
        'assistant',
        'user',
      ]);
      expect(history[1]['id'], 'codex_first');
      expect(history[1]['content'], 'Hello Alex');
      expect(history[2]['id'], 'codex_second');
      expect(history[2]['content'], 'How can I help?');
      final assistants = state.messages.where(
        (message) => message.type == ChatMessageType.assistant,
      );
      expect(assistants.map((message) => message.id), [
        'codex_first',
        'codex_second',
        'codex_recall',
      ]);
      expect(assistants.map((message) => message.content), [
        'Hello Alex',
        'How can I help?',
        'Your name is Alex.',
      ]);
      expect(assistants.every((message) => !message.isStreaming), isTrue);
    },
  );

  test('Codex run error releases loading state without retrying', () async {
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    var calls = 0;
    server.listen((request) async {
      calls++;
      final payload = jsonDecode(
        await utf8.decoder.bind(request).join(),
      ) as Map<String, dynamic>;
      request.response.headers.contentType = ContentType(
        'text',
        'event-stream',
      );
      for (final event in [
        {
          'type': 'RUN_STARTED',
          'threadId': payload['threadId'],
          'runId': payload['runId'],
        },
        {
          'type': 'RUN_ERROR',
          'message': 'Codex could not complete this run.',
          'code': 'CODEX_ERROR',
        },
      ]) {
        request.response.write('data: ${jsonEncode(event)}\n\n');
      }
      await request.response.close();
    });
    final service = AgUiService(baseUrl: 'http://127.0.0.1:${server.port}');
    final state = ClientToolsPageState(
      endpoint: EndpointConfig.endpointsFor('codex').single,
      service: service,
    );
    addTearDown(() async {
      state.dispose();
      await service.close();
      await server.close(force: true);
    });
    state.sendMessage('Hello');
    await Future<void>(() async {
      while (state.busy) {
        await Future<void>.delayed(const Duration(milliseconds: 10));
      }
    }).timeout(const Duration(seconds: 5));
    expect(calls, 1);
    expect(state.busy, isFalse);
    expect(
      state.messages.any(
        (message) =>
            message.content.contains('Codex could not complete this run.'),
      ),
      isTrue,
    );
  });
  test('new conversation clears failed history and uses a fresh thread', () async {
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    final requests = <Map<String, dynamic>>[];
    server.listen((request) async {
      final payload = jsonDecode(
        await utf8.decoder.bind(request).join(),
      ) as Map<String, dynamic>;
      requests.add(payload);
      request.response.headers.contentType = ContentType(
        'text',
        'event-stream',
      );
      request.response.write(
        'data: ${jsonEncode({'type': 'RUN_ERROR', 'message': 'Failed', 'code': 'SESSION_FAILED'})}\n\n',
      );
      await request.response.close();
    });
    final state = ClientToolsPageState(
      endpoint: EndpointConfig.codexEndpoints.single,
      service: AgUiService(baseUrl: 'http://127.0.0.1:${server.port}'),
    );
    addTearDown(() async {
      state.dispose();
      await server.close(force: true);
    });
    state.sendMessage('First');
    await _waitUntil(() => !state.busy && requests.length == 1);
    final firstThread = requests.first['threadId'];
    state.newConversation();
    expect(state.messages, isEmpty);
    state.sendMessage('Fresh');
    await _waitUntil(() => !state.busy && requests.length == 2);
    expect(requests.last['threadId'], isNot(firstThread));
    expect((requests.last['messages'] as List).length, 1);
  });

  test(
    'reset waits for error-stream cancellation and cannot overlap another run',
    () async {
      final service = _HeldCancellationService();
      final state = ClientToolsPageState(
        endpoint: EndpointConfig.codexEndpoints.single,
        service: service,
      );
      addTearDown(() async {
        if (!service.releaseCancellation.isCompleted) {
          service.releaseCancellation.complete();
        }
        state.dispose();
        for (final run in service.runs) {
          await run.close();
        }
      });
      state.sendMessage('First');
      await _waitUntil(() => service.runs.length == 1);
      service.runs.first.add(
        RunErrorEvent(message: 'Failed', code: 'SESSION_FAILED'),
      );
      await service.cancellationStarted.future;
      expect(state.busy, isTrue);
      state.newConversation();
      state.sendMessage('Blocked');
      expect(service.runs.length, 1);
      expect(
        state.messages.any((message) => message.content == 'First'),
        isTrue,
      );
      service.releaseCancellation.complete();
      await _waitUntil(() => !state.busy);
      state.newConversation();
      state.sendMessage('Fresh');
      await _waitUntil(() => service.runs.length == 2);
      service.runs.first.add(
        TextMessageChunkEvent(messageId: 'stale', delta: 'Late old reply'),
      );
      await service.runs.first.close();
      expect(state.busy, isTrue);
      expect(
        state.messages.any(
          (message) => message.content.contains('Late old reply'),
        ),
        isFalse,
      );
      state.sendMessage('Still blocked');
      expect(service.runs.length, 2);
      service.runs.last.add(RunFinishedEvent(threadId: 'new', runId: 'new'));
      await service.runs.last.close();
      await _waitUntil(() => !state.busy);
    },
  );
  test(
    'new conversation clears a failed partial stream before a chunk-only reply',
    () async {
      final service = _HeldCancellationService();
      service.releaseCancellation.complete();
      final state = ClientToolsPageState(
        endpoint: EndpointConfig.codexEndpoints.single,
        service: service,
      );
      addTearDown(() async {
        state.dispose();
        for (final run in service.runs) {
          await run.close();
        }
      });
      state.sendMessage('First');
      await _waitUntil(() => service.runs.length == 1);
      service.runs.first.add(TextMessageStartEvent(messageId: 'old'));
      service.runs.first.add(
        TextMessageContentEvent(messageId: 'old', delta: 'Partial old reply'),
      );
      service.runs.first.add(
        RunErrorEvent(message: 'Failed', code: 'SESSION_FAILED'),
      );
      await _waitUntil(() => !state.busy);
      expect(
        state.messages.any((message) => message.content == 'Partial old reply'),
        isTrue,
      );
      state.newConversation();
      state.sendMessage('Fresh');
      await _waitUntil(() => service.runs.length == 2);
      service.runs.last.add(
        TextMessageChunkEvent(messageId: 'fresh', delta: 'Fresh chunk'),
      );
      service.runs.last.add(TextMessageEndEvent(messageId: 'fresh'));
      service.runs.last.add(
        RunFinishedEvent(threadId: 'fresh', runId: 'fresh'),
      );
      await service.runs.last.close();
      await _waitUntil(() => !state.busy);
      expect(
        state.messages.any((message) => message.content == 'Fresh chunk'),
        isTrue,
      );
      expect(
        state.messages.any(
          (message) => message.content.contains('Partial old'),
        ),
        isFalse,
      );
    },
  );
}

Future<void> _waitUntil(bool Function() ready) async {
  final deadline = DateTime.now().add(const Duration(seconds: 5));
  while (!ready()) {
    if (DateTime.now().isAfter(deadline)) {
      throw StateError('Conversation did not settle');
    }
    await Future<void>.delayed(const Duration(milliseconds: 10));
  }
}

class _HeldCancellationService extends AgUiService {
  final runs = <StreamController<BaseEvent>>[];
  final cancellationStarted = Completer<void>();
  final releaseCancellation = Completer<void>();

  @override
  Stream<BaseEvent> run(
    String endpoint, {
    required String threadId,
    required List<Message> messages,
    List<Tool> tools = const [],
    dynamic state,
    Map<String, String> extraQuery = const {},
  }) {
    final first = runs.isEmpty;
    final output = StreamController<BaseEvent>(
      onCancel: () async {
        if (first) {
          cancellationStarted.complete();
          await releaseCancellation.future;
        }
      },
    );
    runs.add(output);
    return output.stream;
  }
}
