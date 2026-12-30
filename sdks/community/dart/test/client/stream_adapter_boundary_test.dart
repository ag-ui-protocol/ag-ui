import 'dart:async';
import 'dart:convert';

import 'package:ag_ui/ag_ui.dart';
import 'package:http/http.dart' as http;
import 'package:test/test.dart';

enum _Mode { drop, expand, reverse, normalize }

class _Adapter extends EventStreamAdapter {
  _Adapter(this.mode);
  final _Mode mode;
  final inputs = <Object?>[];

  @override
  List<BaseEvent> adaptJsonToEvents(dynamic data) {
    inputs.add(data);
    final events = super.adaptJsonToEvents(data);
    return switch (mode) {
      _Mode.drop =>
        events.where((event) => event is! SubagentStartedEvent).toList(),
      _Mode.expand => events
          .expand(
            (event) => event is SubagentStartedEvent ? [event, event] : [event],
          )
          .toList(),
      _Mode.reverse => events.reversed.toList(),
      _Mode.normalize => [
          const CustomEvent(name: 'adapted', value: 'from injected adapter'),
        ],
    };
  }
}

class _Transport extends http.BaseClient {
  _Transport(this.payload);
  final Object payload;
  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async =>
      http.StreamedResponse(
        Stream.value(utf8.encode('data: ${jsonEncode(payload)}\n\n')),
        200,
        headers: {'content-type': 'text/event-stream'},
      );
}

Future<({List<BaseEvent> events, List<Object> errors})> _consume(
  Object payload,
  _Adapter adapter,
) async {
  final client = AgUiClient(
    config: AgUiClientConfig(baseUrl: 'http://localhost', maxRetries: 0),
    httpClient: _Transport(payload),
    streamAdapter: adapter,
  );
  final events = <BaseEvent>[];
  final errors = <Object>[];
  final done = Completer<void>();
  try {
    client
        .runAgent(
          'run',
          const SimpleRunAgentInput(threadId: 't', runId: 'r', messages: []),
        )
        .listen(events.add, onError: errors.add, onDone: done.complete);
    await done.future.timeout(const Duration(seconds: 2));
    return (events: events, errors: errors);
  } finally {
    await client.close();
  }
}

const _batch = <Map<String, dynamic>>[
  {'type': 'RUN_STARTED', 'threadId': 't', 'runId': 'r'},
  {
    'type': 'SUBAGENT_STARTED',
    'subagentRunId': 'child',
    'name': 'worker',
    'metadata': {'encryptedValue': 'adapter-private-canary'},
    'rawEvent': {'secret': 'adapter-private-canary'},
  },
  {'type': 'SUBAGENT_FINISHED', 'subagentRunId': 'child'},
  {'type': 'RUN_FINISHED', 'threadId': 't', 'runId': 'r'},
];

void main() {
  for (final mode in [_Mode.drop, _Mode.expand]) {
    test('injected $mode fails with a suppressed indexed error before delivery',
        () async {
      final result = await _consume(_batch, _Adapter(mode));
      expect(result.events, isEmpty);
      expect(result.errors, hasLength(1));
      final error = result.errors.single as DecodingError;
      expect(error.field, 'events[1].adapter');
      expect(error.actualValue, isNull);
      final cause = error.cause! as DecodingError;
      expect(cause.actualValue, isNull);
      expect(error.toString(), isNot(contains('adapter-private-canary')));
    });
  }

  test(
      'client controls batch order while preserving the standalone adapter API',
      () async {
    final adapter = _Adapter(_Mode.reverse);
    expect(adapter.adaptJsonToEvents(_batch).first, isA<RunFinishedEvent>());
    adapter.inputs.clear();
    final result = await _consume(_batch, adapter);
    expect(result.errors, isEmpty);
    expect(
      result.events.map((event) => event.type),
      _batch.map((wire) => wire['type']),
    );
    expect(adapter.inputs, hasLength(_batch.length));
    expect(
      adapter.inputs.every((entry) => entry is Map<String, dynamic>),
      isTrue,
    );
    expect((result.events[1] as SubagentStartedEvent).subagentRunId, 'child');
  });

  test('valid single-object overrides still supply their returned event',
      () async {
    final adapter = _Adapter(_Mode.normalize);
    final result =
        await _consume({'type': 'CUSTOM', 'name': 'wire', 'value': 0}, adapter);
    expect(result.errors, isEmpty);
    expect(adapter.inputs, hasLength(1));
    final event = result.events.single as CustomEvent;
    expect(event.name, 'adapted');
    expect(event.value, 'from injected adapter');
  });
}
