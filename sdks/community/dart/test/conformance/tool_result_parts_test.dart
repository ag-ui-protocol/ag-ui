// Multipart tool results (#3573): the 1.0 schema allows a
// TOOL_CALL_RESULT / ToolMessage `content` to be plain text or an ordered
// list of content parts (`string | ContentPart[]`). The Dart models
// stored a plain `String`, so both shared multipart streams failed at
// `TOOL_CALL_RESULT.content` in `AgUiClient`.
//
// This file drives the two shared fixtures through the public client,
// round-trips parts through a streamed TOOL_CALL_RESULT, a ToolMessage in
// a message snapshot, and re-encoding for replay, and rejects malformed
// known content. Plain text stays a control throughout.
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:ag_ui/ag_ui.dart';
import 'package:http/http.dart' as http;
import 'package:test/test.dart';

class _MockStreamingClient extends http.BaseClient {
  _MockStreamingClient(this._handler);

  final Future<http.StreamedResponse> Function(http.BaseRequest) _handler;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) =>
      _handler(request);
}

/// The events a fixture stream delivered before completion or rejection,
/// plus the rejection error, if any.
typedef _DriveResult = ({List<BaseEvent> delivered, Object? error});

Future<_DriveResult> _drive(List<dynamic> stream) async {
  final sse = stream
      .map((event) => utf8.encode('data: ${json.encode(event)}\n\n'))
      .toList();
  final mock = _MockStreamingClient(
    (_) async => http.StreamedResponse(
      Stream.fromIterable(sse),
      200,
      headers: {'content-type': 'text/event-stream'},
    ),
  );
  final client = AgUiClient(
    config: AgUiClientConfig(baseUrl: 'https://api.example.com'),
    httpClient: mock,
  );
  final delivered = <BaseEvent>[];
  Object? error;
  try {
    await for (final event
        in client.runAgent('test_endpoint', const SimpleRunAgentInput())) {
      delivered.add(event);
    }
  } on Object catch (e) {
    error = e;
  } finally {
    await client.close();
  }
  return (delivered: delivered, error: error);
}

Map<String, dynamic> _loadFixture(String name) {
  final file = File('../../../spec/1.0/conformance/streams/$name.json');
  return json.decode(file.readAsStringSync()) as Map<String, dynamic>;
}

/// Assembles the conversation messages from delivered events.
///
/// Same rules as the #3572 conformance harness: text messages
/// (START/CONTENT/END), tool calls (START/ARGS/END on the parent assistant
/// message) and tool results (minted after the parent assistant message).
/// A MESSAGES_SNAPSHOT restates the conversation. The tool message takes
/// the multipart union's `toJson()` so parts survive unchanged.
List<Map<String, dynamic>> _assembleMessages(List<BaseEvent> events) {
  final messages = <Map<String, dynamic>>[];
  Map<String, dynamic>? findMessage(String id) {
    for (final message in messages) {
      if (message['id'] == id) {
        return message;
      }
    }
    return null;
  }

  for (final event in events) {
    switch (event) {
      case TextMessageStartEvent(:final messageId, :final role):
        messages.add({
          'id': messageId,
          'role': role.value,
          'content': '',
        });
      case TextMessageContentEvent(:final messageId, :final delta):
        final message = findMessage(messageId);
        if (message != null) {
          message['content'] = '${message['content']}$delta';
        }
      case ToolCallStartEvent(
          :final toolCallId,
          :final toolCallName,
          :final parentMessageId,
        ):
        var parent =
            parentMessageId == null ? null : findMessage(parentMessageId);
        parent ??= {
          'id': parentMessageId,
          'role': 'assistant',
          'content': '',
          'toolCalls': <Map<String, dynamic>>[],
        };
        if (!messages.contains(parent)) {
          messages.add(parent);
        }
        (parent['toolCalls'] as List).add({
          'id': toolCallId,
          'name': toolCallName,
          'args': '',
        });
      case ToolCallArgsEvent(:final toolCallId, :final delta):
        for (final message in messages) {
          final calls = message['toolCalls'] as List?;
          if (calls == null) {
            continue;
          }
          for (final call in calls.cast<Map<String, dynamic>>()) {
            if (call['id'] == toolCallId) {
              call['args'] = '${call['args']}$delta';
            }
          }
        }
      case ToolCallResultEvent(
          :final messageId,
          :final toolCallId,
          :final content,
        ):
        var parentIndex = -1;
        for (var i = 0; i < messages.length; i++) {
          final calls = messages[i]['toolCalls'] as List?;
          if (calls != null &&
              calls.any(
                (call) => (call as Map<String, dynamic>)['id'] == toolCallId,
              )) {
            parentIndex = i;
            break;
          }
        }
        final toolMessage = <String, dynamic>{
          'id': messageId,
          'role': 'tool',
          'toolCallId': toolCallId,
          'content': content.toJson(),
        };
        messages.insert(parentIndex + 1, toolMessage);
      case MessagesSnapshotEvent(messages: final snapshotMessages):
        messages
          ..clear()
          ..addAll(
            snapshotMessages.map(
              (message) => message.toJson(),
            ),
          );
      default:
        break;
    }
  }
  return messages;
}

/// Projects [actual] onto the keys [expected] names, recursing into maps
/// and lists, so a fixture can subset-match a message without naming
/// every field.
Object? _project(Object? actual, Object? expected) {
  if (expected is Map<String, dynamic>) {
    final actualMap = actual! as Map<String, dynamic>;
    return {
      for (final key in expected.keys)
        key: _project(actualMap[key], expected[key]),
    };
  }
  if (expected is List) {
    final actualList = actual! as List;
    return [
      for (var i = 0; i < expected.length; i++)
        _project(actualList[i], expected[i]),
    ];
  }
  return actual;
}

void _assertMessages(
  List<Map<String, dynamic>> actual,
  Map<String, dynamic> expected,
) {
  expect(actual.length, equals(expected['messageCount']));
  final expectedMessages = expected['messages'] as List;
  for (var i = 0; i < expectedMessages.length; i++) {
    final expectedMessage = expectedMessages[i] as Map<String, dynamic>;
    expect(_project(actual[i], expectedMessage), equals(expectedMessage));
  }
}

void main() {
  group('multipart tool-result fixtures through the public client (#3573)',
      () {
    test('tool-result-parts-mint-tool-message', () async {
      final fixture = _loadFixture('tool-result-parts-mint-tool-message');
      final expected = fixture['expect'] as Map<String, dynamic>;
      final result = await _drive(fixture['stream'] as List<dynamic>);
      expect(result.error, isNull, reason: '${result.error}');
      expect(
        result.delivered.map((event) => event.type).toList(),
        equals([
          'RUN_STARTED',
          'TOOL_CALL_START',
          'TOOL_CALL_ARGS',
          'TOOL_CALL_END',
          'TOOL_CALL_RESULT',
          'TEXT_MESSAGE_START',
          'TEXT_MESSAGE_CONTENT',
          'TEXT_MESSAGE_END',
          'RUN_FINISHED',
        ]),
      );
      final toolResult = result.delivered
          .whereType<ToolCallResultEvent>()
          .single;
      final content = toolResult.content;
      expect(content, isA<PartsToolResultContent>());
      final parts = (content as PartsToolResultContent).parts;
      expect(parts, hasLength(2));
      expect(parts[0], isA<TextInputContent>());
      expect(
        (parts[0] as TextInputContent).text,
        'Invoice INV-2291 attached.',
      );
      expect(parts[1], isA<DocumentInputContent>());
      final document = parts[1] as DocumentInputContent;
      expect(document.id, 'toolparts-doc');
      expect(document.source, isA<UrlSource>());
      expect(
        (document.source as UrlSource).value,
        'https://example.com/invoices/INV-2291.pdf',
      );
      expect(
        (document.source as UrlSource).mimeType,
        'application/pdf',
      );
      expect(document.metadata, {'title': 'INV-2291'});
      _assertMessages(_assembleMessages(result.delivered), expected);
    });

    test('tool-result-file-source-passes-through', () async {
      final fixture = _loadFixture('tool-result-file-source-passes-through');
      final expected = fixture['expect'] as Map<String, dynamic>;
      final result = await _drive(fixture['stream'] as List<dynamic>);
      expect(result.error, isNull, reason: '${result.error}');
      final toolResult = result.delivered
          .whereType<ToolCallResultEvent>()
          .single;
      final content = toolResult.content;
      expect(content, isA<PartsToolResultContent>());
      final parts = (content as PartsToolResultContent).parts;
      expect(parts, hasLength(2));
      final document = parts[1] as DocumentInputContent;
      expect(document.id, 'toolfile-doc');
      // The file handle is opaque: it must pass through unchanged —
      // neither rewritten as a URL nor dropped.
      expect(document.source, isA<FileSource>());
      final source = document.source as FileSource;
      expect(source.value, 'file-abc123');
      expect(source.provider, 'openai');
      expect(source.mimeType, 'application/pdf');
      expect(document.metadata, {'title': 'INV-2291'});
      _assertMessages(_assembleMessages(result.delivered), expected);
    });
  });

  group('ToolResultContent round-trips', () {
    const partsJson = [
      {
        'type': 'text',
        'text': 'Invoice INV-2291 attached.',
      },
      {
        'type': 'document',
        'id': 'toolparts-doc',
        'source': {
          'type': 'url',
          'value': 'https://example.com/invoices/INV-2291.pdf',
          'mimeType': 'application/pdf',
        },
        'metadata': {'title': 'INV-2291'},
      },
    ];

    test('streamed TOOL_CALL_RESULT re-encodes for replay', () {
      final event = ToolCallResultEvent.fromJson({
        'type': 'TOOL_CALL_RESULT',
        'messageId': 'toolparts-t1',
        'toolCallId': 'toolparts-c1',
        'content': partsJson,
      });
      final replayed = ToolCallResultEvent.fromJson(event.toJson());
      expect(replayed.toJson(), equals(event.toJson()));
      expect(
        (replayed.content as PartsToolResultContent).parts,
        hasLength(2),
      );
    });

    test('ToolMessage in a message snapshot round-trips', () {
      final snapshot = MessagesSnapshotEvent.fromJson({
        'type': 'MESSAGES_SNAPSHOT',
        'messages': [
          {
            'id': 'toolparts-a1',
            'role': 'assistant',
            'content': '',
          },
          {
            'id': 'toolparts-t1',
            'role': 'tool',
            'toolCallId': 'toolparts-c1',
            'content': partsJson,
          },
        ],
      });
      final toolMessage = snapshot.messages[1] as ToolMessage;
      expect(
        toolMessage.content,
        isNull,
        reason: 'multipart content has no single text projection',
      );
      expect(
        toolMessage.messageContent,
        isA<PartsToolResultContent>(),
      );
      // Re-encoding reproduces the wire form verbatim.
      final wire = toolMessage.toJson();
      expect(wire['content'], equals(partsJson));
      expect(ToolMessage.fromJson(wire).toJson(), equals(wire));
    });

    test('plain text stays the control on both models', () {
      const text = '3 results found.';
      final event = ToolCallResultEvent(
        messageId: 'm1',
        toolCallId: 'c1',
        content: text,
      );
      expect(event.content, isA<TextToolResultContent>());
      expect(event.toJson()['content'], text);
      expect(
        ToolCallResultEvent.fromJson(event.toJson()).content,
        isA<TextToolResultContent>(),
      );

      const message = ToolMessage.fromContent(
        id: 'm1',
        messageContent: TextToolResultContent(text),
        toolCallId: 'c1',
      );
      expect(message.content, text);
      expect(message.toJson()['content'], text);
      expect(ToolMessage.fromJson(message.toJson()).content, text);
    });

    test('an empty parts list decodes (mirrors canonical z.array)', () {
      final event = ToolCallResultEvent.fromJson({
        'type': 'TOOL_CALL_RESULT',
        'messageId': 'm1',
        'toolCallId': 'c1',
        'content': <Object>[],
      });
      expect(
        (event.content as PartsToolResultContent).parts,
        isEmpty,
      );
      expect(event.toJson()['content'], equals(<Object>[]));
    });

    test('empty parts received via public client resend as history (#3606)',
        () async {
      // Receive: a streamed TOOL_CALL_RESULT with `content: []`.
      final result = await _drive([
        {
          'type': 'RUN_STARTED',
          'threadId': 't-empty',
          'runId': 'r-1',
          'protocolVersion': '1.0',
        },
        {
          'type': 'TOOL_CALL_START',
          'toolCallId': 'empty-c1',
          'toolCallName': 'get_invoice',
          'parentMessageId': 'empty-a1',
        },
        {'type': 'TOOL_CALL_ARGS', 'toolCallId': 'empty-c1', 'delta': '{}'},
        {'type': 'TOOL_CALL_END', 'toolCallId': 'empty-c1'},
        {
          'type': 'TOOL_CALL_RESULT',
          'messageId': 'empty-t1',
          'toolCallId': 'empty-c1',
          'content': <Object>[],
        },
        {'type': 'RUN_FINISHED', 'threadId': 't-empty', 'runId': 'r-1'},
      ]);
      expect(result.error, isNull, reason: '${result.error}');
      final assembled = _assembleMessages(result.delivered);
      final toolJson = assembled.singleWhere((m) => m['role'] == 'tool');
      expect(toolJson['content'], equals(<Object>[]));
      final history = ToolMessage.fromJson(toolJson);

      // Resend: the same typed history through the public client must not
      // be rejected by outbound validation, and the wire form keeps [].
      String? sentBody;
      final mock = _MockStreamingClient((request) async {
        sentBody = (request as http.Request).body;
        return http.StreamedResponse(
          Stream.fromIterable([
            utf8.encode(
              'data: ${json.encode({
                    'type': 'RUN_FINISHED',
                    'threadId': 't-empty',
                    'runId': 'r-2',
                  })}\n\n',
            ),
          ]),
          200,
          headers: {'content-type': 'text/event-stream'},
        );
      });
      final client = AgUiClient(
        config: AgUiClientConfig(baseUrl: 'https://api.example.com'),
        httpClient: mock,
      );
      try {
        await client
            .runAgent(
              'test_endpoint',
              SimpleRunAgentInput(messages: [history]),
            )
            .drain<void>();
      } finally {
        await client.close();
      }
      final sent = json.decode(sentBody!) as Map<String, dynamic>;
      final sentTool = (sent['messages'] as List)
          .cast<Map<String, dynamic>>()
          .singleWhere((m) => m['role'] == 'tool');
      expect(sentTool['content'], equals(<Object>[]));
    });

    test('a minimal file source stays minimal', () {
      final message = ToolMessage.fromJson({
        'id': 'm1',
        'role': 'tool',
        'toolCallId': 'c1',
        'content': [
          {
            'type': 'document',
            'source': {'type': 'file', 'value': 'files/abc123'},
          },
        ],
      });
      final parts =
          (message.messageContent as PartsToolResultContent).parts;
      final source = (parts.single as DocumentInputContent).source;
      expect(source, isA<FileSource>());
      expect((source as FileSource).provider, isNull);
      expect(source.mimeType, isNull);
      expect(
        message.toJson()['content'],
        equals([
          {
            'type': 'document',
            'source': {'type': 'file', 'value': 'files/abc123'},
          },
        ]),
      );
    });
  });

  group('malformed known content is rejected (#3573)', () {
    test('a file source with no handle', () {
      expect(
        () => ToolMessage.fromJson({
          'id': 'm1',
          'role': 'tool',
          'toolCallId': 'c1',
          'content': [
            {
              'type': 'document',
              'source': {'type': 'file', 'provider': 'openai'},
            },
          ],
        }),
        throwsA(isA<AGUIValidationError>()),
      );
      expect(
        () => ToolCallResultEvent.fromJson({
          'type': 'TOOL_CALL_RESULT',
          'messageId': 'm2',
          'toolCallId': 'c1',
          'content': [
            {
              'type': 'document',
              'source': {'type': 'file', 'provider': 'openai'},
            },
          ],
        }),
        throwsA(isA<AGUIValidationError>()),
      );
    });

    test('a part whose type the protocol does not model', () {
      expect(
        () => ToolMessage.fromJson({
          'id': 'm1',
          'role': 'tool',
          'toolCallId': 'c1',
          'content': [
            {
              'type': 'search_result',
              'source': 'https://example.com',
              'title': 'x',
            },
          ],
        }),
        throwsA(isA<AGUIValidationError>()),
      );
    });

    test('a text part with no text', () {
      expect(
        () => ToolMessage.fromJson({
          'id': 'm1',
          'role': 'tool',
          'toolCallId': 'c1',
          'content': [
            {'type': 'text'},
          ],
        }),
        throwsA(isA<AGUIValidationError>()),
      );
    });

    test('a document part with no source', () {
      expect(
        () => ToolMessage.fromJson({
          'id': 'm1',
          'role': 'tool',
          'toolCallId': 'c1',
          'content': [
            {'type': 'document', 'id': 'd1'},
          ],
        }),
        throwsA(isA<AGUIValidationError>()),
      );
    });

    test('a bare object: structured data is serialised into text', () {
      expect(
        () => ToolMessage.fromJson({
          'id': 'm1',
          'role': 'tool',
          'toolCallId': 'c1',
          'content': {'temperature': 22.5},
        }),
        throwsA(isA<AGUIValidationError>()),
      );
    });

    test('a source arm the union does not model', () {
      expect(
        () => ToolMessage.fromJson({
          'id': 'm1',
          'role': 'tool',
          'toolCallId': 'c1',
          'content': [
            {
              'type': 'document',
              'source': {'type': 'blob', 'value': 'x'},
            },
          ],
        }),
        throwsA(isA<AGUIValidationError>()),
      );
    });

    test('a null metadata on a text part', () {
      expect(
        () => ToolMessage.fromJson({
          'id': 'm1',
          'role': 'tool',
          'toolCallId': 'c1',
          'content': [
            {'type': 'text', 'text': 'hi', 'metadata': null},
          ],
        }),
        throwsA(isA<AGUIValidationError>()),
      );
    });

    test(
        'public client rejects a well-formed legacy binary tool result '
        'before any request (#3606)', () async {
      var requests = 0;
      final mock = _MockStreamingClient((_) async {
        requests++;
        return http.StreamedResponse(
          const Stream<List<int>>.empty(),
          200,
          headers: {'content-type': 'text/event-stream'},
        );
      });
      final client = AgUiClient(
        config: AgUiClientConfig(baseUrl: 'https://api.example.com'),
        httpClient: mock,
      );
      addTearDown(client.close);
      final history = ToolMessage.multipart(
        id: 'binary-t1',
        toolCallId: 'binary-c1',
        parts: const [
          BinaryInputContent(
            mimeType: 'application/pdf',
            data: 'JVBERi0x',
          ),
        ],
      );
      await expectLater(
        client
            .runAgent(
              'test_endpoint',
              SimpleRunAgentInput(messages: [history]),
            )
            .drain<void>(),
        throwsA(isA<ValidationError>()),
      );
      expect(requests, 0, reason: 'rejection happens before any request');
    });

    test('legacy binary user content still sends (#3606)', () async {
      var requests = 0;
      String? sentBody;
      final mock = _MockStreamingClient((request) async {
        requests++;
        sentBody = (request as http.Request).body;
        return http.StreamedResponse(
          Stream.fromIterable([
            utf8.encode(
              'data: ${json.encode({
                    'type': 'RUN_FINISHED',
                    'threadId': 't-binary-user',
                    'runId': 'r-1',
                  })}\n\n',
            ),
          ]),
          200,
          headers: {'content-type': 'text/event-stream'},
        );
      });
      final client = AgUiClient(
        config: AgUiClientConfig(baseUrl: 'https://api.example.com'),
        httpClient: mock,
      );
      addTearDown(client.close);
      await client
          .runAgent(
            'test_endpoint',
            SimpleRunAgentInput(
              messages: [
                UserMessage.multimodal(
                  id: 'binary-u1',
                  parts: const [
                    BinaryInputContent(
                      mimeType: 'application/pdf',
                      data: 'JVBERi0x',
                    ),
                  ],
                ),
              ],
            ),
          )
          .drain<void>();
      expect(requests, 1);
      final sent = json.decode(sentBody!) as Map<String, dynamic>;
      final sentUser = (sent['messages'] as List)
          .cast<Map<String, dynamic>>()
          .singleWhere((m) => m['role'] == 'user');
      expect((sentUser['content'] as List).single['type'], 'binary');
    });

    test('a legacy binary part is not a 1.0 tool-result part', () {
      expect(
        () => ToolMessage.fromJson({
          'id': 'm1',
          'role': 'tool',
          'toolCallId': 'c1',
          'content': [
            {
              'type': 'binary',
              'mimeType': 'application/pdf',
              'data': 'JVBERi0x',
            },
          ],
        }),
        throwsA(isA<AGUIValidationError>()),
      );
    });

    test(
        'public encoder rejects a legacy binary tool result instead of '
        'emitting a frame the decoder refuses (#3606)', () {
      final event = ToolCallResultEvent.multipart(
        messageId: 'binary-m1',
        toolCallId: 'binary-c1',
        parts: const [
          BinaryInputContent(
            mimeType: 'application/pdf',
            data: 'JVBERi0x',
          ),
        ],
      );
      expect(
        () => EventEncoder().encodeSSE(event),
        throwsA(
          isA<AGUIValidationError>()
              .having((e) => e.field, 'field', 'content[0].type'),
        ),
      );
      // Direct ToolMessage serialization uses the same serializer.
      expect(
        () => ToolMessage.multipart(
          id: 'binary-m1',
          toolCallId: 'binary-c1',
          parts: const [
            BinaryInputContent(
              mimeType: 'application/pdf',
              data: 'JVBERi0x',
            ),
          ],
        ).toJson(),
        throwsA(isA<AGUIValidationError>()),
      );
    });

    test('public SSE round-trips plain text, empty, and file parts (#3606)',
        () {
      final encoder = EventEncoder();
      final decoder = EventDecoder();
      final events = <ToolCallResultEvent>[
        ToolCallResultEvent(
          messageId: 'm-text',
          toolCallId: 'c1',
          content: 'plain result',
        ),
        ToolCallResultEvent.multipart(
          messageId: 'm-empty',
          toolCallId: 'c1',
          parts: const [],
        ),
        ToolCallResultEvent.multipart(
          messageId: 'm-file',
          toolCallId: 'c1',
          parts: const [
            DocumentInputContent(
              source: FileSource(value: 'files/abc123'),
            ),
          ],
        ),
      ];
      for (final event in events) {
        final decoded = decoder.decodeSSE(encoder.encodeSSE(event));
        expect(decoded, isA<ToolCallResultEvent>());
        expect(
          (decoded as ToolCallResultEvent).content.toJson(),
          equals(event.content.toJson()),
        );
      }
    });
  });
}
