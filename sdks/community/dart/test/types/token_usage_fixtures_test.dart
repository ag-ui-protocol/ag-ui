import 'dart:convert';
import 'dart:io';

import 'package:ag_ui/ag_ui.dart';
import 'package:test/test.dart';

void main() {
  final fixtures = Directory('../../../spec/1.0/fixtures');
  for (final type in ['RunFinishedEvent', 'RunErrorEvent']) {
    for (final valid in [true, false]) {
      final folder =
          Directory('${fixtures.path}/$type/${valid ? 'valid' : 'invalid'}');
      final files = folder.listSync().whereType<File>().where(
            (file) =>
                file.path.split('/').last.startsWith('usage') &&
                file.path.endsWith('.json') &&
                !file.path.endsWith('.expect.json'),
          );
      for (final file in files) {
        test('canonical ${file.path}', () {
          final json =
              jsonDecode(file.readAsStringSync()) as Map<String, dynamic>;
          if (valid) {
            final event = BaseEvent.fromJson(json);
            expect(event.toJson()['usage'], json['usage']);
            expect(
                const EventDecoder()
                    .decodeSSE(EventEncoder().encodeSSE(event))
                    .toJson()['usage'],
                json['usage'],);
          } else {
            expect(() => BaseEvent.fromJson(json),
                throwsA(isA<AGUIValidationError>()),);
            expect(() => const EventDecoder().decodeJson(json),
                throwsA(isA<DecodingError>()),);
          }
        });
      }
    }
  }
}
