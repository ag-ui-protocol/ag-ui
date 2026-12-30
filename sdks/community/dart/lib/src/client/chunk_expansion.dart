/// Request-local expansion of compact events into explicit stream lifecycles.
library;

import '../encoder/decoder.dart';
import '../events/events.dart';
import 'errors.dart';
import 'subagent_sequence.dart';

enum _Kind { text, tool, reasoning }

sealed class _Pending {
  const _Pending(this.id, this.owner);
  final String id;
  final String? owner;
  _Kind get kind;
  Map<String, dynamic> get fields;

  String get prefix => switch (kind) {
        _Kind.text => 'TEXT_MESSAGE',
        _Kind.tool => 'TOOL_CALL',
        _Kind.reasoning => 'REASONING_MESSAGE',
      };
  String get idField => kind == _Kind.tool ? 'toolCallId' : 'messageId';

  Map<String, dynamic> event(String suffix) => {
        'type': '${prefix}_$suffix',
        idField: id,
        if (owner != null) 'subagentRunId': owner,
      };
}

final class _Text extends _Pending {
  const _Text(super.id, super.owner, this.role, this.name);
  final TextMessageRole role;
  final String? name;
  @override
  _Kind get kind => _Kind.text;
  @override
  Map<String, dynamic> get fields => {
        'role': role.value,
        if (name != null) 'name': name,
      };
}

final class _Tool extends _Pending {
  const _Tool(super.id, super.owner, this.name, this.parentMessageId);
  final String name;
  final String? parentMessageId;
  @override
  _Kind get kind => _Kind.tool;
  @override
  Map<String, dynamic> get fields => {
        'toolCallName': name,
        if (parentMessageId != null) 'parentMessageId': parentMessageId,
      };
}

final class _Reasoning extends _Pending {
  const _Reasoning(super.id, super.owner);
  @override
  _Kind get kind => _Kind.reasoning;
  @override
  Map<String, dynamic> get fields => {'role': 'reasoning'};
}

typedef ExpandedEvent = ({BaseEvent event, Map<String, dynamic> wire});

/// A producer has one pending stream, of any kind. Switching kinds closes that
/// producer's stream; parent and sibling producers can continue independently.
/// State belongs to one HTTP stream and is discarded on cancellation/error/EOF.
/// EOF itself never fabricates a successful stream end.
class ChunkExpansion {
  ChunkExpansion(this._subagents);

  final SubagentSequence _subagents;
  final Map<String?, _Pending> _lanes = {};

  List<ExpandedEvent> expand(BaseEvent event, Map<String, dynamic> wire) {
    _subagents.checkBeforeExpansion(event, wire);
    final output = <ExpandedEvent>[];
    if (event is TextMessageChunkEvent ||
        event is ToolCallChunkEvent ||
        event is ReasoningMessageChunkEvent) {
      _validateChunkWire(event, wire);
    }
    switch (event) {
      case TextMessageChunkEvent():
        _chunk(
          event,
          event.messageId,
          event.subagentRunId,
          event.delta,
          _Kind.text,
          output,
        );
      case ToolCallChunkEvent():
        final lane = _subagents.toolLane(
          event.toolCallId,
          event.parentMessageId,
          event.subagentRunId,
        );
        _chunk(
          event,
          event.toolCallId,
          lane.owner,
          event.delta,
          _Kind.tool,
          output,
          ownerBound: lane.bound,
        );
      case ReasoningMessageChunkEvent():
        _chunk(
          event,
          event.messageId,
          event.subagentRunId,
          event.delta,
          _Kind.reasoning,
          output,
        );
      default:
        switch (event.eventType) {
          case EventType.runStarted:
          case EventType.runFinished:
          case EventType.runError:
          case EventType.messagesSnapshot:
            for (final owner in _lanes.keys.toList()) {
              _close(owner, output);
            }
          case EventType.textMessageStart:
          case EventType.textMessageContent:
          case EventType.textMessageEnd:
          case EventType.toolCallStart:
          case EventType.toolCallArgs:
          case EventType.toolCallEnd:
          case EventType.toolCallResult:
          case EventType.stateSnapshot:
          case EventType.stateDelta:
          case EventType.custom:
          case EventType.stepStarted:
          case EventType.stepFinished:
          case EventType.reasoningStart:
          case EventType.reasoningMessageStart:
          case EventType.reasoningMessageContent:
          case EventType.reasoningMessageEnd:
          case EventType.reasoningEnd:
          case EventType.subagentFinished:
          case EventType.subagentError:
            _close(_subagents.laneForExplicit(event, wire), output);
          default:
            break;
        }
        output.add((event: event, wire: wire));
    }
    return output;
  }

  // Preserve the codec's optional-null compatibility. Only an unknown non-null
  // role needs an extra check: its tolerant reader maps it to null, which would
  // otherwise silently become an assistant opener or inherit an existing role.
  void _validateChunkWire(BaseEvent event, Map<String, dynamic> wire) {
    if (event is TextMessageChunkEvent &&
        wire['role'] != null &&
        !TextMessageRole.values.any((role) => role.value == wire['role'])) {
      throw const DecodingError(
        'Unknown compact text message role',
        field: 'role',
      );
    }
  }

  void _emit(Map<String, dynamic> wire, List<ExpandedEvent> output) {
    final event = BaseEvent.fromJson(wire);
    const EventDecoder().validate(event);
    output.add((event: event, wire: wire));
  }

  void _close(String? owner, List<ExpandedEvent> output) {
    final pending = _lanes.remove(owner);
    if (pending != null) {
      _emit(pending.event('END'), output);
    }
  }

  Never _invalid(String field, String message) => throw ValidationError(
        message,
        field: field,
        constraint: 'chunk-sequence',
      );

  String? _resolve(_Kind kind, String? id, String? owner, bool ownerBound) {
    if (id != null) {
      for (final pending in _lanes.values) {
        if (pending.kind == kind && pending.id == id) {
          if ((ownerBound || owner != null) && owner != pending.owner) {
            _invalid('subagentRunId', 'Chunk owner differs from its opener');
          }
          return pending.owner;
        }
      }
      return owner;
    }
    if (ownerBound || owner != null || _lanes[null]?.kind == kind) {
      return owner;
    }
    final candidates = _lanes.values.where((lane) => lane.kind == kind);
    if (candidates.length > 1) {
      _invalid('subagentRunId', 'Chunk continuation has ambiguous ownership');
    }
    return candidates.isEmpty ? null : candidates.single.owner;
  }

  void _agree(String field, Object? incoming, Object? established) {
    if (incoming != null && incoming != established) {
      _invalid(field, 'Chunk field differs from its opener');
    }
  }

  void _chunk(
    BaseEvent chunk,
    String? id,
    String? owner,
    String? delta,
    _Kind kind,
    List<ExpandedEvent> output, {
    bool ownerBound = false,
  }) {
    final lane = _resolve(kind, id, owner, ownerBound);
    var pending = _lanes[lane];
    final continuation = pending != null &&
        pending.kind == kind &&
        (id == null || pending.id == id);
    if (continuation) {
      switch ((pending, chunk)) {
        case (final _Text text, final TextMessageChunkEvent message):
          _agree('role', message.role, text.role);
          _agree('name', message.name, text.name);
        case (final _Tool tool, final ToolCallChunkEvent call):
          _agree('toolCallName', call.toolCallName, tool.name);
          _agree('parentMessageId', call.parentMessageId, tool.parentMessageId);
        default:
          break;
      }
    } else {
      if (id == null) {
        _invalid(
          kind == _Kind.tool ? 'toolCallId' : 'messageId',
          'First chunk must identify its stream',
        );
      }
      pending = switch (chunk) {
        TextMessageChunkEvent() =>
          _Text(id, lane, chunk.role ?? TextMessageRole.assistant, chunk.name),
        ToolCallChunkEvent() => _Tool(
            id,
            lane,
            chunk.toolCallName ??
                _invalid('toolCallName', 'First tool chunk must name its tool'),
            chunk.parentMessageId,
          ),
        ReasoningMessageChunkEvent() => _Reasoning(id, lane),
        _ => throw StateError('Not a compact event'),
      };
      _close(lane, output);
      _lanes[lane] = pending;
      _emit(
        {
          ...pending.event('START'),
          ...pending.fields,
          if (chunk.metadata != null) 'metadata': chunk.metadata,
        },
        output,
      );
    }
    // The provider payload has exactly one carrier. Metadata-only chunks also
    // need a content event so a continuation cannot silently lose metadata.
    if (delta != null ||
        chunk.rawEvent != null ||
        (continuation && chunk.metadata != null)) {
      _emit(
        {
          ...pending.event(kind == _Kind.tool ? 'ARGS' : 'CONTENT'),
          'delta': delta ?? '',
          if (chunk.metadata != null) 'metadata': chunk.metadata,
          if (chunk.rawEvent != null) 'rawEvent': chunk.rawEvent,
        },
        output,
      );
    }
  }
}
