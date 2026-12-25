package types

import (
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestMessageExplicitEmptyOptionalFieldsRoundTrip(t *testing.T) {
	input := []byte(`{"id":"m","role":"tool","content":"ok","toolCallId":"call","error":"","encryptedValue":"","subagentRunId":""}`)
	var message Message
	require.NoError(t, json.Unmarshal(input, &message))
	encoded, err := json.Marshal(message)
	require.NoError(t, err)
	require.JSONEq(t, string(input), string(encoded))
}

func TestMessageOmittedOptionalFieldsRemainOmitted(t *testing.T) {
	message := Message{ID: "m", Role: RoleAssistant, Content: "ok"}
	encoded, err := json.Marshal(message)
	require.NoError(t, err)
	require.JSONEq(t, `{"id":"m","role":"assistant","content":"ok"}`, string(encoded))
}

func TestMessageRoleRequiredEmptyFieldsAreEmitted(t *testing.T) {
	tool := Message{ID: "tool", Role: RoleTool, Content: "ok", ToolCallID: ""}
	encoded, err := json.Marshal(tool)
	require.NoError(t, err)
	require.JSONEq(t, `{"id":"tool","role":"tool","content":"ok","toolCallId":""}`, string(encoded))

	activity := Message{ID: "activity", Role: RoleActivity, Content: map[string]any{}, ActivityType: ""}
	encoded, err = json.Marshal(activity)
	require.NoError(t, err)
	require.JSONEq(t, `{"id":"activity","role":"activity","content":{},"activityType":""}`, string(encoded))
}

func TestMessageOptionalEmptyPresenceAndLegacyValues(t *testing.T) {
	for _, wire := range []string{
		`{"id":"m","role":"assistant","encryptedValue":null,"subagentRunId":null,"error":null}`,
		`{"id":"m","role":"assistant"}`,
	} {
		var message Message
		require.NoError(t, json.Unmarshal([]byte(wire), &message))
		encoded, err := json.Marshal(message)
		require.NoError(t, err)
		require.JSONEq(t, `{"id":"m","role":"assistant"}`, string(encoded))
	}
	original := Message{ID: "m", Role: RoleAssistant, EncryptedValue: "cipher", SubagentRunID: "child"}
	encoded, err := json.Marshal(original)
	require.NoError(t, err)
	var decoded Message
	require.NoError(t, json.Unmarshal(encoded, &decoded))
	require.Equal(t, original, decoded, "nonempty values need no presence bookkeeping")
	require.NoError(t, json.Unmarshal([]byte(`{"encryptedValue":"","encrypted_value":"ignored","subagent_run_id":""}`), &decoded))
	encoded, err = json.Marshal(decoded)
	require.NoError(t, err)
	require.Contains(t, string(encoded), `"encryptedValue":""`)
	require.Contains(t, string(encoded), `"subagentRunId":""`)
}

func TestMessageToolPartsSurviveOptionalPresence(t *testing.T) {
	wire := `{"id":"m","role":"tool","content":[{"type":"text","text":""}],"toolCallId":"","error":""}`
	var message Message
	require.NoError(t, json.Unmarshal([]byte(wire), &message))
	encoded, err := json.Marshal(message)
	require.NoError(t, err)
	require.JSONEq(t, wire, string(encoded))
}

func TestMessageToolCallsPresence(t *testing.T) {
	for _, tc := range []struct {
		name  string
		calls []ToolCall
		want  string
	}{
		{name: "omitted"},
		{name: "empty", calls: []ToolCall{}, want: `[]`},
		{name: "populated", calls: []ToolCall{{ID: "c", Type: ToolCallTypeFunction, Function: FunctionCall{Name: "f", Arguments: "{}"}}}, want: `[{"id":"c","type":"function","function":{"name":"f","arguments":"{}"}}]`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			encoded, err := json.Marshal(Message{ID: "m", Role: RoleAssistant, Content: "", ToolCalls: tc.calls})
			require.NoError(t, err)
			var fields map[string]json.RawMessage
			require.NoError(t, json.Unmarshal(encoded, &fields))
			if tc.want == "" {
				require.NotContains(t, fields, "toolCalls")
			} else {
				require.JSONEq(t, tc.want, string(fields["toolCalls"]))
			}
		})
	}
}

func TestMessagePartialDecodePreservesEmptyOptionalFields(t *testing.T) {
	initial := `{"id":"m","role":"tool","toolCallId":"c","content":"original","error":"","encryptedValue":"","subagentRunId":""}`
	for _, patch := range []string{`{}`, `null`, `{"content":"updated"}`} {
		t.Run(patch, func(t *testing.T) {
			var message Message
			require.NoError(t, json.Unmarshal([]byte(initial), &message))
			require.NoError(t, json.Unmarshal([]byte(patch), &message))
			encoded, err := json.Marshal(message)
			require.NoError(t, err)
			var expected map[string]any
			require.NoError(t, json.Unmarshal([]byte(initial), &expected))
			if patch == `{"content":"updated"}` {
				expected["content"] = "updated"
			}
			var actual map[string]any
			require.NoError(t, json.Unmarshal(encoded, &actual))
			require.Equal(t, expected, actual)
		})
	}
}

func TestMessagePartialDecodeUpdatesPresentOptionalFields(t *testing.T) {
	for _, field := range []struct {
		key, canonical string
		clear          func(*Message)
	}{
		{"error", "error", func(m *Message) { m.Error = "" }},
		{"encryptedValue", "encryptedValue", func(m *Message) { m.EncryptedValue = "" }},
		{"encrypted_value", "encryptedValue", func(m *Message) { m.EncryptedValue = "" }},
		{"subagentRunId", "subagentRunId", func(m *Message) { m.SubagentRunID = "" }},
		{"subagent_run_id", "subagentRunId", func(m *Message) { m.SubagentRunID = "" }},
	} {
		for _, update := range []struct {
			name  string
			value any
		}{
			{"null", nil}, {"nonempty", "replacement"}, {"empty", ""},
		} {
			t.Run(field.key+"/"+update.name, func(t *testing.T) {
				initial := map[string]any{"id": "m", "role": "tool", "toolCallId": "c", "content": "original", field.canonical: ""}
				seed, err := json.Marshal(initial)
				require.NoError(t, err)
				var message Message
				require.NoError(t, json.Unmarshal(seed, &message))
				patch, err := json.Marshal(map[string]any{field.key: update.value})
				require.NoError(t, err)
				require.NoError(t, json.Unmarshal(patch, &message))
				if update.value == nil {
					delete(initial, field.canonical)
				} else {
					initial[field.canonical] = update.value
				}
				encoded, err := json.Marshal(message)
				require.NoError(t, err)
				var actual map[string]any
				require.NoError(t, json.Unmarshal(encoded, &actual))
				require.Equal(t, initial, actual)
				if update.name == "nonempty" {
					field.clear(&message)
					encoded, err = json.Marshal(message)
					require.NoError(t, err)
					var cleared map[string]any
					require.NoError(t, json.Unmarshal(encoded, &cleared))
					require.NotContains(t, cleared, field.canonical)
				}
			})
		}
	}
}
