/// Request-local validation of subagent lifecycle and ownership on incoming SSE.
library;

import '../events/events.dart';
import 'errors.dart';

/// A sequence violation is fatal even for listeners that handle stream errors.
class SubagentSequenceError extends ValidationError {
  const SubagentSequenceError(super.message, {super.field})
      : super(constraint: 'subagent-sequence');
}

/// Keeps sequence state at the client boundary; individual codecs stay stateless.
class SubagentSequence {
  bool _runActive = false;
  final Set<String> _active = {};
  final Set<String> _announced = {};
  final Set<String> _attributedBeforeStart = {};
  final Map<String, String?> _messages = {};
  final Map<String, String?> _reasoning = {};
  final Map<String, String?> _tools = {};
  final Map<String, String?> _activities = {};
  final Set<(String?, String)> _steps = {};

  bool containsLifecyclePayload(Object? payload) {
    if (payload is List) {
      return payload.any(containsLifecyclePayload);
    }
    return payload is Map &&
        const {'SUBAGENT_STARTED', 'SUBAGENT_FINISHED', 'SUBAGENT_ERROR'}
            .contains(payload['type']);
  }

  void validate(BaseEvent event, Map<String, dynamic> wire) {
    switch (event) {
      case RunStartedEvent():
        if (_runActive || _active.isNotEmpty) {
          throw const SubagentSequenceError(
            'Cannot start another run while the current run is active',
            field: 'runId',
          );
        }
        _reset();
        _runActive = true;
        final input = wire['input'];
        if (input is Map) {
          _seedMessages(input['messages']);
        }
        return;
      case SubagentStartedEvent(
          :final subagentRunId,
          :final parentSubagentRunId
        ):
        if (_announced.contains(subagentRunId)) {
          throw SubagentSequenceError(
            'Subagent "$subagentRunId" was already announced in this run',
            field: 'subagentRunId',
          );
        }
        if (_attributedBeforeStart.contains(subagentRunId)) {
          throw SubagentSequenceError(
            'Subagent "$subagentRunId" must be announced before its attributed work',
            field: 'subagentRunId',
          );
        }
        if (parentSubagentRunId != null &&
            !_announced.contains(parentSubagentRunId)) {
          throw SubagentSequenceError(
            'Parent subagent "$parentSubagentRunId" has not been announced',
            field: 'parentSubagentRunId',
          );
        }
        _announced.add(subagentRunId);
        _active.add(subagentRunId);
        return;
      case SubagentFinishedEvent(:final subagentRunId):
      case SubagentErrorEvent(:final subagentRunId):
        if (!_active.remove(subagentRunId)) {
          throw SubagentSequenceError(
            'No active subagent "$subagentRunId"; announce it before its terminal',
            field: 'subagentRunId',
          );
        }
        return;
      case RunFinishedEvent():
        if (_active.isNotEmpty) {
          throw SubagentSequenceError(
            'Run finished with active subagents: ${_active.join(', ')}',
            field: 'subagentRunId',
          );
        }
        _runActive = false;
        return;
      case RunErrorEvent():
        _reset();
        return;
      default:
        break;
    }

    // Unknown attribution is legal. Only a subsequent lifecycle announcement
    // would contradict the requirement to announce before attributed work.
    final owner = _owner(wire);
    if (owner != null && !_announced.contains(owner)) {
      _attributedBeforeStart.add(owner);
    }

    switch (event) {
      case TextMessageStartEvent(:final messageId):
        _open(_messages, messageId, owner);
      case TextMessageChunkEvent(:final messageId):
        if (messageId != null) {
          _open(_messages, messageId, owner);
        }
      case TextMessageContentEvent(:final messageId):
      case TextMessageEndEvent(:final messageId):
        _check(_messages, messageId, owner);
      case ReasoningMessageStartEvent(:final messageId):
        _open(_reasoning, messageId, owner);
      case ReasoningMessageChunkEvent(:final messageId):
        if (messageId != null) {
          _open(_reasoning, messageId, owner);
        }
      case ReasoningMessageContentEvent(:final messageId):
      case ReasoningMessageEndEvent(:final messageId):
        _check(_reasoning, messageId, owner);
      case ToolCallStartEvent(
          toolCallId: final String? toolCallId,
          :final parentMessageId
        ):
      case ToolCallChunkEvent(:final toolCallId, :final parentMessageId):
        if (toolCallId == null) {
          break;
        }
        var inherited = owner;
        if (parentMessageId != null && _messages.containsKey(parentMessageId)) {
          _check(_messages, parentMessageId, owner);
          inherited = _messages[parentMessageId];
          if (_tools.containsKey(toolCallId) &&
              _tools[toolCallId] != inherited) {
            throw const SubagentSequenceError(
              'Tool call attribution does not match its parent message',
              field: 'subagentRunId',
            );
          }
        }
        _open(_tools, toolCallId, inherited);
      case ToolCallArgsEvent(:final toolCallId):
      case ToolCallEndEvent(:final toolCallId):
        _check(_tools, toolCallId, owner);
      case ActivitySnapshotEvent(:final messageId, :final replace):
        if (replace || !_activities.containsKey(messageId)) {
          _activities[messageId] = owner;
        }
      case ActivityDeltaEvent(:final messageId):
        _check(_activities, messageId, owner);
      case StepStartedEvent(:final stepName):
        _steps.add((owner, stepName));
      case StepFinishedEvent(:final stepName):
        if (!_steps.remove((owner, stepName)) &&
            _steps.any((step) => step.$2 == stepName)) {
          throw const SubagentSequenceError(
            'Step attribution does not match its opener',
            field: 'subagentRunId',
          );
        }
      case ReasoningEncryptedValueEvent(:final subtype, :final entityId):
        final owners = subtype == ReasoningEncryptedValueSubtype.toolCall
            ? _tools
            : _messages.containsKey(entityId)
                ? _messages
                : _reasoning;
        _check(owners, entityId, owner);
      case MessagesSnapshotEvent():
        _seedMessages(wire['messages']);
      default:
        break;
    }
  }

  String? _owner(Map<dynamic, dynamic> wire) {
    final owner = wire.containsKey('subagentRunId')
        ? wire['subagentRunId']
        : wire['subagent_run_id'];
    return owner is String ? owner : null;
  }

  void _open(Map<String, String?> owners, String id, String? owner) {
    _check(owners, id, owner);
    owners.putIfAbsent(id, () => owner);
  }

  void _check(Map<String, String?> owners, String id, String? owner) {
    // An omitted continuation tag inherits its opener's owner, including when
    // that owner has no lifecycle announcement or has already finished.
    if (owner != null && owners.containsKey(id) && owners[id] != owner) {
      throw const SubagentSequenceError(
        'Subagent attribution does not match its opener',
        field: 'subagentRunId',
      );
    }
  }

  void _seedMessages(Object? messages) {
    if (messages is! List) {
      return;
    }
    for (final message in messages) {
      if (message is! Map || message['id'] is! String) {
        continue;
      }
      final id = message['id'] as String;
      final owner = _owner(message);
      final bucket = switch (message['role']) {
        'reasoning' => _reasoning,
        'activity' => _activities,
        _ => _messages,
      };
      bucket[id] = owner;
      final tools = message.containsKey('toolCalls')
          ? message['toolCalls']
          : message['tool_calls'];
      if (tools is List) {
        for (final tool in tools) {
          if (tool is Map && tool['id'] is String) {
            _tools[tool['id'] as String] = owner;
          }
        }
      }
    }
  }

  void _reset() {
    _runActive = false;
    _active.clear();
    _announced.clear();
    _attributedBeforeStart.clear();
    _messages.clear();
    _reasoning.clear();
    _tools.clear();
    _activities.clear();
    _steps.clear();
  }
}
