import 'package:ag_ui/ag_ui.dart';
import 'package:flutter/foundation.dart';

import '../models/chat_message.dart';
import '../services/ids.dart';

enum _RunPhase { active, finished, producerError }

mixin AgUiEventHandling on ChangeNotifier {
  bool disposed = false;
  _RunPhase _phase = _RunPhase.active;
  String? projectionThreadId;
  final List<ChatMessage> messages = [];
  String? _textMessageId;
  final Set<String> _startedTextIds = {};
  final Set<String> _preStartTextIds = {};

  bool get runIsTerminal => _phase != _RunPhase.active;

  void onReplyChanged(String id) {}

  void onReasoningDelta(String id, String delta) {}

  void onRunReset() {}

  void beginRun() {
    _phase = _RunPhase.active;
    finishStreaming();
  }

  /// Handles shared projections. Snapshots deliberately return false so hosts can
  /// reconcile authoritative tool/state history before calling [reconcileSnapshot].
  bool handleCommonEvent(BaseEvent event) {
    if (event is RunStartedEvent) {
      beginRun();
      return true;
    }
    if (_phase == _RunPhase.finished && event is! RunErrorEvent) {
      throw StateError("The run has already finished with RUN_FINISHED");
    }
    if (_phase == _RunPhase.producerError && event is! RunErrorEvent) {
      return true;
    }
    if (event is TextMessageStartEvent) {
      final adoptChunk = _preStartTextIds.remove(event.messageId);
      final prefix = adoptChunk
          ? messages
                    .where(
                      (message) =>
                          message.threadId == projectionThreadId &&
                          message.type == ChatMessageType.assistant &&
                          message.id == event.messageId,
                    )
                    .firstOrNull
                    ?.content ??
                ''
          : '';
      _startedTextIds.add(event.messageId);
      _textMessageId = event.messageId;
      _upsert(
        ChatMessage(
          threadId: projectionThreadId,
          id: event.messageId,
          type: ChatMessageType.assistant,
          content: prefix,
          timestamp: _timestamp(event),
          isStreaming: true,
        ),
      );
      onReplyChanged(event.messageId);
      return true;
    }
    if (event is TextMessageContentEvent) {
      _append(event.messageId, ChatMessageType.assistant, event.delta);
      return true;
    }
    if (event is TextMessageChunkEvent) {
      final supplied = event.messageId;
      final id = supplied == null || supplied.isEmpty
          ? _textMessageId ?? uid('assistant')
          : supplied;
      _textMessageId = id;
      if (!_startedTextIds.contains(id)) _preStartTextIds.add(id);
      _append(id, ChatMessageType.assistant, event.delta ?? '', create: true);
      return true;
    }
    if (event is TextMessageEndEvent) {
      _startedTextIds.remove(event.messageId);
      _preStartTextIds.remove(event.messageId);
      _finish(event.messageId, ChatMessageType.assistant);
      _textMessageId = null;
      return true;
    }
    if (event is ReasoningMessageStartEvent) {
      _upsert(
        ChatMessage(
          threadId: projectionThreadId,
          id: event.messageId,
          type: ChatMessageType.reasoning,
          content: '',
          timestamp: _timestamp(event),
          isStreaming: true,
        ),
      );
      onReplyChanged(event.messageId);
      return true;
    }
    if (event is ReasoningStartEvent) {
      return true;
    }
    if (event is ReasoningMessageContentEvent) {
      _append(
        event.messageId,
        ChatMessageType.reasoning,
        event.delta,
        create: true,
      );
      onReasoningDelta(event.messageId, event.delta);
      return true;
    }
    if (event is ReasoningMessageEndEvent) {
      _finish(event.messageId, ChatMessageType.reasoning);
      return true;
    }
    if (event is ReasoningEndEvent) {
      _finish(event.messageId, ChatMessageType.reasoning);
      return true;
    }
    if (event is RunErrorEvent) {
      finishStreaming();
      messages.add(
        ChatMessage(
          threadId: projectionThreadId,
          id: uid('error'),
          type: ChatMessageType.system,
          content: '⚠️ Run error: ${event.message}',
          timestamp: _timestamp(event),
        ),
      );
      _phase = _RunPhase.producerError;
      onRunReset();
      return true;
    }
    if (event is RunFinishedEvent) {
      finishStreaming();
      _phase = _RunPhase.finished;
      return false;
    }
    return false;
  }

  void reconcileSnapshot(
    List<Message> snapshot, {
    Set<String> retainedResultIds = const {},
  }) {
    _startedTextIds.clear();
    _preStartTextIds.clear();
    _textMessageId = null;
    final previous = {
      for (final message in messages)
        if (message.threadId == projectionThreadId &&
            message.displayKey.$2 == ChatRowNamespace.message)
          message.id: message,
    };
    final ordered = <ChatMessage>[];
    for (final message in snapshot) {
      final id = message.id;
      if (id == null || id.isEmpty) continue;
      final (type, content) = switch (message) {
        UserMessage(:final messageContent) => (
          ChatMessageType.user,
          switch (messageContent) {
            TextContent(:final text) => text,
            MultimodalContent(:final parts) =>
              parts
                  .whereType<TextInputContent>()
                  .map((part) => part.text)
                  .join('\n'),
          },
        ),
        AssistantMessage() => (
          ChatMessageType.assistant,
          message.content ?? '',
        ),
        ReasoningMessage() => (
          ChatMessageType.reasoning,
          message.content ?? message.thinking ?? '',
        ),
        _ => (null, ''),
      };
      if (type == null ||
          (type != ChatMessageType.assistant && content.isEmpty)) {
        continue;
      }
      ordered.add(
        ChatMessage(
          threadId: projectionThreadId,
          id: id,
          type: type,
          content: content,
          timestamp: previous[id]?.timestamp ?? DateTime.now(),
        ),
      );
    }

    // Replace this thread's message slots in wire order. Local UI rows and
    // other threads retain their identity and relative placement.
    bool managed(ChatMessage message) =>
        message.threadId == projectionThreadId &&
        message.displayKey.$2 == ChatRowNamespace.message &&
        !retainedResultIds.contains(message.id);
    final lastSlot = messages.lastIndexWhere(managed);
    final reconciled = <ChatMessage>[];
    var next = 0;
    for (var i = 0; i < messages.length; i++) {
      final message = messages[i];
      if (managed(message)) {
        if (next < ordered.length) reconciled.add(ordered[next++]);
      } else {
        reconciled.add(message);
      }
      if (i == lastSlot) {
        reconciled.addAll(ordered.skip(next));
        next = ordered.length;
      }
    }
    if (lastSlot < 0) reconciled.addAll(ordered);
    messages
      ..clear()
      ..addAll(reconciled);
  }

  void addReasoningMessage(String text, {String? id}) {
    if (text.isEmpty) return;
    _upsert(
      ChatMessage(
        threadId: projectionThreadId,
        id: id ?? uid('reasoning'),
        type: ChatMessageType.reasoning,
        content: text,
        timestamp: DateTime.now(),
      ),
    );
  }

  void finishStreaming() {
    for (var i = 0; i < messages.length; i++) {
      if (messages[i].threadId == projectionThreadId &&
          messages[i].isStreaming) {
        messages[i] = messages[i].copyWith(isStreaming: false);
      }
    }
    _textMessageId = null;
    _startedTextIds.clear();
    _preStartTextIds.clear();
  }

  void _append(
    String id,
    ChatMessageType type,
    String delta, {
    bool create = false,
  }) {
    if (id.isEmpty) throw const FormatException('Message ID must not be empty');
    final index = messages.indexWhere(
      (message) =>
          message.id == id &&
          message.type == type &&
          message.threadId == projectionThreadId,
    );
    if (index < 0) {
      if (create) {
        _upsert(
          ChatMessage(
            threadId: projectionThreadId,
            id: id,
            type: type,
            content: delta,
            timestamp: DateTime.now(),
            isStreaming: true,
          ),
        );
        onReplyChanged(id);
      }
      return;
    }
    messages[index] = messages[index].copyWith(
      content: messages[index].content + delta,
      isStreaming: true,
    );
    onReplyChanged(id);
  }

  void _finish(String? id, ChatMessageType type) {
    if (id == null) return;
    final index = messages.indexWhere(
      (message) =>
          message.id == id &&
          message.type == type &&
          message.threadId == projectionThreadId,
    );
    if (index >= 0) {
      messages[index] = messages[index].copyWith(isStreaming: false);
    }
  }

  void _upsert(ChatMessage message) {
    if (message.id.isEmpty) {
      throw const FormatException('Message ID must not be empty');
    }
    final index = messages.indexWhere(
      (item) => item.displayKey == message.displayKey,
    );
    if (index < 0) {
      messages.add(message);
    } else {
      messages[index] = message;
    }
  }

  DateTime _timestamp(BaseEvent event) => event.timestamp == null
      ? DateTime.now()
      : DateTime.fromMillisecondsSinceEpoch(event.timestamp!);
}
