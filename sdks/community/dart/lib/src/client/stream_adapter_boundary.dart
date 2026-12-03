/// Binds injected adapters to individual wire objects at the client boundary.
library;

import '../encoder/decoder.dart';
import '../encoder/stream_adapter.dart';
import '../events/events.dart';
import 'errors.dart';

EventStreamAdapter bindClientStreamAdapter(EventStreamAdapter adapter) =>
    EventStreamAdapter(
      decoder: _SingleEntryDecoder(adapter),
      maxDataCodeUnits: adapter.maxDataCodeUnits,
    );

class _SingleEntryDecoder extends EventDecoder {
  const _SingleEntryDecoder(this.adapter);

  final EventStreamAdapter adapter;

  @override
  BaseEvent decodeJson(Map<String, dynamic> json) {
    final events = adapter.adaptJsonToEvents(json);
    if (events.length != 1) {
      throw const DecodingError(
        'Client stream adapters must return exactly one event per input object',
        field: 'adapter',
        expectedType: 'exactly one BaseEvent',
      );
    }
    return events.single;
  }
}
