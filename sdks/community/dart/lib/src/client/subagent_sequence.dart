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
  String? _activeRunId;
  final Set<String> _active = {};
  final Set<String> _announced = {};
  final Set<String> _attributedBeforeStart = {};
  final Map<String, String?> _messages = {};
  final Map<String, String?> _reasoning = {};
  final Map<String, String?> _reasoningSpans = {};
  final Map<String, String?> _tools = {};
  final Map<String, String?> _activities = {};
  final Set<(String?, String)> _steps = {};

  /// Check existing sequence/ownership constraints without recording anything.
  /// Expansion must reject a conflicting event before synthesizing a successful
  /// END for an unrelated lane. The same check runs on each delivered event.
  void checkBeforeExpansion(BaseEvent event, Map<String, dynamic> wire) {
    final owner = _owner(wire);
    switch (event) {
      case RunStartedEvent():
        if (_activeRunId != null || _active.isNotEmpty) {
          throw const SubagentSequenceError(
            'Cannot start another run while the current run is active',
            field: 'runId',
          );
        }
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
      case SubagentFinishedEvent(:final subagentRunId):
      case SubagentErrorEvent(:final subagentRunId):
        if (!_active.contains(subagentRunId)) {
          throw SubagentSequenceError(
            'No active subagent "$subagentRunId"; announce it before its terminal',
            field: 'subagentRunId',
          );
        }
      case RunFinishedEvent(:final runId):
        if (_activeRunId != null && runId != _activeRunId) {
          throw const SubagentSequenceError(
            'RUN_FINISHED does not match the active run',
            field: 'runId',
          );
        }
        if (_active.isNotEmpty) {
          throw SubagentSequenceError(
            'Run finished with active subagents: ${_active.join(', ')}',
            field: 'subagentRunId',
          );
        }
      case TextMessageStartEvent(:final messageId):
      case TextMessageContentEvent(:final messageId):
      case TextMessageEndEvent(:final messageId):
        _check(_messages, messageId, owner);
      case TextMessageChunkEvent(:final messageId):
        if (messageId != null) {
          _check(_messages, messageId, owner);
        }
      case ReasoningStartEvent(:final messageId):
      case ReasoningEndEvent(:final messageId):
        _check(_reasoningSpans, messageId, owner);
      case ReasoningMessageStartEvent(:final messageId):
      case ReasoningMessageContentEvent(:final messageId):
      case ReasoningMessageEndEvent(:final messageId):
        _check(_reasoning, messageId, owner);
      case ReasoningMessageChunkEvent(:final messageId):
        if (messageId != null) {
          _check(_reasoning, messageId, owner);
        }
      case ToolCallStartEvent(
          toolCallId: final String? toolCallId,
          :final parentMessageId
        ):
      case ToolCallChunkEvent(:final toolCallId, :final parentMessageId):
        if (toolCallId != null) {
          toolLane(toolCallId, parentMessageId, owner);
        }
      case ToolCallArgsEvent(:final toolCallId):
      case ToolCallEndEvent(:final toolCallId):
        _check(_tools, toolCallId, owner);
      case ActivityDeltaEvent(:final messageId):
        _check(_activities, messageId, owner);
      case StepFinishedEvent(:final stepName):
        if (!_steps.contains((owner, stepName)) &&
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
      default:
        break;
    }
  }

  void validate(BaseEvent event, Map<String, dynamic> wire) {
    checkBeforeExpansion(event, wire);
    switch (event) {
      case RunStartedEvent(:final runId):
        _reset();
        _activeRunId = runId;
        final input = wire['input'];
        if (input is Map) {
          _seedMessages(input['messages']);
        }
        return;
      case SubagentStartedEvent(:final subagentRunId):
        _announced.add(subagentRunId);
        _active.add(subagentRunId);
        return;
      case SubagentFinishedEvent(:final subagentRunId):
      case SubagentErrorEvent(:final subagentRunId):
        _active.remove(subagentRunId);
        return;
      case RunFinishedEvent():
        _activeRunId = null;
        _reasoningSpans.clear();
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
        _messages.putIfAbsent(messageId, () => owner);
      case TextMessageChunkEvent(:final messageId):
        if (messageId != null) {
          _messages.putIfAbsent(messageId, () => owner);
        }
      case ReasoningStartEvent(:final messageId):
        _reasoningSpans.putIfAbsent(messageId, () => owner);
      case ReasoningEndEvent(:final messageId):
        _reasoningSpans.remove(messageId);
      case ReasoningMessageStartEvent(:final messageId):
        _reasoning.putIfAbsent(messageId, () => owner);
      case ReasoningMessageChunkEvent(:final messageId):
        if (messageId != null) {
          _reasoning.putIfAbsent(messageId, () => owner);
        }
      case ToolCallStartEvent(
          toolCallId: final String? toolCallId,
          :final parentMessageId
        ):
      case ToolCallChunkEvent(:final toolCallId, :final parentMessageId):
        if (toolCallId != null) {
          _tools.putIfAbsent(
            toolCallId,
            () => toolLane(toolCallId, parentMessageId, owner).owner,
          );
        }
      case ActivitySnapshotEvent(:final messageId, :final replace):
        if (replace || !_activities.containsKey(messageId)) {
          _activities[messageId] = owner;
        }
      case StepStartedEvent(:final stepName):
        _steps.add((owner, stepName));
      case StepFinishedEvent(:final stepName):
        _steps.remove((owner, stepName));
      case MessagesSnapshotEvent():
        _seedMessages(wire['messages']);
      default:
        break;
    }
  }

  /// Resolve the lane from already delivered events, without updating sequence
  /// state. Untagged explicit events keep their original wire shape.
  String? laneForExplicit(BaseEvent event, Map<String, dynamic> wire) {
    final owner = _owner(wire);
    return switch (event) {
      ReasoningEndEvent(:final messageId) =>
        owner ?? _reasoningSpans[messageId],
      TextMessageContentEvent(:final messageId) ||
      TextMessageEndEvent(:final messageId) =>
        owner ?? _messages[messageId],
      ReasoningMessageContentEvent(:final messageId) ||
      ReasoningMessageEndEvent(:final messageId) =>
        owner ?? _reasoning[messageId],
      ToolCallStartEvent(:final toolCallId, :final parentMessageId) =>
        toolLane(toolCallId, parentMessageId, owner).owner,
      ToolCallArgsEvent(:final toolCallId) ||
      ToolCallEndEvent(:final toolCallId) =>
        owner ?? _tools[toolCallId],
      // A result is its own message; its caller may be in a different lane.
      ToolCallResultEvent() => owner,
      _ => owner,
    };
  }

  /// A known parent-owned message binds to the root lane (null); an unknown
  /// parent leaves an untagged, ID-less continuation free to infer its lane.
  ({String? owner, bool bound}) toolLane(
    String? toolCallId,
    String? parentMessageId,
    String? owner,
  ) {
    if (parentMessageId != null && _messages.containsKey(parentMessageId)) {
      _check(_messages, parentMessageId, owner);
      final inherited = _messages[parentMessageId];
      if (_tools.containsKey(toolCallId) && _tools[toolCallId] != inherited) {
        throw const SubagentSequenceError(
          'Tool call attribution does not match its parent message',
          field: 'subagentRunId',
        );
      }
      return (owner: inherited, bound: true);
    }
    if (toolCallId != null && _tools.containsKey(toolCallId)) {
      _check(_tools, toolCallId, owner);
      return (owner: _tools[toolCallId], bound: true);
    }
    return (owner: owner, bound: owner != null);
  }

  String? _owner(Map<dynamic, dynamic> wire) {
    final owner = wire.containsKey('subagentRunId')
        ? wire['subagentRunId']
        : wire['subagent_run_id'];
    return owner is String ? owner : null;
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
    _activeRunId = null;
    _active.clear();
    _announced.clear();
    _attributedBeforeStart.clear();
    _messages.clear();
    _reasoning.clear();
    _reasoningSpans.clear();
    _tools.clear();
    _activities.clear();
    _steps.clear();
  }
}
