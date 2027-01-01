import 'dart:convert';

import 'package:ag_ui_example/models/chat_message.dart';
import 'package:ag_ui_example/models/endpoint_config.dart';
import 'package:ag_ui_example/pages/chat_page.dart';
import 'package:ag_ui_example/services/ag_ui_service.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

Map<String, dynamic> started(Map<String, dynamic> input) => {
  'type': 'RUN_STARTED',
  'threadId': input['threadId'],
  'runId': input['runId'],
};
Map<String, dynamic> finished(Map<String, dynamic> input) => {
  'type': 'RUN_FINISHED',
  'threadId': input['threadId'],
  'runId': input['runId'],
};

void main() {
  Future<void> check(
    List<Map<String, dynamic>> events,
    void Function(ChatPageState, List<Map<String, dynamic>>) verify,
  ) async {
    final requests = <Map<String, dynamic>>[];
    final state = ChatPageState(
      endpoint: EndpointConfig.availableEndpoints.first,
      service: AgUiService(
        httpClient: MockClient((request) async {
          final input = jsonDecode(request.body) as Map<String, dynamic>;
          requests.add(input);
          final response = [
            started(input),
            if (requests.length == 1) ...events,
            finished(input),
          ];
          return http.Response(
            response.map((event) => 'data: ${jsonEncode(event)}\n\n').join(),
            200,
            headers: {'content-type': 'text/event-stream'},
          );
        }),
      ),
    );
    addTearDown(state.dispose);
    state.sendMessage('first');
    await pumpEventQueue();
    expect(state.isLoading, isFalse);
    state.sendMessage('next');
    await pumpEventQueue();
    expect(requests, hasLength(2));
    verify(
      state,
      (requests.last['messages'] as List).cast<Map<String, dynamic>>(),
    );
  }

  test(
    'pre-start chunks survive matching start in display and next POST',
    () async {
      await check(
        [
          {'type': 'TEXT_MESSAGE_CHUNK', 'messageId': 'a', 'delta': 'hel'},
          {'type': 'TEXT_MESSAGE_START', 'messageId': 'a'},
          {'type': 'TEXT_MESSAGE_CONTENT', 'messageId': 'a', 'delta': 'lo'},
          {'type': 'TEXT_MESSAGE_END', 'messageId': 'a'},
          {'type': 'TEXT_MESSAGE_START', 'messageId': 'new'},
          {
            'type': 'TEXT_MESSAGE_CONTENT',
            'messageId': 'new',
            'delta': 'fresh',
          },
          {'type': 'TEXT_MESSAGE_END', 'messageId': 'new'},
        ],
        (state, history) {
          expect(
            state.messages.singleWhere((m) => m.id == 'a').content,
            'hello',
          );
          expect(
            history.singleWhere((m) => m['id'] == 'a')['content'],
            'hello',
          );
          expect(
            history.singleWhere((m) => m['id'] == 'new')['content'],
            'fresh',
          );
        },
      );
    },
  );

  for (final parent in [null, 'parent']) {
    test(
      'streamed proposal and result replay together, parent=$parent',
      () async {
        await check(
          [
            {
              'type': 'TOOL_CALL_START',
              'toolCallId': 'call',
              'toolCallName': 'calculate',
              if (parent != null) 'parentMessageId': parent,
              'metadata': {'call': 'kept'},
              'subagentRunId': 'child',
            },
            {'type': 'TOOL_CALL_ARGS', 'toolCallId': 'call', 'delta': '{"x":'},
            {'type': 'TOOL_CALL_ARGS', 'toolCallId': 'call', 'delta': '1}'},
            {'type': 'TOOL_CALL_END', 'toolCallId': 'call'},
            {'type': 'TEXT_MESSAGE_START', 'messageId': parent ?? 'call'},
            {
              'type': 'TEXT_MESSAGE_CONTENT',
              'messageId': parent ?? 'call',
              'delta': 'visible text',
            },
            {'type': 'TEXT_MESSAGE_END', 'messageId': parent ?? 'call'},
            {
              'type': 'TOOL_CALL_RESULT',
              'messageId': 'result',
              'toolCallId': 'call',
              'content': 'done',
            },
          ],
          (state, history) {
            final proposal = history.singleWhere(
              (m) => m['id'] == (parent ?? 'call'),
            );
            expect(proposal['role'], 'assistant');
            expect(proposal['content'], 'visible text');
            expect(proposal['subagentRunId'], 'child');
            final call = (proposal['toolCalls'] as List).single as Map;
            expect(call['id'], 'call');
            expect(call['metadata'], {'call': 'kept'});
            expect(call['function'], {
              'name': 'calculate',
              'arguments': '{"x":1}',
            });
            final result = history.singleWhere((m) => m['id'] == 'result');
            expect(result['role'], 'tool');
            expect(result['toolCallId'], 'call');
            expect(result['content'], 'done');
            expect(history.indexOf(result), history.indexOf(proposal) + 1);
          },
        );
      },
    );
  }

  test(
    'uncorrelated tool results remain display-only rather than orphan replay',
    () async {
      await check(
        [
          {
            'type': 'TOOL_CALL_RESULT',
            'messageId': 'result',
            'toolCallId': 'unknown',
            'content': 'done',
          },
        ],
        (state, history) {
          expect(
            state.messages
                .singleWhere((m) => m.type == ChatMessageType.tool)
                .toolResult,
            'done',
          );
          expect(history.where((m) => m['role'] == 'tool'), isEmpty);
        },
      );
    },
  );

  for (final role in ['user', 'reasoning']) {
    test(
      'tool fallback collision preserves existing $role wire message',
      () async {
        await check(
          [
            {
              'type': 'MESSAGES_SNAPSHOT',
              'messages': [
                {'id': 'call', 'role': role, 'content': 'existing'},
              ],
            },
            {
              'type': 'TOOL_CALL_START',
              'toolCallId': 'call',
              'toolCallName': 'calculate',
            },
            {'type': 'TOOL_CALL_ARGS', 'toolCallId': 'call', 'delta': '{}'},
            {'type': 'TOOL_CALL_END', 'toolCallId': 'call'},
            {
              'type': 'TOOL_CALL_RESULT',
              'messageId': 'result',
              'toolCallId': 'call',
              'content': 'done',
            },
          ],
          (state, history) {
            final existing = history.singleWhere((m) => m['id'] == 'call');
            expect(existing['role'], role);
            expect(existing['content'], 'existing');
            expect(history.where((m) => m['role'] == 'tool'), isEmpty);
          },
        );
      },
    );
  }

  for (final collision in ['parentless', 'user', 'reasoning', 'assistant']) {
    test('result ID collision preserves $collision wire history', () async {
      await check(
        [
          if (collision != 'parentless')
            {
              'type': 'MESSAGES_SNAPSHOT',
              'messages': [
                {'id': 'held', 'role': collision, 'content': 'existing'},
              ],
            },
          {
            'type': 'TOOL_CALL_START',
            'toolCallId': 'call',
            'toolCallName': 'calculate',
            if (collision != 'parentless') 'parentMessageId': 'proposal',
          },
          {'type': 'TOOL_CALL_ARGS', 'toolCallId': 'call', 'delta': '{}'},
          {'type': 'TOOL_CALL_END', 'toolCallId': 'call'},
          {
            'type': 'TOOL_CALL_RESULT',
            'messageId': collision == 'parentless' ? 'call' : 'held',
            'toolCallId': 'call',
            'content': 'done',
          },
        ],
        (state, history) {
          expect(
            history.where(
              (m) =>
                  m['id'] == (collision == 'parentless' ? 'call' : 'proposal'),
            ),
            isEmpty,
          );
          if (collision != 'parentless') {
            final held = history.singleWhere((m) => m['id'] == 'held');
            expect(held['role'], collision);
            expect(held['content'], 'existing');
          }
          expect(history.where((m) => m['role'] == 'tool'), isEmpty);
          expect(
            state.messages
                .singleWhere((m) => m.type == ChatMessageType.tool)
                .toolResult,
            'done',
          );
        },
      );
    });
  }

  for (final snapshotMode in ['proposal', 'replacement', 'empty']) {
    test(
      'full snapshots own tool results in the next POST, mode=$snapshotMode',
      () async {
        final proposal = {
          'id': 'proposal',
          'role': 'assistant',
          'toolCalls': [
            {
              'id': 'call',
              'type': 'function',
              'function': {'name': 'calculate', 'arguments': '{}'},
            },
          ],
        };
        await check(
          [
            {
              'type': 'MESSAGES_SNAPSHOT',
              'messages': [proposal],
            },
            {
              'type': 'TOOL_CALL_RESULT',
              'messageId': 'observed',
              'toolCallId': 'call',
              'content': 'old',
            },
            {
              'type': 'MESSAGES_SNAPSHOT',
              'messages': [
                if (snapshotMode != 'empty') proposal,
                if (snapshotMode == 'replacement')
                  {
                    'id': 'replacement',
                    'role': 'tool',
                    'toolCallId': 'call',
                    'content': 'authoritative',
                    'encryptedValue': 'cipher',
                    'metadata': {'snapshot': 'kept'},
                  },
              ],
            },
          ],
          (state, history) {
            expect(history.where((m) => m['id'] == 'observed'), isEmpty);
            final results = history.where((m) => m['role'] == 'tool');
            if (snapshotMode == 'replacement') {
              expect(results, hasLength(1));
              expect(results.single['id'], 'replacement');
              expect(results.single['content'], 'authoritative');
              expect(results.single['encryptedValue'], 'cipher');
              expect(results.single['metadata'], {'snapshot': 'kept'});
            } else {
              expect(results, isEmpty);
            }
            expect(
              history.where((m) => m['id'] == 'proposal'),
              snapshotMode == 'empty' ? isEmpty : hasLength(1),
            );
          },
        );
      },
    );
  }

  test('opaque thinking stays separate from visible delta in replay', () async {
    await check(
      [
        {
          'type': 'REASONING_MESSAGE_START',
          'messageId': 'reason',
          'role': 'reasoning',
        },
        {
          'type': 'MESSAGES_SNAPSHOT',
          'messages': [
            {
              'id': 'reason',
              'role': 'reasoning',
              'thinking': 'opaque',
              'encryptedValue': 'cipher',
              'metadata': {'snapshot': 'kept'},
            },
          ],
        },
        {
          'type': 'REASONING_MESSAGE_CONTENT',
          'messageId': 'reason',
          'delta': 'why',
        },
        {'type': 'REASONING_MESSAGE_END', 'messageId': 'reason'},
      ],
      (state, history) {
        expect(
          state.messages.singleWhere((m) => m.id == 'reason').content,
          'opaquewhy',
        );
        final reason = history.singleWhere((m) => m['id'] == 'reason');
        expect(reason['content'], 'why');
        expect(reason['thinking'], 'opaque');
        expect(reason['encryptedValue'], 'cipher');
        expect(reason['metadata'], {'snapshot': 'kept'});
      },
    );
  });
}
