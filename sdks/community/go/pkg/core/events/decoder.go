package events

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"

	"github.com/sirupsen/logrus"
)

// EventDecoder handles decoding of SSE events to Go SDK event types.
type EventDecoder struct {
	logger *logrus.Logger
}

// NewEventDecoder creates a new event decoder.
func NewEventDecoder(logger *logrus.Logger) *EventDecoder {
	if logger == nil {
		logger = logrus.New()
	}
	return &EventDecoder{logger: logger}
}

// DecodeEvent uses the JSON body's type when present. For legacy payloads
// without type, eventName supplies the type without synthesizing a timestamp.
func (ed *EventDecoder) DecodeEvent(eventName string, data []byte) (Event, error) {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(data, &fields); err != nil {
		return nil, fmt.Errorf("failed to decode event object: %w", err)
	}
	if fields == nil {
		return nil, fmt.Errorf("failed to decode event object: expected a JSON object")
	}

	eventType := EventType(eventName)
	if rawType, present := fields["type"]; present {
		var bodyType string
		if err := json.Unmarshal(rawType, &bodyType); err != nil || bodyType == "" {
			return nil, fmt.Errorf("failed to decode event type: type must be a nonempty string")
		}
		eventType = EventType(bodyType)
	}
	constructor, ok := eventConstructors[eventType]
	if !ok {
		ed.logger.WithField("event", eventType).Warn("Unknown event type")
		return nil, fmt.Errorf("unknown event type: %s", eventType)
	}
	event := constructor(&BaseEvent{EventType: eventType})

	var err error
	switch eventType {
	case EventTypeToolCallChunk, EventTypeSubagentStarted, EventTypeSubagentFinished, EventTypeSubagentError:
		// Preserve exact arbitrary JSON numbers for the former raw-fallback kinds.
		decoder := json.NewDecoder(bytes.NewReader(data))
		decoder.UseNumber()
		if err = decoder.Decode(event); err == nil {
			var extra json.RawMessage
			if err = decoder.Decode(&extra); err == nil {
				err = fmt.Errorf("multiple JSON values")
			} else if err == io.EOF {
				err = nil
			}
		}
	default:
		err = json.Unmarshal(data, event)
	}
	if err != nil {
		return nil, fmt.Errorf("failed to decode %s: %w", eventType, err)
	}
	// Struct decoding accepts case-folded keys; they cannot change dispatch.
	event.GetBaseEvent().EventType = eventType
	return event, nil
}
