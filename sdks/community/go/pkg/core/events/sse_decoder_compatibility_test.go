package events

import (
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestSSEDecoderNewConcreteTypesKeepEventName(t *testing.T) {
	for _, eventType := range []EventType{
		EventTypeToolCallChunk, EventTypeSubagentStarted,
		EventTypeSubagentFinished, EventTypeSubagentError,
	} {
		for _, payload := range []string{`{}`, `{"timestamp":42}`} {
			t.Run(string(eventType)+payload, func(t *testing.T) {
				event, err := NewEventDecoder(nil).DecodeEvent(string(eventType), []byte(payload))
				require.NoError(t, err)
				require.NotNil(t, event.GetBaseEvent())
				assert.Equal(t, eventType, event.Type())
				if payload == `{}` {
					assert.Nil(t, event.Timestamp())
				}
			})
		}
	}
}

func TestSSEDecoderPreservesSubagentResultNumbers(t *testing.T) {
	event, err := NewEventDecoder(nil).DecodeEvent("SUBAGENT_FINISHED", []byte(
		`{"type":"SUBAGENT_FINISHED","subagentRunId":"sub","result":{"id":9007199254740993,"fraction":1.2300,"exponent":9.007199254740993e15,"nested":[9007199254740993]}}`,
	))
	require.NoError(t, err)
	encoded, err := event.ToJSON()
	require.NoError(t, err)
	var wire struct {
		Result json.RawMessage `json:"result"`
	}
	require.NoError(t, json.Unmarshal(encoded, &wire))
	assert.Contains(t, string(wire.Result), `"id":9007199254740993`)
	assert.Contains(t, string(wire.Result), `"fraction":1.2300`)
	assert.Contains(t, string(wire.Result), `"exponent":9.007199254740993e15`)
	assert.Contains(t, string(wire.Result), `"nested":[9007199254740993]`)
}

func TestSSEDecoderNewConcreteTypesRejectTrailingJSON(t *testing.T) {
	for _, eventType := range []EventType{
		EventTypeToolCallChunk, EventTypeSubagentStarted,
		EventTypeSubagentFinished, EventTypeSubagentError,
	} {
		for _, payload := range []string{`{} {}`, `{} garbage`} {
			_, err := NewEventDecoder(nil).DecodeEvent(string(eventType), []byte(payload))
			assert.Error(t, err)
		}
	}
}

func TestSSEDecoderAcceptsToolCallContinuations(t *testing.T) {
	for _, payload := range []string{
		`{"type":"TOOL_CALL_CHUNK","parentMessageId":"message"}`,
		`{"type":"TOOL_CALL_CHUNK"}`,
	} {
		event, err := NewEventDecoder(nil).DecodeEvent("TOOL_CALL_CHUNK", []byte(payload))
		require.NoError(t, err)
		require.NoError(t, event.Validate())
		opening := NewToolCallChunkEvent().WithToolCallChunkID("tool").WithToolCallChunkName("lookup")
		require.NoError(t, ValidateSequence([]Event{opening, event}))
	}
}
