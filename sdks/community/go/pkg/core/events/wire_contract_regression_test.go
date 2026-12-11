package events_test

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/events"
	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/encoding"
	jsoncodec "github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/encoding/json"
	"github.com/stretchr/testify/require"
)

func TestEventRoleLiteralsMatchWireContract(t *testing.T) {
	id := "message"
	for _, role := range []string{"developer", "system", "assistant", "user"} {
		t.Run("text_"+role, func(t *testing.T) {
			require.NoError(t, events.NewTextMessageStartEvent(id, events.WithRole(role)).Validate())
			require.NoError(t, events.NewTextMessageChunkEvent(&id, &role, nil).Validate())
		})
	}
	for _, role := range []string{"", "tool", "reasoning", "other"} {
		t.Run("invalid_text_"+role, func(t *testing.T) {
			require.Error(t, events.NewTextMessageStartEvent(id, events.WithRole(role)).Validate())
			require.Error(t, events.NewTextMessageChunkEvent(&id, &role, nil).Validate())
		})
	}
	require.NoError(t, events.NewTextMessageStartEvent(id).Validate())
	require.NoError(t, events.NewTextMessageChunkEvent(&id, nil, nil).Validate())
	require.NoError(t, events.NewReasoningMessageStartEvent(id, "reasoning").Validate())
	require.Error(t, events.NewReasoningMessageStartEvent(id, "assistant").Validate())

	result := events.NewToolCallResultEvent("message", "call", "result")
	require.NoError(t, result.Validate())
	tool := "tool"
	result.Role = &tool
	require.NoError(t, result.Validate())
	assistant := "assistant"
	result.Role = &assistant
	require.Error(t, result.Validate())
}

func TestOptionalEventArraysPreservePresence(t *testing.T) {
	finished := events.NewRunFinishedEvent("thread", "run")
	finished.Usage = []events.TokenUsage{}
	for name, event := range map[string]events.Event{
		"run_finished": finished,
		"run_error":    events.NewRunErrorEvent("error", events.WithErrorUsage([]events.TokenUsage{})),
	} {
		t.Run(name, func(t *testing.T) {
			data, err := event.ToJSON()
			require.NoError(t, err)
			var wire map[string]json.RawMessage
			require.NoError(t, json.Unmarshal(data, &wire))
			require.Equal(t, json.RawMessage(`[]`), wire["usage"])
		})
	}
	for name, event := range map[string]events.Event{
		"run_finished": events.NewRunFinishedEvent("thread", "run"),
		"run_error":    events.NewRunErrorEvent("error"),
	} {
		t.Run(name+"_omitted", func(t *testing.T) {
			data, err := event.ToJSON()
			require.NoError(t, err)
			var wire map[string]json.RawMessage
			require.NoError(t, json.Unmarshal(data, &wire))
			require.NotContains(t, wire, "usage")
		})
	}
	for _, ids := range [][]string{nil, {}, {"interrupt"}} {
		event := events.NewSubagentFinishedEvent("child", events.WithSubagentSuspendedOutcome(ids))
		data, err := event.ToJSON()
		require.NoError(t, err)
		var wire struct {
			Outcome map[string]json.RawMessage `json:"outcome"`
		}
		require.NoError(t, json.Unmarshal(data, &wire))
		if ids == nil {
			require.NotContains(t, wire.Outcome, "interruptIds")
		} else {
			expected, err := json.Marshal(ids)
			require.NoError(t, err)
			require.Equal(t, json.RawMessage(expected), wire.Outcome["interruptIds"])
		}
	}
	outcome := events.SubagentFinishedOutcome{Type: events.SubagentFinishedOutcomeTypeSuccess, InterruptIDs: []string{"stale"}}
	data, err := json.Marshal(outcome)
	require.NoError(t, err)
	require.NotContains(t, string(data), "interruptIds")
}

func TestJSONDecoderRejectsInvalidEventRoles(t *testing.T) {
	id := "message"
	toolResult := events.NewToolCallResultEvent(id, "call", "result")
	assistant := "assistant"
	toolResult.Role = &assistant
	reasoning := "reasoning"
	invalid := []events.Event{
		events.NewTextMessageStartEvent(id, events.WithRole("tool")),
		events.NewTextMessageChunkEvent(&id, &reasoning, nil),
		events.NewReasoningMessageStartEvent(id, "assistant"),
		toolResult,
	}
	for _, event := range invalid {
		data, err := event.ToJSON()
		require.NoError(t, err)
		_, err = jsoncodec.NewJSONDecoder(nil).Decode(context.Background(), data)
		require.Error(t, err, string(data))
		_, err = jsoncodec.NewJSONDecoder(&encoding.DecodingOptions{Strict: true, ValidateEvents: false}).Decode(context.Background(), data)
		require.NoError(t, err, "validation opt-out remains supported")
	}
}
