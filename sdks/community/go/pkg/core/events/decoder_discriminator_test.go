package events

import (
	"reflect"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestSSEDecoderBodyDiscriminatorChoosesConcreteType(t *testing.T) {
	cases := []struct {
		name    string
		header  string
		payload string
		want    Event
		kind    EventType
	}{
		{"run error cannot become success", "RUN_FINISHED", `{"type":"RUN_ERROR","message":"denied","code":"AUTH","timestamp":42,"metadata":{"trace":"t"},"rawEvent":{"provider":"p"}}`, &RunErrorEvent{}, EventTypeRunError},
		{"legacy typed mismatch", "TEXT_MESSAGE_START", `{"type":"TEXT_MESSAGE_END","messageId":"m"}`, &TextMessageEndEvent{}, EventTypeTextMessageEnd},
		{"new kind from legacy header", "RUN_FINISHED", `{"type":"SUBAGENT_FINISHED","subagentRunId":"s","result":{"id":9007199254740993,"fraction":1.2300,"exponent":9.007199254740993e15}}`, &SubagentFinishedEvent{}, EventTypeSubagentFinished},
		{"legacy kind from new header", "SUBAGENT_FINISHED", `{"type":"CUSTOM","name":"update","value":{"fraction":1.25}}`, &CustomEvent{}, EventTypeCustom},
		{"legacy thinking payload", "REASONING_MESSAGE_CONTENT", `{"type":"THINKING_TEXT_MESSAGE_CONTENT","delta":"legacy"}`, &ThinkingTextMessageContentEvent{}, EventTypeThinkingTextMessageContent},
		{"reasoning payload", "THINKING_TEXT_MESSAGE_CONTENT", `{"type":"REASONING_MESSAGE_CONTENT","messageId":"m","delta":"reason"}`, &ReasoningMessageContentEvent{}, EventTypeReasoningMessageContent},
		{"ignored unknown header", "provider.progress", `{"type":"RUN_ERROR","message":"denied"}`, &RunErrorEvent{}, EventTypeRunError},
		{"ignored empty header", "", `{"type":"RUN_ERROR","message":"denied"}`, &RunErrorEvent{}, EventTypeRunError},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			event, err := NewEventDecoder(nil).DecodeEvent(tc.header, []byte(tc.payload))
			require.NoError(t, err)
			require.Equal(t, reflect.TypeOf(tc.want), reflect.TypeOf(event))
			require.NotNil(t, event.GetBaseEvent())
			assert.Equal(t, tc.kind, event.Type())
			direct, err := EventFromJSON([]byte(tc.payload))
			require.NoError(t, err)
			assert.Equal(t, reflect.TypeOf(direct), reflect.TypeOf(event))
			assert.Equal(t, direct.Type(), event.Type())
			switch typed := event.(type) {
			case *RunErrorEvent:
				assert.Equal(t, "denied", typed.Message)
				if tc.name == "run error cannot become success" {
					require.NotNil(t, typed.Timestamp())
					assert.EqualValues(t, 42, *typed.Timestamp())
					assert.Equal(t, "t", typed.Metadata["trace"])
					assert.Equal(t, map[string]any{"provider": "p"}, typed.RawEvent)
				}
			case *SubagentFinishedEvent:
				encoded, err := typed.ToJSON()
				require.NoError(t, err)
				assert.Contains(t, string(encoded), `"id":9007199254740993`)
				assert.Contains(t, string(encoded), `"fraction":1.2300`)
				assert.Contains(t, string(encoded), `"exponent":9.007199254740993e15`)
			case *CustomEvent:
				value, ok := typed.Value.(map[string]any)
				require.True(t, ok)
				// Existing typed kinds keep encoding/json's float64 values.
				assert.IsType(t, float64(0), value["fraction"])
			}
		})
	}
}

func TestSSEDecoderMissingBodyTypeUsesHeader(t *testing.T) {
	for _, tc := range []struct {
		header  EventType
		payload string
		want    Event
	}{
		{EventTypeRunStarted, `{"threadId":"t","runId":"r"}`, &RunStartedEvent{}},
		{EventTypeTextMessageEnd, `{"messageId":"m","timestamp":42}`, &TextMessageEndEvent{}},
		{EventTypeThinkingTextMessageContent, `{"delta":"legacy"}`, &ThinkingTextMessageContentEvent{}},
		{EventTypeSubagentFinished, `{"subagentRunId":"s","result":{"id":9007199254740993}}`, &SubagentFinishedEvent{}},
	} {
		t.Run(string(tc.header), func(t *testing.T) {
			event, err := NewEventDecoder(nil).DecodeEvent(string(tc.header), []byte(tc.payload))
			require.NoError(t, err)
			assert.Equal(t, reflect.TypeOf(tc.want), reflect.TypeOf(event))
			require.NotNil(t, event.GetBaseEvent())
			assert.Equal(t, tc.header, event.Type())
			if tc.header == EventTypeTextMessageEnd {
				require.NotNil(t, event.Timestamp())
				assert.EqualValues(t, 42, *event.Timestamp())
			} else {
				assert.Nil(t, event.Timestamp())
			}
		})
	}
	_, err := EventFromJSON([]byte(`{"messageId":"m"}`))
	require.Error(t, err, "plain JSON decoding has no header fallback")
}

func TestSSEDecoderMalformedBodyTypeDoesNotUseHeader(t *testing.T) {
	for _, value := range []string{`null`, `""`, `42`, `true`, `{}`, `[]`, `"FUTURE_EVENT"`} {
		for _, header := range []string{"RUN_FINISHED", "SUBAGENT_FINISHED"} {
			t.Run(header+value, func(t *testing.T) {
				payload := []byte(`{"type":` + value + `,"threadId":"t","runId":"r"}`)
				event, err := NewEventDecoder(nil).DecodeEvent(header, payload)
				require.Error(t, err)
				assert.Nil(t, event)
			})
		}
	}
	for _, payload := range []string{`null`, `[]`, `"RUN_FINISHED"`} {
		event, err := NewEventDecoder(nil).DecodeEvent("RUN_FINISHED", []byte(payload))
		require.Error(t, err)
		assert.Nil(t, event)
	}
	for _, payload := range []string{
		`{"type":"RUN_ERROR","message":42}`,
		`{"type":"SUBAGENT_FINISHED","subagentRunId":42}`,
	} {
		event, err := NewEventDecoder(nil).DecodeEvent("RUN_FINISHED", []byte(payload))
		require.Error(t, err, "known malformed fields must be decoded against the body's kind")
		assert.Nil(t, event)
	}
}

func TestSSEDecoderSelectedTypeSurvivesCaseFoldedKeys(t *testing.T) {
	for _, tc := range []struct {
		name    string
		header  string
		payload string
		want    Event
		kind    EventType
	}{
		{"body error remains error", "RUN_FINISHED", `{"type":"RUN_ERROR","Type":"RUN_FINISHED","message":"denied"}`, &RunErrorEvent{}, EventTypeRunError},
		{"lowercase type last", "RUN_FINISHED", `{"TYPE":"RUN_FINISHED","type":"RUN_ERROR","message":"denied"}`, &RunErrorEvent{}, EventTypeRunError},
		{"newly typed result", "RUN_FINISHED", `{"type":"SUBAGENT_FINISHED","tYpe":"RUN_ERROR","subagentRunId":"s","result":{"id":9007199254740993}}`, &SubagentFinishedEvent{}, EventTypeSubagentFinished},
		{"legacy thinking body", "RUN_FINISHED", `{"type":"THINKING_TEXT_MESSAGE_CONTENT","TYPE":"RUN_ERROR","delta":"legacy"}`, &ThinkingTextMessageContentEvent{}, EventTypeThinkingTextMessageContent},
		{"missing lowercase type uses header", "RUN_ERROR", `{"Type":"RUN_FINISHED","message":"denied","timestamp":42}`, &RunErrorEvent{}, EventTypeRunError},
	} {
		t.Run(tc.name, func(t *testing.T) {
			event, err := NewEventDecoder(nil).DecodeEvent(tc.header, []byte(tc.payload))
			require.NoError(t, err)
			require.Equal(t, reflect.TypeOf(tc.want), reflect.TypeOf(event))
			assert.Equal(t, tc.kind, event.Type())
			if result, ok := event.(*SubagentFinishedEvent); ok {
				encoded, err := result.ToJSON()
				require.NoError(t, err)
				assert.Contains(t, string(encoded), `"id":9007199254740993`)
			}
			if tc.name == "missing lowercase type uses header" {
				require.NotNil(t, event.Timestamp())
				assert.EqualValues(t, 42, *event.Timestamp())
			}
		})
	}
	for _, payload := range []string{
		`{"type":null,"Type":"RUN_FINISHED"}`,
		`{"type":"","Type":"RUN_FINISHED"}`,
		`{"type":"RUN_ERROR","Type":"RUN_FINISHED","message":42}`,
	} {
		event, err := NewEventDecoder(nil).DecodeEvent("RUN_FINISHED", []byte(payload))
		require.Error(t, err)
		assert.Nil(t, event)
	}
}
