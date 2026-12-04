import 'package:ag_ui/ag_ui.dart';
import 'package:test/test.dart';

// These probes describe the Dart SDK's public compatibility surface, including
// deprecated variants. They are not the canonical 1.0 event inventory.
// ignore_for_file: deprecated_member_use_from_same_package

// Consumer switches deliberately have no default: a new public variant requires
// a source migration even when existing constructors remain compatible.
String _eventTypeName(EventType type) => switch (type) {
      EventType.textMessageStart => 'TextMessageStartEvent',
      EventType.textMessageContent => 'TextMessageContentEvent',
      EventType.textMessageEnd => 'TextMessageEndEvent',
      EventType.textMessageChunk => 'TextMessageChunkEvent',
      EventType.thinkingTextMessageStart => 'ThinkingTextMessageStartEvent',
      EventType.thinkingTextMessageContent => 'ThinkingTextMessageContentEvent',
      EventType.thinkingTextMessageEnd => 'ThinkingTextMessageEndEvent',
      EventType.toolCallStart => 'ToolCallStartEvent',
      EventType.toolCallArgs => 'ToolCallArgsEvent',
      EventType.toolCallEnd => 'ToolCallEndEvent',
      EventType.toolCallChunk => 'ToolCallChunkEvent',
      EventType.toolCallResult => 'ToolCallResultEvent',
      EventType.thinkingStart => 'ThinkingStartEvent',
      EventType.thinkingContent => 'ThinkingContentEvent',
      EventType.thinkingEnd => 'ThinkingEndEvent',
      EventType.stateSnapshot => 'StateSnapshotEvent',
      EventType.stateDelta => 'StateDeltaEvent',
      EventType.messagesSnapshot => 'MessagesSnapshotEvent',
      EventType.activitySnapshot => 'ActivitySnapshotEvent',
      EventType.activityDelta => 'ActivityDeltaEvent',
      EventType.raw => 'RawEvent',
      EventType.custom => 'CustomEvent',
      EventType.runStarted => 'RunStartedEvent',
      EventType.runFinished => 'RunFinishedEvent',
      EventType.runError => 'RunErrorEvent',
      EventType.stepStarted => 'StepStartedEvent',
      EventType.stepFinished => 'StepFinishedEvent',
      EventType.reasoningStart => 'ReasoningStartEvent',
      EventType.reasoningMessageStart => 'ReasoningMessageStartEvent',
      EventType.reasoningMessageContent => 'ReasoningMessageContentEvent',
      EventType.reasoningMessageEnd => 'ReasoningMessageEndEvent',
      EventType.reasoningMessageChunk => 'ReasoningMessageChunkEvent',
      EventType.reasoningEnd => 'ReasoningEndEvent',
      EventType.reasoningEncryptedValue => 'ReasoningEncryptedValueEvent',
      EventType.subagentStarted => 'SubagentStartedEvent',
      EventType.subagentFinished => 'SubagentFinishedEvent',
      EventType.subagentError => 'SubagentErrorEvent',
    };

String _baseEventName(BaseEvent event) => switch (event) {
      TextMessageStartEvent() => 'TextMessageStartEvent',
      TextMessageContentEvent() => 'TextMessageContentEvent',
      TextMessageEndEvent() => 'TextMessageEndEvent',
      TextMessageChunkEvent() => 'TextMessageChunkEvent',
      ThinkingStartEvent() => 'ThinkingStartEvent',
      ThinkingContentEvent() => 'ThinkingContentEvent',
      ThinkingEndEvent() => 'ThinkingEndEvent',
      ThinkingTextMessageStartEvent() => 'ThinkingTextMessageStartEvent',
      ThinkingTextMessageContentEvent() => 'ThinkingTextMessageContentEvent',
      ThinkingTextMessageEndEvent() => 'ThinkingTextMessageEndEvent',
      ToolCallStartEvent() => 'ToolCallStartEvent',
      ToolCallArgsEvent() => 'ToolCallArgsEvent',
      ToolCallEndEvent() => 'ToolCallEndEvent',
      ToolCallChunkEvent() => 'ToolCallChunkEvent',
      ToolCallResultEvent() => 'ToolCallResultEvent',
      StateSnapshotEvent() => 'StateSnapshotEvent',
      StateDeltaEvent() => 'StateDeltaEvent',
      MessagesSnapshotEvent() => 'MessagesSnapshotEvent',
      ActivitySnapshotEvent() => 'ActivitySnapshotEvent',
      ActivityDeltaEvent() => 'ActivityDeltaEvent',
      RawEvent() => 'RawEvent',
      CustomEvent() => 'CustomEvent',
      RunStartedEvent() => 'RunStartedEvent',
      RunFinishedEvent() => 'RunFinishedEvent',
      RunErrorEvent() => 'RunErrorEvent',
      StepStartedEvent() => 'StepStartedEvent',
      StepFinishedEvent() => 'StepFinishedEvent',
      ReasoningStartEvent() => 'ReasoningStartEvent',
      ReasoningMessageStartEvent() => 'ReasoningMessageStartEvent',
      ReasoningMessageContentEvent() => 'ReasoningMessageContentEvent',
      ReasoningMessageEndEvent() => 'ReasoningMessageEndEvent',
      ReasoningMessageChunkEvent() => 'ReasoningMessageChunkEvent',
      ReasoningEndEvent() => 'ReasoningEndEvent',
      ReasoningEncryptedValueEvent() => 'ReasoningEncryptedValueEvent',
      SubagentStartedEvent() => 'SubagentStartedEvent',
      SubagentFinishedEvent() => 'SubagentFinishedEvent',
      SubagentErrorEvent() => 'SubagentErrorEvent',
    };

String? _messageId(Message message) => message.id;

void main() {
  group('public API compatibility', () {
    test('const construction and constructor tear-offs remain valid', () {
      const message = UserMessage.fromContent(
        id: 'u1',
        messageContent: TextContent('hello'),
      );
      expect(message.content, 'hello');

      const UserMessage Function({required String id, required String content})
          userConstructor = UserMessage.new;
      final constructed = userConstructor(id: 'u2', content: 'tear-off');
      expect(constructed.content, 'tear-off');
      expect(message.copyWith().content, 'hello');
    });

    test('nullable Message.id typing and sentinel clearing are preserved', () {
      const message = UserMessage.fromContent(
        id: 'u1',
        messageContent: TextContent('hello'),
        name: 'named',
        encryptedValue: 'cipher',
      );
      final id = _messageId(message);
      expect(id, 'u1');
      const Message activity = ActivityMessage(
        id: null,
        activityType: 'test',
        activityContent: {},
      );
      expect(_messageId(activity), isNull);
      expect(message.copyWith().name, 'named');
      expect(message.copyWith(name: null).name, isNull);
      expect(message.copyWith(encryptedValue: null).encryptedValue, isNull);
    });

    test('roles, defaults, and unknown fields follow the base contract', () {
      expect(MessageRole.values.map((role) => role.value), [
        'developer',
        'system',
        'assistant',
        'user',
        'tool',
        'activity',
        'reasoning',
      ]);
      expect(
        const TextMessageStartEvent(messageId: 'm').role,
        TextMessageRole.assistant,
      );
      expect(
        const ReasoningMessageStartEvent(messageId: 'm').role,
        ReasoningMessageRole.reasoning,
      );

      final event = TextMessageStartEvent.fromJson({
        'type': 'TEXT_MESSAGE_START',
        'messageId': 'm',
        'futureField': {'kept': true},
      });
      expect(event.role, TextMessageRole.assistant);
      expect(event.toJson().containsKey('futureField'), isFalse);
    });

    test('arbitrary JSON and explicit nulls retain established behavior', () {
      final state = {
        'nested': [
          1,
          true,
          null,
          {'value': 'x'},
        ],
      };
      final snapshot = StateSnapshotEvent(snapshot: state);
      expect(StateSnapshotEvent.fromJson(snapshot.toJson()).snapshot, state);

      const raw = RawEvent(event: null);
      expect(raw.toJson().containsKey('event'), isTrue);
      expect(raw.toJson()['event'], isNull);

      final finished = RunFinishedEvent.fromJson({
        'type': 'RUN_FINISHED',
        'threadId': 't',
        'runId': 'r',
        'result': null,
      });
      expect(finished.result, isNull);
      expect(finished.toJson().containsKey('result'), isFalse);
    });

    test('cipher-bearing snapshots scrub rawEvent before re-emission', () {
      final cipher = {
        'type': 'MESSAGES_SNAPSHOT',
        'messages': [
          {
            'id': 'm',
            'role': 'assistant',
            'content': 'visible',
            'encryptedValue': 'secret',
          },
        ],
        'rawEvent': {'encryptedValue': 'secret'},
      };
      final snapshot = MessagesSnapshotEvent.fromJson(cipher);
      expect(snapshot.rawEvent, isNull);
      expect(snapshot.toJson().containsKey('rawEvent'), isFalse);
      expect(
        (snapshot.messages.single as AssistantMessage).encryptedValue,
        'secret',
      );

      final started = RunStartedEvent.fromJson({
        'type': 'RUN_STARTED',
        'threadId': 't',
        'runId': 'r',
        'input': {
          'threadId': 't',
          'runId': 'r',
          'messages': [
            {
              'id': 'm',
              'role': 'assistant',
              'content': 'visible',
              'encryptedValue': 'secret',
            },
          ],
          'tools': <Map<String, dynamic>>[],
          'context': <Map<String, dynamic>>[],
        },
        'rawEvent': {'encryptedValue': 'secret'},
      });
      expect(started.rawEvent, isNull);
    });

    test('Tool.metadata null is absent and explicitly clearable', () {
      final fromNull = Tool.fromJson({
        'name': 'search',
        'description': 'Search',
        'metadata': null,
      });
      expect(fromNull.metadata, isNull);
      expect(fromNull.toJson().containsKey('metadata'), isFalse);

      final withMetadata = fromNull.copyWith(metadata: {'source': 'test'});
      expect(withMetadata.metadata, {'source': 'test'});
      expect(withMetadata.copyWith().metadata, {'source': 'test'});
      expect(withMetadata.copyWith(metadata: null).metadata, isNull);
    });

    test('SimpleRunAgentInput keeps defaults and map assertions contract', () {
      const input = SimpleRunAgentInput();
      expect(input.toJson(), {
        'state': <String, dynamic>{},
        'messages': <Map<String, dynamic>>[],
        'tools': <Map<String, dynamic>>[],
        'context': <Map<String, dynamic>>[],
        'forwardedProps': <String, dynamic>{},
      });

      const populated = SimpleRunAgentInput(
        threadId: 't',
        runId: 'r',
        parentRunId: 'p',
        state: {'count': 1},
        forwardedProps: {'trace': true},
        config: {'model': 'test'},
        metadata: {'source': 'compatibility'},
      );
      expect(populated.toJson()['state'], {'count': 1});
      expect(populated.toJson()['forwardedProps'], {'trace': true});
      expect(populated.toJson()['config'], {'model': 'test'});
      expect(populated.toJson()['metadata'], {'source': 'compatibility'});

      expect(
        () => const SimpleRunAgentInput(state: <dynamic>[]).toJson(),
        throwsA(isA<AssertionError>()),
      );
      expect(
        () => const SimpleRunAgentInput(forwardedProps: <dynamic>[]).toJson(),
        throwsA(isA<AssertionError>()),
      );
    });

    test('RunAgentInput preserves JSON, aliases, defaults, and clearing', () {
      const input = RunAgentInput(
        threadId: 't',
        runId: 'r',
        state: {'count': 1},
        messages: <Message>[],
        tools: <Tool>[],
        context: <Context>[],
        forwardedProps: {'trace': true},
      );
      expect(
        RunAgentInput.fromJson({
          'thread_id': 't',
          'run_id': 'r',
          'state': {'count': 1},
          'messages': <Map<String, dynamic>>[],
          'tools': <Map<String, dynamic>>[],
          'context': <Map<String, dynamic>>[],
          'forwarded_props': {'trace': true},
          'unknown': 'ignored',
        }).toJson(),
        input.toJson(),
      );
      final withParent = input.copyWith(parentRunId: 'parent');
      expect(withParent.copyWith().parentRunId, 'parent');
      expect(withParent.copyWith(parentRunId: null).parentRunId, isNull);
      expect(input.copyWith(state: null).state, isNull);
      expect(input.copyWith(forwardedProps: null).forwardedProps, isNull);
      expect(input.copyWith().forwardedProps, {'trace': true});
    });

    test('consumer switches cover the existing SDK variants', () {
      expect(EventType.values.map((type) => type.value), const [
        'TEXT_MESSAGE_START',
        'TEXT_MESSAGE_CONTENT',
        'TEXT_MESSAGE_END',
        'TEXT_MESSAGE_CHUNK',
        'THINKING_TEXT_MESSAGE_START',
        'THINKING_TEXT_MESSAGE_CONTENT',
        'THINKING_TEXT_MESSAGE_END',
        'TOOL_CALL_START',
        'TOOL_CALL_ARGS',
        'TOOL_CALL_END',
        'TOOL_CALL_CHUNK',
        'TOOL_CALL_RESULT',
        'THINKING_START',
        'THINKING_CONTENT',
        'THINKING_END',
        'STATE_SNAPSHOT',
        'STATE_DELTA',
        'MESSAGES_SNAPSHOT',
        'ACTIVITY_SNAPSHOT',
        'ACTIVITY_DELTA',
        'RAW',
        'CUSTOM',
        'RUN_STARTED',
        'RUN_FINISHED',
        'RUN_ERROR',
        'STEP_STARTED',
        'STEP_FINISHED',
        'REASONING_START',
        'REASONING_MESSAGE_START',
        'REASONING_MESSAGE_CONTENT',
        'REASONING_MESSAGE_END',
        'REASONING_MESSAGE_CHUNK',
        'REASONING_END',
        'REASONING_ENCRYPTED_VALUE',
        'SUBAGENT_STARTED',
        'SUBAGENT_FINISHED',
        'SUBAGENT_ERROR',
      ]);
      expect(EventType.values.map(_eventTypeName), everyElement(isNotEmpty));
      expect(
        _baseEventName(const TextMessageStartEvent(messageId: 'm')),
        'TextMessageStartEvent',
      );
    });
  });
}
