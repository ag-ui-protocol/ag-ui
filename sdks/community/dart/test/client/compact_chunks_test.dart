import 'package:ag_ui/ag_ui.dart';
import 'package:test/test.dart';

import 'support/chunk_stream.dart';

const runStart = {'type': 'RUN_STARTED', 'threadId': 't', 'runId': 'r'};
const runFinish = {'type': 'RUN_FINISHED', 'threadId': 't', 'runId': 'r'};
Map<String, dynamic> start(String owner) => {
      'type': 'SUBAGENT_STARTED',
      'subagentRunId': owner,
      'name': 'worker',
    };
Map<String, dynamic> finish(String owner, {bool error = false}) => {
      'type': error ? 'SUBAGENT_ERROR' : 'SUBAGENT_FINISHED',
      'subagentRunId': owner,
      if (error) 'message': 'failed',
    };
Map<String, dynamic> chunk(
  String kind,
  String? id,
  String? owner, {
  String? delta = 'part',
  Map<String, dynamic> fields = const {},
}) =>
    {
      'type': '${kind}_CHUNK',
      if (id != null) (kind == 'TOOL_CALL' ? 'toolCallId' : 'messageId'): id,
      if (owner != null) 'subagentRunId': owner,
      if (delta != null) 'delta': delta,
      ...fields,
    };
List<String> types(List<BaseEvent> events) =>
    events.map((e) => e.type).toList();

void main() {
  for (final batch in [false, true]) {
    for (final error in [false, true]) {
      test(
          'parallel lanes close only terminal owner (batch=$batch error=$error)',
          () async {
        final result = await consumeChunks(
          [
            runStart,
            start('s'),
            start('q'),
            chunk('TEXT_MESSAGE', 'parent', null),
            chunk('TOOL_CALL', 'tool', 's', fields: {'toolCallName': 'lookup'}),
            chunk('REASONING_MESSAGE', 'reason', 'q'),
            finish('s', error: error),
            chunk('TEXT_MESSAGE', null, null, delta: 'parent continues'),
            chunk('REASONING_MESSAGE', null, 'q', delta: 'reason continues'),
            finish('q'),
            runFinish,
          ],
          batch: batch,
        );
        expect(result.errors, isEmpty);
        expect(types(result.events), [
          'RUN_STARTED',
          'SUBAGENT_STARTED',
          'SUBAGENT_STARTED',
          'TEXT_MESSAGE_START',
          'TEXT_MESSAGE_CONTENT',
          'TOOL_CALL_START',
          'TOOL_CALL_ARGS',
          'REASONING_MESSAGE_START',
          'REASONING_MESSAGE_CONTENT',
          'TOOL_CALL_END',
          if (error) 'SUBAGENT_ERROR' else 'SUBAGENT_FINISHED',
          'TEXT_MESSAGE_CONTENT',
          'REASONING_MESSAGE_CONTENT',
          'REASONING_MESSAGE_END',
          'SUBAGENT_FINISHED',
          'TEXT_MESSAGE_END',
          'RUN_FINISHED',
        ]);
        expect(
          result.events.whereType<ToolCallEndEvent>().single.subagentRunId,
          's',
        );
        expect(
          result.events
              .whereType<ReasoningMessageEndEvent>()
              .single
              .subagentRunId,
          'q',
        );
        expect(
          result.events.whereType<TextMessageContentEvent>().last.delta,
          'parent continues',
        );
      });
    }
  }

  test('parent tool result closes its lane, not the child caller lane',
      () async {
    final result = await consumeChunks([
      runStart,
      start('s'),
      {
        'type': 'TOOL_CALL_START',
        'toolCallId': 'c',
        'toolCallName': 'lookup',
        'subagentRunId': 's',
      },
      {'type': 'TOOL_CALL_ARGS', 'toolCallId': 'c', 'delta': '{}'},
      {'type': 'TOOL_CALL_END', 'toolCallId': 'c'},
      chunk('TEXT_MESSAGE', 'child', 's'),
      chunk('TEXT_MESSAGE', 'parent', null),
      {
        'type': 'TOOL_CALL_RESULT',
        'messageId': 'result',
        'toolCallId': 'c',
        'content': 'found',
      },
      chunk('TEXT_MESSAGE', null, 's', delta: 'child continues'),
      finish('s'),
      runFinish,
    ]);
    expect(result.errors, isEmpty);
    expect(types(result.events), [
      'RUN_STARTED',
      'SUBAGENT_STARTED',
      'TOOL_CALL_START',
      'TOOL_CALL_ARGS',
      'TOOL_CALL_END',
      'TEXT_MESSAGE_START',
      'TEXT_MESSAGE_CONTENT',
      'TEXT_MESSAGE_START',
      'TEXT_MESSAGE_CONTENT',
      'TEXT_MESSAGE_END',
      'TOOL_CALL_RESULT',
      'TEXT_MESSAGE_CONTENT',
      'TEXT_MESSAGE_END',
      'SUBAGENT_FINISHED',
      'RUN_FINISHED',
    ]);
    final parentEnd = result.events[9] as TextMessageEndEvent;
    expect(parentEnd.messageId, 'parent');
    expect(parentEnd.subagentRunId, isNull);
    final toolResult = result.events[10] as ToolCallResultEvent;
    expect(toolResult.messageId, 'result');
    expect(toolResult.toolCallId, 'c');
    expect(toolResult.subagentRunId, isNull);
    expect(toolResult.content, 'found');
    final continuation = result.events[11] as TextMessageContentEvent;
    expect(continuation.messageId, 'child');
    expect(continuation.subagentRunId, 's');
    expect(continuation.delta, 'child continues');
    final childEnd = result.events[12] as TextMessageEndEvent;
    expect(childEnd.messageId, 'child');
    expect(childEnd.subagentRunId, 's');
  });

  test('untagged reasoning end inherits the span owner, not message owner',
      () async {
    final result = await consumeChunks([
      runStart,
      start('s'),
      {'type': 'REASONING_START', 'messageId': 'span', 'subagentRunId': 's'},
      chunk('REASONING_MESSAGE', 'span', null),
      chunk('REASONING_MESSAGE', 'inner', 's'),
      {'type': 'REASONING_END', 'messageId': 'span'},
      chunk('REASONING_MESSAGE', null, null, delta: 'parent continues'),
      finish('s'),
      runFinish,
    ]);
    expect(result.errors, isEmpty);
    expect(types(result.events), [
      'RUN_STARTED',
      'SUBAGENT_STARTED',
      'REASONING_START',
      'REASONING_MESSAGE_START',
      'REASONING_MESSAGE_CONTENT',
      'REASONING_MESSAGE_START',
      'REASONING_MESSAGE_CONTENT',
      'REASONING_MESSAGE_END',
      'REASONING_END',
      'REASONING_MESSAGE_CONTENT',
      'SUBAGENT_FINISHED',
      'REASONING_MESSAGE_END',
      'RUN_FINISHED',
    ]);
    final childEnd = result.events[7] as ReasoningMessageEndEvent;
    expect(childEnd.messageId, 'inner');
    expect(childEnd.subagentRunId, 's');
    final spanEnd = result.events[8] as ReasoningEndEvent;
    expect(spanEnd.messageId, 'span');
    expect(spanEnd.subagentRunId, isNull);
    final continuation = result.events[9] as ReasoningMessageContentEvent;
    expect(continuation.messageId, 'span');
    expect(continuation.subagentRunId, isNull);
    expect(continuation.delta, 'parent continues');
    final parentEnd = result.events[11] as ReasoningMessageEndEvent;
    expect(parentEnd.messageId, 'span');
    expect(parentEnd.subagentRunId, isNull);
  });

  test('conflicting span end is rejected before flushing a sibling lane',
      () async {
    final result = await consumeChunks([
      runStart,
      start('s'),
      start('q'),
      {'type': 'REASONING_START', 'messageId': 'span', 'subagentRunId': 's'},
      chunk('REASONING_MESSAGE', 'inner', 's'),
      chunk('TEXT_MESSAGE', 'sibling', 'q'),
      {'type': 'REASONING_END', 'messageId': 'span', 'subagentRunId': 'q'},
      finish('s'),
      finish('q'),
      runFinish,
    ]);
    expect(result.errors.single, isA<ValidationError>());
    expect((result.errors.single as ValidationError).field, 'subagentRunId');
    expect(types(result.events), [
      'RUN_STARTED',
      'SUBAGENT_STARTED',
      'SUBAGENT_STARTED',
      'REASONING_START',
      'REASONING_MESSAGE_START',
      'REASONING_MESSAGE_CONTENT',
      'TEXT_MESSAGE_START',
      'TEXT_MESSAGE_CONTENT',
    ]);
  });

  test('closed reasoning span ID may reopen for another owner', () async {
    final result = await consumeChunks([
      runStart,
      start('s'),
      start('q'),
      {'type': 'REASONING_START', 'messageId': 'span', 'subagentRunId': 's'},
      {'type': 'REASONING_END', 'messageId': 'span'},
      {'type': 'REASONING_START', 'messageId': 'span', 'subagentRunId': 'q'},
      chunk('REASONING_MESSAGE', 'sibling', 'q'),
      {'type': 'REASONING_END', 'messageId': 'span'},
      finish('s'),
      finish('q'),
      runFinish,
    ]);
    expect(result.errors, isEmpty);
    final childEnd = result.events.whereType<ReasoningMessageEndEvent>().single;
    expect(childEnd.messageId, 'sibling');
    expect(childEnd.subagentRunId, 'q');
    expect(types(result.events).sublist(8, 10), [
      'REASONING_MESSAGE_END',
      'REASONING_END',
    ]);
  });

  // The malformed event must fail before emitting a synthetic successful END
  // for the otherwise valid pending stream in the claimed owner lane.
  for (final batch in [false, true]) {
    for (final (kind, opener, idField, extra) in [
      (
        'TEXT_MESSAGE',
        'TEXT_MESSAGE_START',
        'messageId',
        {'role': 'assistant'}
      ),
      (
        'REASONING_MESSAGE',
        'REASONING_MESSAGE_START',
        'messageId',
        {'role': 'reasoning'}
      ),
      (
        'TOOL_CALL',
        'TOOL_CALL_START',
        'toolCallId',
        {'toolCallName': 'lookup'}
      ),
    ]) {
      for (final suffix in [
        'START',
        if (kind == 'TOOL_CALL') 'ARGS' else 'CONTENT',
        'END',
        'CHUNK',
      ]) {
        test('ownership preflight $kind $suffix (batch=$batch)', () async {
          final bad = {
            'type': '${kind}_$suffix',
            idField: 'owned',
            'subagentRunId': 's',
            if (suffix == 'START' ||
                (suffix == 'CHUNK' && kind != 'REASONING_MESSAGE'))
              ...extra,
            if (suffix == 'CONTENT' || suffix == 'ARGS' || suffix == 'CHUNK')
              'delta': 'invalid',
          };
          final result = await consumeChunks(
            [
              runStart,
              start('s'),
              {'type': opener, idField: 'owned', ...extra},
              chunk('TEXT_MESSAGE', 'innocent', 's'),
              bad,
              finish('s'),
              runFinish,
            ],
            batch: batch,
          );
          expect(
            (result.errors.single as ValidationError).field,
            'subagentRunId',
          );
          expect(types(result.events), [
            'RUN_STARTED',
            'SUBAGENT_STARTED',
            opener,
            'TEXT_MESSAGE_START',
            'TEXT_MESSAGE_CONTENT',
          ]);
        });
      }
    }
  }

  test('ownership preflight rejects untagged child-only step finish', () async {
    final result = await consumeChunks([
      runStart,
      start('s'),
      {'type': 'STEP_STARTED', 'stepName': 'plan', 'subagentRunId': 's'},
      chunk('TEXT_MESSAGE', 'innocent', null),
      {'type': 'STEP_FINISHED', 'stepName': 'plan'},
      finish('s'),
      runFinish,
    ]);
    expect((result.errors.single as ValidationError).field, 'subagentRunId');
    expect(types(result.events), [
      'RUN_STARTED',
      'SUBAGENT_STARTED',
      'STEP_STARTED',
      'TEXT_MESSAGE_START',
      'TEXT_MESSAGE_CONTENT',
    ]);
  });

  test('ownership preflight allows matching same-name root and child steps',
      () async {
    final result = await consumeChunks([
      runStart,
      start('s'),
      {'type': 'STEP_STARTED', 'stepName': 'plan', 'subagentRunId': 's'},
      {'type': 'STEP_STARTED', 'stepName': 'plan'},
      chunk('TEXT_MESSAGE', 'parent', null),
      {'type': 'STEP_FINISHED', 'stepName': 'plan'},
      {'type': 'STEP_FINISHED', 'stepName': 'plan', 'subagentRunId': 's'},
      finish('s'),
      runFinish,
    ]);
    expect(result.errors, isEmpty);
    expect(types(result.events), [
      'RUN_STARTED',
      'SUBAGENT_STARTED',
      'STEP_STARTED',
      'STEP_STARTED',
      'TEXT_MESSAGE_START',
      'TEXT_MESSAGE_CONTENT',
      'TEXT_MESSAGE_END',
      'STEP_FINISHED',
      'STEP_FINISHED',
      'SUBAGENT_FINISHED',
      'RUN_FINISHED',
    ]);
    expect(
      result.events.whereType<StepFinishedEvent>().map((e) => e.subagentRunId),
      [null, 's'],
    );
  });

  test('ownership preflight rejects invalid root finish before flushing lanes',
      () async {
    final result = await consumeChunks([
      runStart,
      chunk('TEXT_MESSAGE', 'innocent', null),
      {'type': 'RUN_FINISHED', 'threadId': 't', 'runId': 'other'},
      runFinish,
    ]);
    expect((result.errors.single as ValidationError).field, 'runId');
    expect(
      types(result.events),
      ['RUN_STARTED', 'TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT'],
    );
  });

  test(
      'ownership preflight rejects unknown child terminal before flushing its lane',
      () async {
    final result = await consumeChunks([
      runStart,
      chunk('TEXT_MESSAGE', 'innocent', 'unannounced'),
      finish('unannounced'),
      runFinish,
    ]);
    expect((result.errors.single as ValidationError).field, 'subagentRunId');
    expect(
      types(result.events),
      ['RUN_STARTED', 'TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT'],
    );
  });

  test('same-owner kind switch closes prior stream before opening next',
      () async {
    final result = await consumeChunks([
      runStart,
      start('s'),
      chunk('TEXT_MESSAGE', 'm', 's'),
      chunk('TOOL_CALL', 'c', 's', fields: {'toolCallName': 'lookup'}),
      chunk('REASONING_MESSAGE', 'n', 's'),
      finish('s'),
      runFinish,
    ]);
    expect(result.errors, isEmpty);
    expect(types(result.events).sublist(2, 10), [
      'TEXT_MESSAGE_START',
      'TEXT_MESSAGE_CONTENT',
      'TEXT_MESSAGE_END',
      'TOOL_CALL_START',
      'TOOL_CALL_ARGS',
      'TOOL_CALL_END',
      'REASONING_MESSAGE_START',
      'REASONING_MESSAGE_CONTENT',
    ]);
  });

  for (final kind in ['TEXT_MESSAGE', 'TOOL_CALL', 'REASONING_MESSAGE']) {
    final fields =
        kind == 'TOOL_CALL' ? {'toolCallName': 'lookup'} : <String, dynamic>{};
    test('$kind infers sole owner with omitted ID and tag', () async {
      final result = await consumeChunks([
        runStart,
        start('s'),
        chunk(kind, 'entity', 's', fields: fields),
        chunk(kind, null, null, delta: 'continued'),
        finish('s'),
        runFinish,
      ]);
      expect(result.errors, isEmpty);
      expect(result.events[4].toJson()['subagentRunId'], 's');
      expect(result.events[4].toJson()['delta'], 'continued');
    });
    test('$kind resolves ID before parent preference', () async {
      final result = await consumeChunks([
        runStart,
        start('s'),
        chunk(kind, 'parent', null, fields: fields),
        chunk(kind, 'child', 's', fields: fields),
        chunk(kind, 'child', null),
        finish('s'),
        runFinish,
      ]);
      expect(result.errors, isEmpty);
      expect(result.events[6].toJson()['subagentRunId'], 's');
    });
    test('$kind rejects ambiguous omitted ownership', () async {
      final result = await consumeChunks([
        runStart,
        start('s'),
        start('q'),
        chunk(kind, 'a', 's', fields: fields),
        chunk(kind, 'b', 'q', fields: fields),
        chunk(kind, null, null, delta: 'disputed'),
        finish('s'),
        finish('q'),
        runFinish,
      ]);
      expect(result.errors.single, isA<ValidationError>());
      expect((result.errors.single as ValidationError).field, 'subagentRunId');
      expect(
        result.events.any((event) => event.toJson()['delta'] == 'disputed'),
        isFalse,
      );
      expect(types(result.events), isNot(contains('RUN_FINISHED')));
    });
    test('$kind rejects conflicting continuation owner', () async {
      final result = await consumeChunks([
        runStart,
        start('s'),
        start('q'),
        chunk(kind, 'a', 's', fields: fields),
        chunk(kind, 'a', 'q', delta: 'disputed'),
        finish('s'),
        finish('q'),
        runFinish,
      ]);
      expect(result.errors.single, isA<ValidationError>());
      expect((result.errors.single as ValidationError).field, 'subagentRunId');
      expect(
        result.events.any((event) => event.toJson()['delta'] == 'disputed'),
        isFalse,
      );
    });
    test('$kind rejects continuation without opener', () async {
      final result =
          await consumeChunks([runStart, chunk(kind, null, null), runFinish]);
      expect(result.errors.single, isA<ValidationError>());
    });
  }

  for (final fields in [
    {'role': 'user'},
    {'name': 'changed'},
  ]) {
    test('text continuation rejects changed ${fields.keys.single}', () async {
      final result = await consumeChunks([
        runStart,
        chunk('TEXT_MESSAGE', 'm', null),
        chunk('TEXT_MESSAGE', null, null, fields: fields),
        runFinish,
      ]);
      expect(result.errors.single, isA<ValidationError>());
    });
  }
  for (final fields in [
    {'toolCallName': 'changed'},
    {'parentMessageId': 'changed'},
  ]) {
    test('tool continuation rejects changed ${fields.keys.single}', () async {
      final result = await consumeChunks([
        runStart,
        chunk('TOOL_CALL', 'c', null, fields: {'toolCallName': 'lookup'}),
        chunk('TOOL_CALL', null, null, fields: fields),
        runFinish,
      ]);
      expect(result.errors.single, isA<ValidationError>());
    });
  }

  test('metadata and rawEvent stay with their chunks, not a previous END',
      () async {
    final result = await consumeChunks([
      runStart,
      chunk(
        'TEXT_MESSAGE',
        'a',
        null,
        fields: {
          'metadata': {'a': 1},
          'rawEvent': {'provider': 1},
        },
      ),
      chunk(
        'TEXT_MESSAGE',
        'b',
        null,
        delta: null,
        fields: {
          'metadata': {'b': 2},
        },
      ),
      chunk(
        'TEXT_MESSAGE',
        null,
        null,
        delta: null,
        fields: {'rawEvent': false},
      ),
      runFinish,
    ]);
    expect(result.errors, isEmpty);
    final wire = result.events.map((e) => e.toJson()).toList();
    expect(wire[1]['metadata'], {'a': 1});
    expect(wire[1].containsKey('rawEvent'), isFalse);
    expect(wire[2]['rawEvent'], {'provider': 1});
    expect(wire[3], {'type': 'TEXT_MESSAGE_END', 'messageId': 'a'});
    expect(wire[4]['metadata'], {'b': 2});
    expect(wire[5]['delta'], '');
    expect(wire[5]['rawEvent'], false);
  });

  for (final kind in ['TEXT_MESSAGE', 'TOOL_CALL', 'REASONING_MESSAGE']) {
    test('$kind metadata opener needs no extra content carrier', () async {
      final result = await consumeChunks([
        runStart,
        chunk(
          kind,
          'm',
          null,
          delta: null,
          fields: {
            if (kind == 'TOOL_CALL') 'toolCallName': 'lookup',
            'metadata': {'phase': 'open'},
          },
        ),
        chunk(
          kind,
          null,
          null,
          delta: null,
          fields: {
            'metadata': {'phase': 'continue'},
          },
        ),
        runFinish,
      ]);
      expect(result.errors, isEmpty);
      expect(types(result.events), [
        'RUN_STARTED',
        '${kind}_START',
        if (kind == 'TOOL_CALL') 'TOOL_CALL_ARGS' else '${kind}_CONTENT',
        '${kind}_END',
        'RUN_FINISHED',
      ]);
      expect(result.events[1].metadata, {'phase': 'open'});
      expect(result.events[2].metadata, {'phase': 'continue'});
      expect(result.events[2].toJson()['delta'], '');
    });
  }

  test('snapshot boundary closes all lanes before replay', () async {
    final result = await consumeChunks([
      runStart,
      start('s'),
      chunk('TEXT_MESSAGE', 'a', null),
      chunk('REASONING_MESSAGE', 'b', 's'),
      {'type': 'MESSAGES_SNAPSHOT', 'messages': <Object>[]},
      chunk('TEXT_MESSAGE', 'replay', null),
      finish('s'),
      runFinish,
    ]);
    expect(result.errors, isEmpty);
    expect(types(result.events).sublist(6, 9), [
      'TEXT_MESSAGE_END',
      'REASONING_MESSAGE_END',
      'MESSAGES_SNAPSHOT',
    ]);
  });

  test('explicit events close their own lane and preserve sibling chunks',
      () async {
    final result = await consumeChunks([
      runStart,
      start('s'),
      chunk('TEXT_MESSAGE', 'a', 's'),
      {
        'type': 'TEXT_MESSAGE_START',
        'messageId': 'parent',
        'role': 'assistant',
      },
      chunk('TEXT_MESSAGE', null, 's'),
      finish('s'),
      // Sequence verification rejects RUN_FINISHED while the parent text
      // message is still open, so close it explicitly.
      {'type': 'TEXT_MESSAGE_END', 'messageId': 'parent'},
      runFinish,
    ]);
    expect(result.errors, isEmpty);
    expect(types(result.events).sublist(3, 8), [
      'TEXT_MESSAGE_CONTENT',
      'TEXT_MESSAGE_START',
      'TEXT_MESSAGE_CONTENT',
      'TEXT_MESSAGE_END',
      'SUBAGENT_FINISHED',
    ]);
  });

  test('untagged child content closes its own lane, not parent text', () async {
    final result = await consumeChunks([
      runStart,
      start('s'),
      {
        'type': 'TEXT_MESSAGE_START',
        'messageId': 'explicit-child',
        'role': 'assistant',
        'subagentRunId': 's',
      },
      chunk('REASONING_MESSAGE', 'child-reasoning', 's'),
      chunk('TEXT_MESSAGE', 'parent', null),
      {
        'type': 'TEXT_MESSAGE_CONTENT',
        'messageId': 'explicit-child',
        'delta': 'explicit content',
      },
      chunk('TEXT_MESSAGE', null, null, delta: 'parent continues'),
      {'type': 'TEXT_MESSAGE_END', 'messageId': 'explicit-child'},
      finish('s'),
      runFinish,
    ]);
    expect(result.errors, isEmpty);
    final events = result.events;
    final reasoningEnd =
        events.indexWhere((e) => e is ReasoningMessageEndEvent);
    final explicitContent = events.indexWhere(
      (e) => e is TextMessageContentEvent && e.messageId == 'explicit-child',
    );
    expect(reasoningEnd, explicitContent - 1);
    expect(events[reasoningEnd].toJson()['subagentRunId'], 's');
    expect(events[explicitContent].toJson()['subagentRunId'], isNull);
    expect(
      events.whereType<TextMessageContentEvent>().last.messageId,
      'parent',
    );
    expect(
      events.whereType<TextMessageContentEvent>().last.delta,
      'parent continues',
    );
    expect(events[events.length - 2].toJson()['messageId'], 'parent');
  });

  for (final error in [false, true]) {
    test('a tool inherits its child message lane (error=$error)', () async {
      final result = await consumeChunks(
        [
          runStart,
          start('s'),
          chunk('TEXT_MESSAGE', 'child', 's'),
          chunk('TEXT_MESSAGE', 'parent', null),
          chunk(
            'TOOL_CALL',
            'tool',
            null,
            fields: {'toolCallName': 'lookup', 'parentMessageId': 'child'},
          ),
          chunk('TOOL_CALL', 'tool', null, delta: 'arguments continue'),
          finish('s', error: error),
          chunk('TEXT_MESSAGE', null, null, delta: 'parent continues'),
          runFinish,
        ],
        batch: true,
      );
      expect(result.errors, isEmpty);
      final events = result.events;
      final toolEnd = events.whereType<ToolCallEndEvent>().single;
      final terminal = events.indexWhere(
        (e) => e is SubagentFinishedEvent || e is SubagentErrorEvent,
      );
      expect(events[terminal - 1], same(toolEnd));
      expect(toolEnd.subagentRunId, 's');
      expect(events.whereType<ToolCallStartEvent>().single.subagentRunId, 's');
      expect(
        events.whereType<ToolCallArgsEvent>().last.delta,
        'arguments continue',
      );
      expect(
        events.whereType<TextMessageContentEvent>().last.delta,
        'parent continues',
      );
      expect(events[events.length - 2].toJson()['messageId'], 'parent');
    });
  }

  for (final fail in [false, true]) {
    test('source ${fail ? 'error' : 'EOF'} never fabricates END', () async {
      final result = await consumeChunks(
        [
          runStart,
          chunk('TEXT_MESSAGE', 'a', null),
        ],
        fail: fail,
      );
      expect(
        types(result.events),
        ['RUN_STARTED', 'TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT'],
      );
      expect(result.errors.length, fail ? 1 : 0);
    });
  }

  // JavaScript forwarding may already have buffered content when START reaches
  // the outer listener. Cancellation must still never fabricate a stream END.
  test('cancellation with an open chunk lane never fabricates END', () async {
    final token = CancelToken();
    final result = await consumeChunks(
      [
        runStart,
        chunk('TEXT_MESSAGE', 'a', null),
      ],
      batch: true,
      cancelToken: token,
      onEvent: (event) {
        if (event is TextMessageStartEvent) {
          token.cancel();
        }
      },
    );
    expect(token.isCancelled, isTrue);
    expect(types(result.events).take(2), ['RUN_STARTED', 'TEXT_MESSAGE_START']);
    expect(types(result.events), isNot(contains('TEXT_MESSAGE_END')));
    expect(types(result.events), isNot(contains('RUN_FINISHED')));
    expect(result.errors.every((error) => error is CancellationError), isTrue);
  });

  test(
    'VM cancellation stops within one chunk expansion',
    () async {
      final token = CancelToken();
      final result = await consumeChunks(
        [runStart, chunk('TEXT_MESSAGE', 'a', null)],
        batch: true,
        cancelToken: token,
        onEvent: (event) {
          if (event is TextMessageStartEvent) {
            token.cancel();
          }
        },
      );
      expect(types(result.events), ['RUN_STARTED', 'TEXT_MESSAGE_START']);
      expect(result.errors, [isA<CancellationError>()]);
    },
    testOn: 'vm',
  );

  test('run error closes lanes before reset and next replayed run', () async {
    final result = await consumeChunks([
      runStart,
      chunk('TEXT_MESSAGE', 'm', null),
      {'type': 'RUN_ERROR', 'message': 'failed'},
      runStart,
      chunk('TEXT_MESSAGE', 'm', null, delta: 'replayed'),
      runFinish,
    ]);
    expect(result.errors, isEmpty);
    expect(types(result.events), [
      'RUN_STARTED',
      'TEXT_MESSAGE_START',
      'TEXT_MESSAGE_CONTENT',
      'TEXT_MESSAGE_END',
      'RUN_ERROR',
      'RUN_STARTED',
      'TEXT_MESSAGE_START',
      'TEXT_MESSAGE_CONTENT',
      'TEXT_MESSAGE_END',
      'RUN_FINISHED',
    ]);
  });

  test('omitted owner prefers open parent lane over child lanes', () async {
    final result = await consumeChunks([
      runStart,
      start('s'),
      chunk('TEXT_MESSAGE', 'parent', null),
      chunk('TEXT_MESSAGE', 'child', 's'),
      chunk('TEXT_MESSAGE', null, null),
      finish('s'),
      runFinish,
    ]);
    expect(result.errors, isEmpty);
    final continuation = result.events[6] as TextMessageContentEvent;
    expect(continuation.messageId, 'parent');
    expect(continuation.subagentRunId, isNull);
  });

  test('tool owner cannot conflict with parent-message ownership', () async {
    final result = await consumeChunks(
      [
        runStart,
        start('s'),
        chunk('TEXT_MESSAGE', 'm', 's'),
        chunk(
          'TOOL_CALL',
          'c',
          'q',
          fields: {'toolCallName': 'lookup', 'parentMessageId': 'm'},
        ),
        runFinish,
      ],
      batch: true,
    );
    expect(result.errors.single, isA<ValidationError>());
    expect(types(result.events), isNot(contains('TOOL_CALL_START')));
  });

  test('snake-case owner and tool opener aliases retain ownership', () async {
    final result = await consumeChunks([
      runStart,
      start('s'),
      {
        'type': 'TOOL_CALL_CHUNK',
        'tool_call_id': 'c',
        'tool_call_name': 'lookup',
        'subagent_run_id': 's',
        'delta': '{}',
      },
      {'type': 'TOOL_CALL_CHUNK', 'delta': '', 'subagent_run_id': 's'},
      finish('s'),
      runFinish,
    ]);
    expect(result.errors, isEmpty);
    expect(result.events.whereType<ToolCallArgsEvent>().last.delta, '');
    expect(
      result.events.whereType<ToolCallEndEvent>().single.subagentRunId,
      's',
    );
  });

  for (final field in [
    'role',
    'messageId',
    'subagentRunId',
    'delta',
    'name',
    'metadata',
    'timestamp',
    'rawEvent',
  ]) {
    test('optional-null $field retains codec compatibility', () async {
      final result = await consumeChunks([
        runStart,
        start('s'),
        chunk('TEXT_MESSAGE', 'm', 's'),
        chunk('TEXT_MESSAGE', null, null, fields: {field: null}),
        finish('s'),
        runFinish,
      ]);
      expect(result.errors, isEmpty);
      expect(
        result.events.whereType<TextMessageEndEvent>().single.subagentRunId,
        's',
      );
      final content =
          result.events.whereType<TextMessageContentEvent>().toList();
      expect(content.length, field == 'delta' ? 1 : 2);
      expect(content.last.subagentRunId, 's');
    });
  }

  test(
      'null opener role and tool parent use established compatibility defaults',
      () async {
    final result = await consumeChunks([
      runStart,
      chunk('TEXT_MESSAGE', 'm', null, fields: {'role': null}),
      chunk(
        'TOOL_CALL',
        'c',
        null,
        fields: {'toolCallName': 'lookup', 'parentMessageId': null},
      ),
      chunk(
        'TOOL_CALL',
        null,
        null,
        fields: {'parentMessageId': null, 'subagentRunId': null},
      ),
      runFinish,
    ]);
    expect(result.errors, isEmpty);
    expect(
      result.events.whereType<TextMessageStartEvent>().single.role,
      TextMessageRole.assistant,
    );
    expect(
      result.events.whereType<ToolCallStartEvent>().single.parentMessageId,
      isNull,
    );
  });

  test('unknown role is not converted to assistant by expansion', () async {
    final result = await consumeChunks([
      runStart,
      chunk('TEXT_MESSAGE', 'm', null, fields: {'role': 'invalid-role'}),
      runFinish,
    ]);
    expect(result.errors.single, isA<DecodingError>());
    expect(types(result.events), ['RUN_STARTED']);
  });

  test('malformed cipher-bearing chunk does not disclose payload', () async {
    const secret = 'compact-secret-marker';
    final result = await consumeChunks(
      [
        runStart,
        chunk(
          'TEXT_MESSAGE',
          'm',
          null,
          fields: {
            'role': 'unknown',
            'rawEvent': {'encryptedValue': secret},
          },
        ),
        runFinish,
      ],
      batch: true,
    );
    final error = result.errors.single as DecodingError;
    expect(error.actualValue, isNull);
    expect(error.toString(), isNot(contains(secret)));
  });

  test('concurrent requests and reused client never share pending lanes',
      () async {
    final client = AgUiClient(
      config: AgUiClientConfig(baseUrl: 'http://localhost', maxRetries: 0),
      httpClient: ChunkHttpClient(
        [runStart, chunk('TEXT_MESSAGE', 'm', null), runFinish],
      ),
    );
    try {
      final rounds = await Future.wait([
        consumeChunks([], client: client, runId: 'first'),
        consumeChunks([], client: client, runId: 'second'),
      ]);
      final later = await consumeChunks([], client: client);
      for (final result in [...rounds, later]) {
        expect(result.errors, isEmpty);
        expect(types(result.events), [
          'RUN_STARTED',
          'TEXT_MESSAGE_START',
          'TEXT_MESSAGE_CONTENT',
          'TEXT_MESSAGE_END',
          'RUN_FINISHED',
        ]);
      }
    } finally {
      await client.close();
    }
  });
}
