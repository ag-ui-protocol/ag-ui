import 'dart:async';
import 'dart:typed_data';

import 'package:ag_ui/ag_ui.dart';
import 'package:ag_ui_example/models/chat_message.dart';
import 'package:ag_ui_example/models/endpoint_config.dart';
import 'package:ag_ui_example/pages/chat_page.dart';
import 'package:ag_ui_example/services/ag_ui_service.dart';
import 'package:flutter/material.dart';
import 'package:file_picker/file_picker.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:provider/provider.dart';

class _Service extends AgUiService {
  final List<List<BaseEvent>> responses;

  _Service(this.responses);

  @override
  Stream<BaseEvent> run(
    String endpoint, {
    required String threadId,
    required List<Message> messages,
    List<Tool> tools = const [],
    dynamic state,
    Map<String, String> extraQuery = const {},
  }) => Stream.fromIterable(responses.removeAt(0));
}

const _snapshot = StateSnapshotEvent(
  snapshot: {
    'steps': [
      {'description': 'First task', 'status': 'pending'},
    ],
  },
);
const _delta = StateDeltaEvent(
  delta: [
    {'op': 'replace', 'path': '/steps/0/status', 'value': 'completed'},
  ],
);
final _started = RunStartedEvent(threadId: 'thread', runId: 'run');
const _finished = RunFinishedEvent(threadId: 'thread', runId: 'run');

ChatPageState _state(List<List<BaseEvent>> responses) {
  final state = ChatPageState(
    endpoint: EndpointConfig.availableEndpoints.first,
    service: _Service(responses),
  );
  addTearDown(state.dispose);
  return state;
}

List<ChatMessage> _rows(ChatPageState state) => state.messages
    .where((message) => message.content.startsWith('📊'))
    .toList();

Future<void> _send(ChatPageState state) async {
  state.sendMessage('hello');
  await pumpEventQueue();
  expect(state.isLoading, isFalse);
}

void main() {
  test('a run updates only its latest state snapshot', () async {
    final state = _state([
      [_started, _snapshot, _snapshot, _delta, _delta, _finished],
    ]);
    await _send(state);
    final rows = _rows(state);
    expect(rows, hasLength(2));
    expect(rows.first.content, isNot(contains('Step 1 → completed')));
    expect('Step 1 → completed'.allMatches(rows.last.content), hasLength(2));
  });

  test('a new request without a snapshot cannot edit prior state', () async {
    final state = _state([
      [_snapshot],
      [_delta],
    ]);
    await _send(state);
    final original = _rows(state).single.content;
    await _send(state);
    expect(_rows(state).single.content, original);
  });

  for (final boundary in <BaseEvent>[
    _started,
    _finished,
    const RunErrorEvent(message: 'failed'),
  ]) {
    test('${boundary.eventType.value} clears state ownership', () async {
      final state = _state([
        [_snapshot, boundary, _delta],
      ]);
      await _send(state);
      expect(
        _rows(state).single.content,
        isNot(contains('Step 1 → completed')),
      );
    });
  }

  testWidgets('chat keeps the previous state row after a later run delta', (
    tester,
  ) async {
    final state = _state([
      [_started, _snapshot, _finished],
      [
        _started,
        _delta,
        const TextMessageStartEvent(messageId: 'second-response-marker'),
        const TextMessageContentEvent(
          messageId: 'second-response-marker',
          delta: 'second response observed',
        ),
        const TextMessageEndEvent(messageId: 'second-response-marker'),
        _finished,
      ],
      [_started, _snapshot, _delta, _finished],
    ]);
    await tester.pumpWidget(
      MaterialApp(
        home: ChangeNotifierProvider<ChatPageState>.value(
          value: state,
          child: const ChatPageView(),
        ),
      ),
    );
    state.sendMessage('first');
    await tester.runAsync(() => pumpEventQueue());
    expect(state.isLoading, isFalse);
    await tester.pumpAndSettle();
    final original = _rows(state).single.content;
    expect(find.text(original), findsOneWidget);
    state.sendMessage('second');
    await tester.runAsync(() => pumpEventQueue());
    expect(state.isLoading, isFalse);
    await tester.pumpAndSettle();
    expect(find.text(original), findsOneWidget);
    expect(find.textContaining('Step 1 → completed'), findsNothing);
    expect(find.text('second response observed'), findsOneWidget);
    state.sendMessage('third');
    await tester.runAsync(() => pumpEventQueue());
    expect(state.isLoading, isFalse);
    await tester.pumpAndSettle();
    expect(find.text(original), findsOneWidget);
    expect(find.textContaining('Step 1 → completed'), findsOneWidget);
  });
  test(
    'producer recovery clears prior state before the next run delta',
    () async {
      final state = _state([
        [
          _started,
          _snapshot,
          const RunErrorEvent(message: 'first run failed'),
          RunStartedEvent(threadId: 'thread', runId: 'next'),
          _delta,
          _snapshot,
          _delta,
          const RunFinishedEvent(threadId: 'thread', runId: 'next'),
        ],
      ]);
      await _send(state);
      final rows = _rows(state);
      expect(rows, hasLength(2));
      expect(rows.first.content, isNot(contains('Step 1 → completed')));
      expect('Step 1 → completed'.allMatches(rows.last.content), hasLength(1));
    },
  );

  testWidgets('a new multimodal request cannot update the prior state row', (
    tester,
  ) async {
    final state = MultimodalChatPageState(
      endpoint: EndpointConfig.availableEndpoints.firstWhere(
        (endpoint) => endpoint.path == 'vision',
      ),
      service: _Service([
        [_snapshot],
        [_delta, _snapshot, _delta, _finished],
      ]),
      filePicker: (_) async => PlatformFile(
        name: 'tiny.png',
        size: 1,
        bytes: Uint8List.fromList([1]),
      ),
    );
    addTearDown(state.dispose);
    await tester.pumpWidget(
      const MaterialApp(home: Scaffold(body: Text('host'))),
    );
    final context = tester.element(find.byType(Scaffold));
    await state.pickFile(['png'], context);
    state.sendMultimodal('first');
    await tester.runAsync(() => pumpEventQueue());
    final original = _rows(state).single.content;
    await state.pickFile(['png'], context);
    state.sendMultimodal('second');
    await tester.runAsync(() => pumpEventQueue());
    expect(state.isLoading, isFalse);
    final rows = _rows(state);
    expect(rows, hasLength(2));
    expect(rows.first.content, original);
    expect(rows.last.content, contains('Step 1 → completed'));
  });
}
