/// Internal readers for fields carried beside opaque encrypted payloads.
library;

import 'base.dart';

bool containsEncryptedValue(Object? value) {
  if (value is Map) {
    if (value.containsKey('encryptedValue') ||
        value.containsKey('encrypted_value')) {
      return true;
    }
    return value.values.any(containsEncryptedValue);
  }
  if (value is List) {
    return value.any(containsEncryptedValue);
  }
  return false;
}

AGUIValidationError sanitizeValidationError({
  required Map<String, dynamic> enclosingJson,
  required AGUIValidationError error,
  String? field,
}) {
  if (!containsEncryptedValue(enclosingJson)) {
    if (field == null || field == error.field) {
      return error;
    }
    return AGUIValidationError(
      message: error.message,
      field: field,
      value: error.value,
      json: error.json,
      cause: error.json == null ? error : null,
    );
  }
  final safeValue = error.value is String &&
          !_containsExactString(enclosingJson, error.value as String)
      ? error.value
      : error.value?.runtimeType.toString();
  return AGUIValidationError(
    message: _redactPayloadStrings(error.message, enclosingJson),
    field: field ?? error.field,
    value: safeValue,
  );
}

bool _containsExactString(Object? payload, String candidate) {
  if (payload is String) {
    return payload == candidate;
  }
  if (payload is Map) {
    return payload.values
        .any((value) => _containsExactString(value, candidate));
  }
  if (payload is List) {
    return payload.any((value) => _containsExactString(value, candidate));
  }
  return false;
}

String _redactPayloadStrings(String message, Object? payload) {
  final strings = <String>{};

  void collect(Object? value) {
    if (value is String && value.isNotEmpty) {
      strings.add(value);
    } else if (value is Map) {
      value.values.forEach(collect);
    } else if (value is List) {
      value.forEach(collect);
    }
  }

  collect(payload);
  final ordered = strings.toList()
    ..sort((a, b) => b.length.compareTo(a.length));
  var sanitized = message;
  for (final value in ordered) {
    sanitized = sanitized.replaceAll(value, '<redacted>');
  }
  return sanitized;
}

AGUIValidationError wrapNestedValidationError({
  required Map<String, dynamic> enclosingJson,
  required AGUIValidationError error,
  required String field,
}) {
  return sanitizeValidationError(
    enclosingJson: enclosingJson,
    error: error,
    field: field,
  );
}
