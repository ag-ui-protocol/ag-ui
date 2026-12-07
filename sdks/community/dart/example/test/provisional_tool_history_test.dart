import 'dart:async';
import 'dart:convert';

import 'package:ag_ui/ag_ui.dart';
import 'package:ag_ui_example/models/chat_message.dart';
import 'package:ag_ui_example/models/endpoint_config.dart';
import 'package:ag_ui_example/pages/chat_page.dart';
import 'package:ag_ui_example/services/ag_ui_service.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;

class _HistoryClient extends http.BaseClient {
  final List<Map<String, dynamic>> events;
  final bool leaveOpen;
  final bool finish;
  final requests = <Map<String, dynamic>>[];
  late final StreamController<List<int>> body;
  int cancellations = 0;

  _HistoryClient(this.events, {this.leaveOpen = false, this.finish = true}) {
    body = StreamController(
      onCancel: () {
        cancellations++;
      },
    );
  }

  List<int> encode(Map<String, dynamic> event) =>
      utf8.encode('data: ${jsonEncode(event)}\n\n');

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    final input =
        jsonDecode(utf8.decode(await request.finalize().toBytes()))
            as Map<String, dynamic>;
    requests.add(input);
    final started = {
      'type': 'RUN_STARTED',
      'threadId': input['threadId'],
      'runId': input['runId'],
    };
    final finished = {
      'type': 'RUN_FINISHED',
      'threadId': input['threadId'],
      'runId': input['runId'],
    };
    if (requests.length > 1) {
      return http.StreamedResponse(
        Stream.fromIterable([encode(started), encode(finished)]),
        200,
        headers: {'content-type': 'text/event-stream'},
      );
    }
    body.add(encode(started));
    for (final event in events) {
      body.add(encode(event));
    }
    if (finish) body.add(encode(finished));
    if (!leaveOpen) unawaited(body.close());
    return http.StreamedResponse(
      body.stream,
      200,
      headers: {'content-type': 'text/event-stream'},
    );
  }
}

// A caller-owned stream adapter lets the test cancel one real service run
// while retaining the service for the next POST. ChatPage has no cancel button.
class _CancellableService extends AgUiService {
  _CancellableService(http.Client client) : super(httpClient: client);
  Future<void> Function()? cancelCurrent;

  @override
  Stream<BaseEvent> run(
    String endpoint, {
    required String threadId,
    required List<Message> messages,
    List<Tool> tools = const [],
    dynamic state,
    Map<String, String> extraQuery = const {},
  }) {
    final source = super.run(
      endpoint,
      threadId: threadId,
      messages: messages,
      tools: tools,
      state: state,
      extraQuery: extraQuery,
    );
    late final StreamSubscription<BaseEvent> subscription;
    late final StreamController<BaseEvent> output;
    output = StreamController(
      onListen: () {
        subscription = source.listen(
          output.add,
          onError: output.addError,
          onDone: () => unawaited(output.close()),
        );
        cancelCurrent = () async {
          await subscription.cancel();
          await output.close();
        };
      },
      onCancel: () => subscription.cancel(),
    );
    return output.stream;
  }
}

Map<String, dynamic> snapshot(List<Map<String, dynamic>> messages) => {
  'type': 'MESSAGES_SNAPSHOT',
  'messages': messages,
};
final parent = <String, dynamic>{
  'id': 'parent',
  'role': 'assistant',
  'content': 'visible text',
  'name': 'speaker',
  'encryptedValue': 'parent cipher',
  'metadata': {'parent': 'kept'},
  'subagentRunId': 'child',
};
Map<String, dynamic> call(String id) => {
  'id': id,
  'type': 'function',
  'function': {'name': 'calculate', 'arguments': '{}'},
  'metadata': {'source': 'kept'},
  'encryptedValue': 'call cipher',
};
List<Map<String, dynamic>> proposal(String id) => [
  {
    'type': 'TOOL_CALL_START',
    'toolCallId': id,
    'toolCallName': 'calculate',
    'parentMessageId': 'parent',
    'metadata': {'stream': 'kept'},
  },
  {'type': 'TOOL_CALL_ARGS', 'toolCallId': id, 'delta': '{"x":1}'},
  {'type': 'TOOL_CALL_END', 'toolCallId': id},
];
Map<String, dynamic> result(String id) => {
  'type': 'TOOL_CALL_RESULT',
  'messageId': 'result-$id',
  'toolCallId': id,
  'content': 'done',
  'metadata': {'result': 'kept'},
};

void main() {
  Future<(ChatPageState, List<Map<String, dynamic>>)> nextPost(
    List<Map<String, dynamic>> events, {
    bool finish = true,
    bool cancel = false,
  }) async {
    final client = _HistoryClient(events, finish: finish, leaveOpen: cancel);
    final service = _CancellableService(client);
    final state = ChatPageState(
      endpoint: EndpointConfig.availableEndpoints.first,
      service: service,
    );
    addTearDown(() async {
      state.dispose();
      await client.body.close();
    });
    state.sendMessage('first');
    await pumpEventQueue();
    if (cancel) {
      expect(state.isLoading, isTrue);
      await service.cancelCurrent!();
      await pumpEventQueue();
      expect(client.cancellations, 1);
    }
    expect(state.isLoading, isFalse);
    expect(state.messages.any((m) => m.type == ChatMessageType.tool), isTrue);
    state.sendMessage('next');
    await pumpEventQueue();
    expect(client.requests, hasLength(2));
    final history = (client.requests.last['messages'] as List)
        .cast<Map<String, dynamic>>();
    final stored = history.singleWhere((m) => m['id'] == 'parent');
    expect(stored['content'], 'visible text');
    expect(stored['name'], 'speaker');
    expect(stored['encryptedValue'], 'parent cipher');
    expect(stored['metadata'], {'parent': 'kept'});
    expect(stored['subagentRunId'], 'child');
    return (state, history);
  }

  for (final boundary in ['EOF', 'producer error', 'caller cancellation']) {
    test('unfinished streamed calls are excluded after $boundary', () async {
      final (_, history) = await nextPost(
        [
          snapshot([parent]),
          ...proposal('call'),
          if (boundary == 'producer error')
            {'type': 'RUN_ERROR', 'message': 'failed'},
        ],
        finish: false,
        cancel: boundary == 'caller cancellation',
      );
      expect(
        history.singleWhere((m) => m['id'] == 'parent')['toolCalls'] ?? [],
        isEmpty,
      );
      expect(history.where((m) => m['role'] == 'tool'), isEmpty);
    });
  }

  test(
    'completed streamed call and result commit with the text envelope',
    () async {
      final (state, history) = await nextPost([
        snapshot([parent]),
        ...proposal('call'),
        result('call'),
      ]);
      final calls =
          history.singleWhere((m) => m['id'] == 'parent')['toolCalls'] as List;
      expect(calls, hasLength(1));
      expect(calls.single['id'], 'call');
      expect(calls.single['function'], {
        'name': 'calculate',
        'arguments': '{"x":1}',
      });
      expect(calls.single['metadata'], {'stream': 'kept'});
      expect(history.singleWhere((m) => m['role'] == 'tool')['metadata'], {
        'result': 'kept',
      });
      expect(
        state.messages
            .singleWhere((m) => m.type == ChatMessageType.tool)
            .toolResult,
        'done',
      );
    },
  );

  test('a completed call does not commit its unfinished sibling', () async {
    final (_, history) = await nextPost([
      snapshot([parent]),
      ...proposal('complete'),
      ...proposal('unfinished'),
      result('complete'),
    ]);
    final calls =
        history.singleWhere((m) => m['id'] == 'parent')['toolCalls'] as List;
    expect(calls.map((c) => c['id']), ['complete']);
    expect(
      history.where((m) => m['role'] == 'tool').map((m) => m['toolCallId']),
      ['complete'],
    );
  });

  test(
    'snapshot-owned pending calls stay authoritative after interruption',
    () async {
      final (_, history) = await nextPost([
        snapshot([
          {
            ...parent,
            'toolCalls': [call('source')],
          },
        ]),
        ...proposal('source'),
      ], finish: false);
      final calls =
          history.singleWhere((m) => m['id'] == 'parent')['toolCalls'] as List;
      expect(calls, [call('source')]);
      expect(history.where((m) => m['role'] == 'tool'), isEmpty);
    },
  );

  test('arguments resume from an authoritative mid-call snapshot', () async {
    final seeded = {
      ...call('call'),
      'function': {'name': 'calculate', 'arguments': '{"x":'},
    };
    final (_, history) = await nextPost([
      snapshot([parent]),
      {
        'type': 'TOOL_CALL_START',
        'toolCallId': 'call',
        'toolCallName': 'calculate',
        'parentMessageId': 'parent',
      },
      {'type': 'TOOL_CALL_ARGS', 'toolCallId': 'call', 'delta': '{"x":'},
      snapshot([
        {
          ...parent,
          'toolCalls': [seeded],
        },
      ]),
      {'type': 'TOOL_CALL_ARGS', 'toolCallId': 'call', 'delta': '1}'},
      {'type': 'TOOL_CALL_END', 'toolCallId': 'call'},
      result('call'),
    ]);
    final calls =
        history.singleWhere((m) => m['id'] == 'parent')['toolCalls'] as List;
    expect(calls, [
      {
        ...seeded,
        'function': {'name': 'calculate', 'arguments': '{"x":1}'},
      },
    ]);
    expect(
      history.singleWhere((m) => m['role'] == 'tool')['toolCallId'],
      'call',
    );
  });

  test('a new full snapshot clears provisional stream ownership', () async {
    final (_, history) = await nextPost([
      snapshot([parent]),
      ...proposal('call'),
      snapshot([
        {
          ...parent,
          'toolCalls': [call('call')],
        },
      ]),
      result('call'),
    ]);
    final calls =
        history.singleWhere((m) => m['id'] == 'parent')['toolCalls'] as List;
    expect(calls, [call('call')]);
    expect(
      history.singleWhere((m) => m['role'] == 'tool')['toolCallId'],
      'call',
    );
  });
}
