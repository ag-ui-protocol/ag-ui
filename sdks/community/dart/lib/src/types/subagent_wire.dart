/// Internal boundary helpers for subagent models.
library;

import 'base.dart';

T? subagentNullableCopy<T>(Object? value, T? previous) =>
    identical(value, kUnsetSentinel) ? previous : value as T?;

/// Keep arbitrary carried JSON out of diagnostics, including nested failures.
AGUIValidationError subagentValidationError(
  AGUIValidationError error, {
  String? field,
}) =>
    AGUIValidationError(
      message: error.message,
      field: field ?? error.field,
    );
