@TestOn('vm')
library;

import 'dart:convert';
import 'dart:io';

import 'package:ag_ui/ag_ui.dart';
import 'package:test/test.dart';

import 'support/chunk_stream.dart';

void main() {
  test('frozen fixture closes delegated message before its terminal', () async {
    final fixture = jsonDecode(
      File(
        '../../../spec/1.0/conformance/streams/subagent-terminal-closes-open-chunk-stream.json',
      ).readAsStringSync(),
    ) as Map<String, dynamic>;
    final result = await consumeChunks(
      (fixture['stream'] as List).cast<Map<String, dynamic>>(),
    );
    expect(result.errors, isEmpty);
    final expected = fixture['expectOverrides']['typescript']['eventTypes'];
    expect(result.events.map((event) => event.type), expected);
    expect(
      result.events
          .whereType<TextMessageContentEvent>()
          .map((e) => e.delta)
          .join(),
      'half assembled',
    );
    final end = result.events.whereType<TextMessageEndEvent>().single;
    expect(end.subagentRunId, fixture['stream'][1]['subagentRunId']);
  });
}
