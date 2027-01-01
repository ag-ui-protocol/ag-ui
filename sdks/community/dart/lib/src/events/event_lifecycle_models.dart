part of 'events.dart';

// ============================================================================
// Lifecycle Events
// ============================================================================

/// Event indicating that a run has started
final class RunStartedEvent extends BaseEvent {
  final String threadId;
  final String runId;

  /// The producer's wire version, or `null` if the producer omitted it.
  ///
  /// This can differ from the version in the [input] snapshot.
  final String? protocolVersion;
  final String? parentRunId;

  /// Optional `RUN_STARTED` input snapshot. On the wire the `input` key
  /// must hold a JSON object — `optionalField<Map<String, dynamic>>` in
  /// [RunStartedEvent.fromJson] rejects a wrong-typed value (string, list,
  /// number, etc.) with `AGUIValidationError(field: 'input')`. An absent
  /// or explicit-null `input` decodes as `null`.
  final RunAgentInput? input;

  RunStartedEvent({
    required this.threadId,
    required this.runId,
    this.protocolVersion,
    this.parentRunId,
    this.input,
    super.timestamp,
    super.metadata,
    super.rawEvent,
  }) : super(eventType: EventType.runStarted) {
    if (rawEvent != null &&
        input != null &&
        _messagesHaveCipher(
          input!.messages.map((message) => message.toJson()),
        )) {
      throw AGUIValidationError(
        message:
            'Direct construction with rawEvent + cipher-bearing input.messages '
            'violates the scrub invariant. Pass rawEvent: null.',
        field: 'rawEvent',
      );
    }
  }

  factory RunStartedEvent.fromJson(Map<String, dynamic> json) {
    final inputJson = readCipherAwareOptionalField<Map<String, dynamic>>(
      json,
      'input',
    );
    RunAgentInput? input;
    if (inputJson != null) {
      try {
        input = RunAgentInput.fromJson(inputJson);
      } on AGUIValidationError catch (e) {
        // A malformed container value can retain cipher fields just as the
        // original JSON and cause can. Preserve values only for ordinary input.
        throw _wrapPayloadValidationError(
          json: inputJson,
          error: e,
          field: e.field != null ? 'input.${e.field}' : 'input',
        );
      }
    }
    // Auto-scrub rawEvent when any input message carries cipher data, mirroring
    // the MessagesSnapshotEvent.fromJson invariant.
    //
    // Inspect actual message/tool-call fields before model normalization.
    // Open state, properties and metadata remain ordinary application data.
    final hasCipher = inputJson != null &&
        _messagesHaveCipher(inputJson['messages'] as List<dynamic>);
    return RunStartedEvent(
      metadata: _readMetadata(json),
      threadId: JsonDecoder.requireEitherField<String>(
        json,
        'threadId',
        'thread_id',
      ),
      runId: JsonDecoder.requireEitherField<String>(json, 'runId', 'run_id'),
      protocolVersion: JsonDecoder.optionalEitherField<String>(
        json,
        'protocolVersion',
        'protocol_version',
      ),
      parentRunId: JsonDecoder.optionalEitherField<String>(
        json,
        'parentRunId',
        'parent_run_id',
      ),
      input: input,
      timestamp: JsonDecoder.optionalIntField(json, 'timestamp'),
      rawEvent: hasCipher ? null : _readRawEvent(json),
    );
  }

  @override
  Map<String, dynamic> toJson() => {
        ...super.toJson(),
        'threadId': threadId,
        'runId': runId,
        if (protocolVersion != null) 'protocolVersion': protocolVersion,
        if (parentRunId != null) 'parentRunId': parentRunId,
        if (input != null) 'input': input!.toJson(),
      };

  /// Creates a copy of this event with the given fields replaced.
  ///
  /// **Cipher-safety note.** If any message in the resolved `input.messages`
  /// list carries cipher data (`encryptedValue != null`), the `rawEvent`
  /// parameter is silently forced to `null` regardless of the value the caller
  /// supplies. This mirrors the `fromJson` invariant that prevents the raw wire
  /// map from leaking cipher payloads through `rawEvent`. Direct construction
  /// enforces the same restriction while the input carries cipher fields.
  // See `_Unset` (top of file) for the sentinel rationale.
  @override
  RunStartedEvent copyWith({
    Object? metadata = kUnsetSentinel,
    String? threadId,
    String? runId,
    Object? protocolVersion = kUnsetSentinel,
    Object? parentRunId = kUnsetSentinel,
    Object? input = kUnsetSentinel,
    int? timestamp,
    Object? rawEvent = kUnsetSentinel,
  }) {
    // The sentinel check MUST come before the type check — if input IS the
    // sentinel, `input is! RunAgentInput?` evaluates true (Object is not
    // RunAgentInput?) and would incorrectly throw. Swapping the two conditions
    // breaks all no-arg copyWith() calls.
    if (!identical(input, kUnsetSentinel) && input is! RunAgentInput?) {
      throw ArgumentError.value(
        input,
        'input',
        'must be RunAgentInput?, null, or kUnsetSentinel',
      );
    }
    final newInput =
        identical(input, kUnsetSentinel) ? this.input : input as RunAgentInput?;
    // Re-apply the fromJson cipher-scrub invariant on the resolved input.
    final hasCipher = newInput != null &&
        _messagesHaveCipher(
          newInput.messages.map((message) => message.toJson()),
        );
    // Log in all builds (including release) when a caller passes a non-null
    // rawEvent that will be silently scrubbed. The force-to-null below is
    // the authoritative safety measure; the log helps callers diagnose
    // unexpected scrub in production without crashing.
    if (hasCipher && !identical(rawEvent, kUnsetSentinel) && rawEvent != null) {
      developer.log(
        'RunStartedEvent.copyWith: rawEvent is silently forced to null '
        'when any input message carries encryptedValue.',
        name: 'ag_ui.cipher_scrub',
        level: 900, // WARNING
      );
    }
    final dynamic resolvedRaw;
    if (hasCipher) {
      resolvedRaw = null;
    } else if (identical(rawEvent, kUnsetSentinel)) {
      resolvedRaw = this.rawEvent;
    } else {
      resolvedRaw = rawEvent;
    }
    return RunStartedEvent(
      metadata: resolveNullableCopy<Metadata>(metadata, this.metadata),
      threadId: threadId ?? this.threadId,
      runId: runId ?? this.runId,
      protocolVersion: identical(protocolVersion, kUnsetSentinel)
          ? this.protocolVersion
          : protocolVersion as String?,
      parentRunId: identical(parentRunId, kUnsetSentinel)
          ? this.parentRunId
          : parentRunId as String?,
      input: newInput,
      timestamp: timestamp ?? this.timestamp,
      rawEvent: resolvedRaw,
    );
  }
}

/// Event indicating that a run has finished
final class RunFinishedEvent extends BaseEvent {
  final String threadId;
  final String runId;
  final RunFinishedOutcome? outcome;

  /// Optional run-completion payload (`z.any().optional()` /
  /// `Optional[Any] = None` in TS/Python). On the wire, an explicit
  /// `'result': null` and an absent `result` key are equivalent — both
  /// produce a [RunFinishedEvent] with `result == null`, and [toJson]
  /// drops the key when `result` is null.
  ///
  /// The [kUnsetSentinel] on [copyWith] (`Object? result = kUnsetSentinel`)
  /// is for in-memory disambiguation only — it lets callers explicitly clear
  /// a previously-set result without constructing a new event. It is NOT a
  /// wire-protocol distinction: both `null` and absent produce identical
  /// `toJson` output (key omitted). Do not mirror the
  /// `ActivitySnapshotEvent.content` always-emit pattern here; the protocol
  /// does not require [RunFinishedEvent.result] on the wire. If you need the
  /// distinction visible in the wire output, construct a new [RunFinishedEvent]
  /// directly with the field always emitted.
  final dynamic result;

  /// Token usage accrued by this run, grouped by provider and model.
  final List<TokenUsage>? usage;

  const RunFinishedEvent({
    required this.threadId,
    required this.runId,
    this.result,
    this.outcome,
    this.usage,
    super.timestamp,
    super.metadata,
    super.rawEvent,
  }) : super(eventType: EventType.runFinished);

  factory RunFinishedEvent.fromJson(Map<String, dynamic> json) {
    try {
      // Unlike StateSnapshotEvent / RawEvent / CustomEvent / ActivitySnapshotEvent
      // which use containsKey to enforce key presence, `result` is truly optional
      // (canonical `z.any().optional()` / `Optional[Any] = None`). An absent key
      // and an explicit `'result': null` are equivalent — both produce `result == null`.
      return RunFinishedEvent(
        metadata: _readMetadata(json),
        threadId: JsonDecoder.requireEitherField<String>(
          json,
          'threadId',
          'thread_id',
        ),
        runId: JsonDecoder.requireEitherField<String>(json, 'runId', 'run_id'),
        result: json['result'],
        outcome: _readRunFinishedOutcome(json),
        usage: readTokenUsageList(json),
        timestamp: JsonDecoder.optionalIntField(json, 'timestamp'),
        rawEvent: _readRawEvent(json),
      );
    } on AGUIValidationError catch (error) {
      throw interrupt_wire.sanitizeValidationError(
        enclosingJson: json,
        error: error,
      );
    }
  }

  @override
  Map<String, dynamic> toJson() => {
        ...super.toJson(),
        'threadId': threadId,
        'runId': runId,
        if (result != null) 'result': result,
        if (usage != null) 'usage': encodeTokenUsageList(usage),
        if (outcome != null) 'outcome': outcome!.toJson(),
      };

  // See `_Unset` (top of file) for the sentinel rationale.
  @override
  RunFinishedEvent copyWith({
    Object? metadata = kUnsetSentinel,
    String? threadId,
    String? runId,
    Object? result = kUnsetSentinel,
    Object? outcome = kUnsetSentinel,
    Object? usage = kUnsetSentinel,
    int? timestamp,
    dynamic rawEvent,
  }) {
    return RunFinishedEvent(
      metadata: resolveNullableCopy<Metadata>(metadata, this.metadata),
      threadId: threadId ?? this.threadId,
      runId: runId ?? this.runId,
      result: identical(result, kUnsetSentinel) ? this.result : result,
      outcome: identical(outcome, kUnsetSentinel)
          ? this.outcome
          : outcome as RunFinishedOutcome?,
      usage: identical(usage, kUnsetSentinel)
          ? this.usage
          : usage == null
              ? null
              : List<TokenUsage>.from(usage as List<Object?>),
      timestamp: timestamp ?? this.timestamp,
      rawEvent: rawEvent ?? this.rawEvent,
    );
  }
}

/// Event indicating that a run has encountered an error
final class RunErrorEvent extends BaseEvent {
  final String message;

  /// Optional machine-readable error code.
  final String? code;

  /// Token usage accrued before this run failed.
  final List<TokenUsage>? usage;

  const RunErrorEvent({
    required this.message,
    this.code,
    this.usage,
    super.timestamp,
    super.metadata,
    super.rawEvent,
  }) : super(eventType: EventType.runError);

  factory RunErrorEvent.fromJson(Map<String, dynamic> json) {
    return RunErrorEvent(
      metadata: _readMetadata(json),
      message: JsonDecoder.requireField<String>(json, 'message'),
      code: JsonDecoder.optionalField<String>(json, 'code'),
      usage: readTokenUsageList(json),
      timestamp: JsonDecoder.optionalIntField(json, 'timestamp'),
      rawEvent: _readRawEvent(json),
    );
  }

  @override
  Map<String, dynamic> toJson() => {
        ...super.toJson(),
        'message': message,
        if (code != null) 'code': code,
        if (usage != null) 'usage': encodeTokenUsageList(usage),
      };

  @override
  RunErrorEvent copyWith({
    Object? metadata = kUnsetSentinel,
    String? message,
    Object? code = kUnsetSentinel,
    Object? usage = kUnsetSentinel,
    int? timestamp,
    dynamic rawEvent,
  }) {
    return RunErrorEvent(
      metadata: resolveNullableCopy<Metadata>(metadata, this.metadata),
      message: message ?? this.message,
      code: identical(code, kUnsetSentinel) ? this.code : code as String?,
      usage: identical(usage, kUnsetSentinel)
          ? this.usage
          : usage == null
              ? null
              : List<TokenUsage>.from(usage as List<Object?>),
      timestamp: timestamp ?? this.timestamp,
      rawEvent: rawEvent ?? this.rawEvent,
    );
  }
}

/// Event indicating that a step has started
final class StepStartedEvent extends _SubagentAttributedEvent {
  final String stepName;

  const StepStartedEvent({
    required this.stepName,
    super.timestamp,
    super.metadata,
    super.subagentRunId,
    super.rawEvent,
  }) : super(eventType: EventType.stepStarted);

  factory StepStartedEvent.fromJson(Map<String, dynamic> json) {
    return StepStartedEvent(
      metadata: _readMetadata(json),
      subagentRunId: _readSubagentRunId(json),
      stepName: JsonDecoder.requireEitherField<String>(
        json,
        'stepName',
        'step_name',
      ),
      timestamp: JsonDecoder.optionalIntField(json, 'timestamp'),
      rawEvent: _readRawEvent(json),
    );
  }

  @override
  Map<String, dynamic> toJson() => {
        ...super.toJson(),
        'stepName': stepName,
      };

  @override
  StepStartedEvent copyWith({
    Object? metadata = kUnsetSentinel,
    Object? subagentRunId = kUnsetSentinel,
    String? stepName,
    int? timestamp,
    dynamic rawEvent,
  }) {
    return StepStartedEvent(
      metadata: resolveNullableCopy<Metadata>(metadata, this.metadata),
      subagentRunId: resolveNullableCopy<String>(
        subagentRunId,
        this.subagentRunId,
      ),
      stepName: stepName ?? this.stepName,
      timestamp: timestamp ?? this.timestamp,
      rawEvent: rawEvent ?? this.rawEvent,
    );
  }
}

/// Event indicating that a step has finished
final class StepFinishedEvent extends _SubagentAttributedEvent {
  final String stepName;

  const StepFinishedEvent({
    required this.stepName,
    super.timestamp,
    super.metadata,
    super.subagentRunId,
    super.rawEvent,
  }) : super(eventType: EventType.stepFinished);

  factory StepFinishedEvent.fromJson(Map<String, dynamic> json) {
    return StepFinishedEvent(
      metadata: _readMetadata(json),
      subagentRunId: _readSubagentRunId(json),
      stepName: JsonDecoder.requireEitherField<String>(
        json,
        'stepName',
        'step_name',
      ),
      timestamp: JsonDecoder.optionalIntField(json, 'timestamp'),
      rawEvent: _readRawEvent(json),
    );
  }

  @override
  Map<String, dynamic> toJson() => {
        ...super.toJson(),
        'stepName': stepName,
      };

  @override
  StepFinishedEvent copyWith({
    Object? metadata = kUnsetSentinel,
    Object? subagentRunId = kUnsetSentinel,
    String? stepName,
    int? timestamp,
    dynamic rawEvent,
  }) {
    return StepFinishedEvent(
      metadata: resolveNullableCopy<Metadata>(metadata, this.metadata),
      subagentRunId: resolveNullableCopy<String>(
        subagentRunId,
        this.subagentRunId,
      ),
      stepName: stepName ?? this.stepName,
      timestamp: timestamp ?? this.timestamp,
      rawEvent: rawEvent ?? this.rawEvent,
    );
  }
}
