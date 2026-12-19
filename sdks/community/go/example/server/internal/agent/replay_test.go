package agent

import (
	"reflect"
	"slices"
	"strings"
	"testing"

	aguitypes "github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/types"
	"github.com/cloudwego/eino/schema"
)

func TestRunReplaysSnapshotWithContiguousToolResults(t *testing.T) {
	for _, mode := range []struct {
		name   string
		stream bool
	}{{"post-turn", false}, {"streaming", true}} {
		t.Run(mode.name, func(t *testing.T) {
			zero, one := 0, 1
			callA := toolCallChunk("call-a", "file_read", `{"path":"missing-a"}`)
			callB := toolCallChunk("call-b", "file_read", `{"path":"missing-b"}`)
			callA.ToolCalls[0].Index = &zero
			callB.ToolCalls[0].Index = &one
			first := &scriptedModel{turns: [][]*schema.Message{
				{textChunk("before tools"), callA, textChunk("after call A"), callB,
					{Role: schema.Assistant, ReasoningContent: "thinking"},
					textChunk("after call B")},
				{textChunk("finished")},
			}}
			in := &aguitypes.RunAgentInput{ThreadID: "thread", RunID: "run-a", Messages: []aguitypes.Message{
				{ID: "first-user", Role: aguitypes.RoleUser, Content: "start"},
			}}
			cfg := RunConfig{StreamToolCalls: mode.stream, NeverInterrupt: true}
			wire := finalSnapshot(t, runCfg(t, first, in, cfg))
			var wireOrder []string
			for _, m := range wire {
				switch {
				case len(m.ToolCalls) > 0:
					wireOrder = append(wireOrder, "calls")
				case m.Role == aguitypes.RoleTool:
					wireOrder = append(wireOrder, m.ToolCallID)
				case m.Role != aguitypes.RoleReasoning:
					content, _ := m.ContentString()
					wireOrder = append(wireOrder, content)
				}
			}
			if want := []string{"start", "before tools", "calls", "after call A", "after call B", "call-a", "call-b", "finished"}; !reflect.DeepEqual(wireOrder, want) {
				t.Fatalf("test did not produce interleaved wire history: got %v, want %v", wireOrder, want)
			}
			var got []string
			second := &scriptedModel{
				turns: [][]*schema.Message{{textChunk("next answer")}},
				onStream: func(messages []*schema.Message) {
					for _, m := range messages {
						switch {
						case m.Role == schema.System:
						case len(m.ToolCalls) > 0:
							ids := make([]string, 0, len(m.ToolCalls))
							for _, call := range m.ToolCalls {
								ids = append(ids, call.ID)
							}
							got = append(got, "calls:"+strings.Join(ids, ","))
						case m.Role == schema.Tool:
							got = append(got, m.ToolCallID)
						default:
							got = append(got, m.Content)
						}
					}
				},
			}
			in = &aguitypes.RunAgentInput{ThreadID: "thread", RunID: "run-b", Messages: append(slices.Clone(wire), aguitypes.Message{ID: "next-user", Role: aguitypes.RoleUser, Content: "next question"})}
			replayed := finalSnapshot(t, runCfg(t, second, in, cfg))
			if want := []string{"start", "before tools", "calls:call-a,call-b", "call-a", "call-b", "after call A", "after call B", "finished", "next question"}; !reflect.DeepEqual(got, want) {
				t.Errorf("model history: got %s, want %s", strings.Join(got, " | "), strings.Join(want, " | "))
			}
			if len(replayed) != len(wire)+2 || !reflect.DeepEqual(replayed[:len(wire)], wire) || replayed[len(wire)].ID != "next-user" {
				t.Fatalf("wire snapshot changed on replay: %#v", replayed)
			}
		})
	}
}

func TestToEinoMessagesLeavesOtherToolHistoryAlone(t *testing.T) {
	owner := aguitypes.Message{Role: aguitypes.RoleAssistant, ToolCalls: []aguitypes.ToolCall{{ID: "call"}}}
	result := aguitypes.Message{Role: aguitypes.RoleTool, ToolCallID: "call", Content: "result"}
	text := aguitypes.Message{Role: aguitypes.RoleAssistant, Content: "text"}
	laterOwner := aguitypes.Message{Role: aguitypes.RoleAssistant, ToolCalls: []aguitypes.ToolCall{{ID: "later"}}}
	otherResult := aguitypes.Message{Role: aguitypes.RoleTool, ToolCallID: "other", Content: "unrelated"}
	user := aguitypes.Message{Role: aguitypes.RoleUser, Content: "new turn"}
	for _, tt := range []struct {
		name string
		in   []aguitypes.Message
		want []string
	}{
		{"already adjacent", []aguitypes.Message{owner, result, text}, []string{"owner", "result", "text"}},
		{"incomplete", []aguitypes.Message{owner, text}, []string{"owner", "text"}},
		{"new user turn", []aguitypes.Message{owner, text, user, result}, []string{"owner", "text", "new turn", "result"}},
		{"empty user turn", []aguitypes.Message{owner, text, {Role: aguitypes.RoleUser}, result}, []string{"owner", "text", "result"}},
		{"separate completed groups", []aguitypes.Message{owner, text, result, user, owner, text, result}, []string{"owner", "result", "text", "new turn", "owner", "result", "text"}},
		{"new owner", []aguitypes.Message{owner, text, laterOwner, result}, []string{"owner", "text", "owner", "result"}},
		{"unrelated result", []aguitypes.Message{owner, text, otherResult, result}, []string{"owner", "text", "unrelated", "result"}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			var got []string
			for _, m := range toEinoMessages(tt.in, "openai") {
				if len(m.ToolCalls) > 0 {
					got = append(got, "owner")
				} else {
					got = append(got, m.Content)
				}
			}
			if !reflect.DeepEqual(got, tt.want) {
				t.Errorf("got %v, want %v", got, tt.want)
			}
		})
	}
}
