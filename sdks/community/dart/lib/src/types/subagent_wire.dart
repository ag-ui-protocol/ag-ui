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

void rejectSubagentOutcomeKeys(
  Map<String, dynamic> json,
  Set<String> allowed,
) {
  if (json.keys.any((key) => !allowed.contains(key))) {
    throw const AGUIValidationError(
      message: 'Unsupported subagent outcome field',
      field: 'outcome',
    );
  }
}
