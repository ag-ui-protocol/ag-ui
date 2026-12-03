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

// DecodeEvent decodes a raw SSE event into the concrete type selected by
// eventName. The payload's type field remains authoritative when present.
// Types that previously used a raw fallback retain its SSE name and numbers.
func (ed *EventDecoder) DecodeEvent(eventName string, data []byte) (Event, error) {
	eventType := EventType(eventName)
	constructor, ok := eventConstructors[eventType]
	if !ok {
		ed.logger.WithField("event", eventName).Warn("Unknown event type")
		return nil, fmt.Errorf("unknown event type: %s", eventName)
	}
	// Use the shared factory mapping without preinitializing the base. Some
	// legacy payloads omit all base fields and historically keep a nil base.
	event := constructor(nil)

	var err error
	switch eventType {
	case EventTypeToolCallChunk, EventTypeSubagentStarted, EventTypeSubagentFinished, EventTypeSubagentError:
		// Preserve the old raw fallback without changing legacy typed decoding.
		event = constructor(&BaseEvent{EventType: eventType})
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
	return event, nil
}
