/// Request-local verification of event sequence rules at the client boundary.
library;

import '../events/events.dart';
import 'errors.dart';
import 'subagent_sequence.dart';

/// A sequence violation is fatal even for listeners that handle stream errors.
class SequenceVerificationError extends ValidationError {
  const SequenceVerificationError(super.message, {super.field})
      : super(constraint: 'sequence-verification');
}

/// Verifies the open/close discipline of streamed entities and the run
/// lifecycle, mirroring the TypeScript client's `verifyEvents` operator
/// (`sdks/typescript/packages/client/src/verify/verify.ts`).
///
/// This is the verification stage of the 1.0 processing order
/// (`docs/spec/1.0/basic/processing.mdx`):
/// chunk expansion → verification → application. It runs in AgUiClient
/// after the stream adapter (and therefore after any chunk expansion
/// stage) and before an event is delivered to application code.
///
/// Complementary to [SubagentSequence], which owns subagent lifecycle and
/// attribution: this verifier owns the open/close state of text messages,
/// tool calls, reasoning spans/messages, and steps, plus the run
/// lifecycle (first event, re-start, finish, late producer errors).
/// The owner-scoped step keys below serve sequence bookkeeping only —
/// a step name is unique per agent, so parent and child may hold the
/// same name open at once — while ownership enforcement remains in
/// [SubagentSequence].
///
/// Raw chunk events (`TEXT_MESSAGE_CHUNK`, `TOOL_CALL_CHUNK`,
/// `REASONING_MESSAGE_CHUNK`) are expanded before this boundary, so they
/// arrive here in their `START`/`CONTENT`/`END` form and are verified
/// like any explicit sequence. A chunk that reaches this stage
/// unexpanded is a self-contained unit that leaves nothing open;
/// checking it against the open sets would reject the compact form the
/// expansion stage exists to accept.
class SequenceVerifier {
  final Set<String> _activeMessages = {};
  final Set<String> _activeToolCalls = {};
  final Set<String> _activeReasoningSpans = {};
  final Set<String> _activeReasoningMessages = {};

  /// Active steps keyed by owner (`null` = the parent agent) then name.
  /// A step name is only unique within one agent: a subagent routinely
  /// runs the same graph shape as its parent, so both legitimately have
  /// a step called "tools" open at once.
  final Map<String?, Set<String>> _activeSteps = {};

  var _runStarted = false;
  var _runFinished = false;
  var _runError = false;

  /// Verifies [event] against the sequence state, updating that state.
  ///
  /// Throws [SequenceVerificationError] on the first violation. The
  /// offending event is never delivered; state from before the event is
  /// left untouched for the checks that run before any mutation.
  void verify(BaseEvent event) {
    final type = event.type;

    // A run that errored is over: only a new RUN_STARTED may follow.
    // A producer RUN_ERROR is delivered to the application, not a client
    // rejection — but the stream after it belongs to a new run.
    if (_runError && event is! RunStartedEvent) {
      throw SequenceVerificationError(
        "Cannot send event type '$type': The run has already errored with "
        "'RUN_ERROR'. No further events can be sent.",
      );
    }

    // A finished run is over except for a late producer RUN_ERROR, which
    // is delivered (see `late-run-error-after-finished-run-continues`),
    // and a new RUN_STARTED, which begins a new run.
    if (_runFinished && event is! RunErrorEvent && event is! RunStartedEvent) {
      throw SequenceVerificationError(
        "Cannot send event type '$type': The run has already finished with "
        "'RUN_FINISHED'. Start a new run with 'RUN_STARTED'.",
      );
    }

    // No first-event rule: the Dart client tolerates streams that do not
    // open with RUN_STARTED (a bare legacy RUN_FINISHED closes an open
    // response, and several subagent-sequence tests drive RUN_STARTED-free
    // streams). The TypeScript verifier's "First event must be
    // 'RUN_STARTED'" is deliberately not mirrored here; the open/close
    // rules below still reject orphaned content and unfinished entities
    // wherever they appear.
    if (event is RunStartedEvent) {
      // A RUN_STARTED mid-run is a violation; after RUN_FINISHED or
      // RUN_ERROR it begins a new run and resets the per-run state.
      if (_runStarted && !_runFinished && !_runError) {
        throw const SequenceVerificationError(
          "Cannot send 'RUN_STARTED' while a run is still active. The "
          "previous run must be finished with 'RUN_FINISHED' before "
          'starting a new run.',
        );
      }
      if (_runFinished || _runError) {
        _resetRunState();
      }
    }

    switch (event) {
      case TextMessageStartEvent(:final messageId):
        if (_activeMessages.contains(messageId)) {
          throw SequenceVerificationError(
            "Cannot send 'TEXT_MESSAGE_START' event: A text message with "
            "ID '$messageId' is already in progress. Complete it with "
            "'TEXT_MESSAGE_END' first.",
            field: 'messageId',
          );
        }
        _activeMessages.add(messageId);
      case TextMessageContentEvent(:final messageId):
        if (!_activeMessages.contains(messageId)) {
          throw SequenceVerificationError(
            "Cannot send 'TEXT_MESSAGE_CONTENT' event: No active text "
            "message found with ID '$messageId'. Start a text message "
            "with 'TEXT_MESSAGE_START' first.",
            field: 'messageId',
          );
        }
      case TextMessageEndEvent(:final messageId):
        if (!_activeMessages.contains(messageId)) {
          throw SequenceVerificationError(
            "Cannot send 'TEXT_MESSAGE_END' event: No active text message "
            "found with ID '$messageId'. A 'TEXT_MESSAGE_START' event "
            'must be sent first.',
            field: 'messageId',
          );
        }
        _activeMessages.remove(messageId);
      case ToolCallStartEvent(:final toolCallId):
        if (_activeToolCalls.contains(toolCallId)) {
          throw SequenceVerificationError(
            "Cannot send 'TOOL_CALL_START' event: A tool call with ID "
            "'$toolCallId' is already in progress. Complete it with "
            "'TOOL_CALL_END' first.",
            field: 'toolCallId',
          );
        }
        _activeToolCalls.add(toolCallId);
      case ToolCallArgsEvent(:final toolCallId):
        if (!_activeToolCalls.contains(toolCallId)) {
          throw SequenceVerificationError(
            "Cannot send 'TOOL_CALL_ARGS' event: No active tool call "
            "found with ID '$toolCallId'. Start a tool call with "
            "'TOOL_CALL_START' first.",
            field: 'toolCallId',
          );
        }
      case ToolCallEndEvent(:final toolCallId):
        if (!_activeToolCalls.contains(toolCallId)) {
          throw SequenceVerificationError(
            "Cannot send 'TOOL_CALL_END' event: No active tool call "
            "found with ID '$toolCallId'. A 'TOOL_CALL_START' event "
            'must be sent first.',
            field: 'toolCallId',
          );
        }
        _activeToolCalls.remove(toolCallId);
      case ReasoningStartEvent(:final messageId):
        if (_activeReasoningSpans.contains(messageId)) {
          throw SequenceVerificationError(
            "Cannot send 'REASONING_START' event: A reasoning span with "
            "ID '$messageId' is already in progress. Complete it with "
            "'REASONING_END' first.",
            field: 'messageId',
          );
        }
        _activeReasoningSpans.add(messageId);
      case ReasoningMessageStartEvent(:final messageId):
        if (_activeReasoningMessages.contains(messageId)) {
          throw SequenceVerificationError(
            "Cannot send 'REASONING_MESSAGE_START' event: A reasoning "
            "message with ID '$messageId' is already in progress. "
            "Complete it with 'REASONING_MESSAGE_END' first.",
            field: 'messageId',
          );
        }
        _activeReasoningMessages.add(messageId);
      case ReasoningMessageContentEvent(:final messageId):
        if (!_activeReasoningMessages.contains(messageId)) {
          throw SequenceVerificationError(
            "Cannot send 'REASONING_MESSAGE_CONTENT' event: No active "
            "reasoning message found with ID '$messageId'. Start a "
            "reasoning message with 'REASONING_MESSAGE_START' first.",
            field: 'messageId',
          );
        }
      case ReasoningMessageEndEvent(:final messageId):
        if (!_activeReasoningMessages.contains(messageId)) {
          throw SequenceVerificationError(
            "Cannot send 'REASONING_MESSAGE_END' event: No active "
            "reasoning message found with ID '$messageId'. A "
            "'REASONING_MESSAGE_START' event must be sent first.",
            field: 'messageId',
          );
        }
        _activeReasoningMessages.remove(messageId);
      case ReasoningEndEvent(:final messageId):
        if (!_activeReasoningSpans.contains(messageId)) {
          throw SequenceVerificationError(
            "Cannot send 'REASONING_END' event: No active reasoning span "
            "found with ID '$messageId'. A 'REASONING_START' event must "
            'be sent first.',
            field: 'messageId',
          );
        }
        _activeReasoningSpans.remove(messageId);
      case StepStartedEvent(:final stepName, :final subagentRunId):
        final steps = _activeSteps.putIfAbsent(subagentRunId, () => {});
        if (steps.contains(stepName)) {
          throw SequenceVerificationError(
            'Step "$stepName" is already active for \'STEP_STARTED\''
            '${subagentRunId != null ? " in subagent '$subagentRunId'" : ""}',
            field: 'stepName',
          );
        }
        steps.add(stepName);
      case StepFinishedEvent(:final stepName, :final subagentRunId):
        final steps = _activeSteps[subagentRunId];
        if (steps == null || !steps.contains(stepName)) {
          // A step with this name IS open, but under a different owner.
          // Reported separately: a producer that stamps attribution from
          // "whichever subagent is currently active" closes the parent's
          // step under a subagent's tag, and vice versa.
          String? otherOwner;
          var foundOther = false;
          for (final entry in _activeSteps.entries) {
            if (entry.key != subagentRunId && entry.value.contains(stepName)) {
              otherOwner = entry.key;
              foundOther = true;
              break;
            }
          }
          if (foundOther) {
            throw SequenceVerificationError(
              "Cannot send 'STEP_FINISHED' for step \"$stepName\" "
              "attributed to ${subagentRunId != null ? "subagent '$subagentRunId'" : "the parent agent"}: "
              "that step is open under ${otherOwner != null ? "subagent '$otherOwner'" : "the parent agent"}. "
              'A step must be finished by whoever started it.',
              field: 'stepName',
            );
          }
          throw SequenceVerificationError(
            "Cannot send 'STEP_FINISHED' for step \"$stepName\" that was "
            'not started',
            field: 'stepName',
          );
        }
        steps.remove(stepName);
      case RunStartedEvent():
        _runStarted = true;
      case RunFinishedEvent():
        if (_anyStepsActive()) {
          throw SequenceVerificationError(
            "Cannot send 'RUN_FINISHED' while steps are still active: "
            '${_openStepsDescription()}',
          );
        }
        if (_activeMessages.isNotEmpty) {
          throw SequenceVerificationError(
            "Cannot send 'RUN_FINISHED' while text messages are still "
            "active: ${_activeMessages.join(", ")}",
          );
        }
        if (_activeReasoningMessages.isNotEmpty) {
          throw SequenceVerificationError(
            "Cannot send 'RUN_FINISHED' while reasoning messages are "
            "still active: ${_activeReasoningMessages.join(", ")}",
          );
        }
        if (_activeReasoningSpans.isNotEmpty) {
          throw SequenceVerificationError(
            "Cannot send 'RUN_FINISHED' while reasoning spans are still "
            "active: ${_activeReasoningSpans.join(", ")}",
          );
        }
        if (_activeToolCalls.isNotEmpty) {
          throw SequenceVerificationError(
            "Cannot send 'RUN_FINISHED' while tool calls are still "
            "active: ${_activeToolCalls.join(", ")}",
          );
        }
        _runFinished = true;
      case RunErrorEvent():
        // A producer RUN_ERROR can arrive at any time and is delivered;
        // it ends the run for everything except a new RUN_STARTED.
        _runError = true;
      default:
        // Chunk events, activity events, snapshots, CUSTOM, RAW and the
        // deprecated THINKING_* events carry no open/close discipline of
        // their own here (chunk expansion, where it applies, runs before
        // this stage; attribution stays in SubagentSequence).
        break;
    }
  }

  bool _anyStepsActive() =>
      _activeSteps.values.any((steps) => steps.isNotEmpty);

  String _openStepsDescription() {
    final parts = <String>[];
    for (final entry in _activeSteps.entries) {
      for (final name in entry.value) {
        parts.add(
          entry.key != null ? "$name (subagent '${entry.key}')" : name,
        );
      }
    }
    return parts.join(', ');
  }

  void _resetRunState() {
    _activeMessages.clear();
    _activeToolCalls.clear();
    _activeReasoningSpans.clear();
    _activeReasoningMessages.clear();
    _activeSteps.clear();
    _runFinished = false;
    _runError = false;
    _runStarted = true;
  }
}
