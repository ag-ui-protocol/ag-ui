package aguiadk

import (
	"cmp"
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	"google.golang.org/genai"

	"google.golang.org/adk/v2/session"
	"google.golang.org/adk/v2/tool/toolauth"
	"google.golang.org/adk/v2/tool/toolconfirmation"
	"google.golang.org/adk/v2/workflow"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/events"
)

// stream is one model response. ADK gives its partial events and the final,
// aggregated one the same ID, and agents that run in parallel different IDs, so
// the event ID is both the key of a stream and the ID of its message.
type stream struct {
	id              string
	text, reasoning string // sent so far
	textOpen        bool
	reasoningID     string // the open reasoning message, or empty
	reasoningCount  int
}

// translator turns the ADK events of one run into AG-UI events.
type translator struct {
	streams map[string]*stream
	order   []string // open streams, oldest first
	calls   map[string]bool

	// state is the client's view of the state. It is nil until the client or
	// the agent sets some.
	state map[string]any

	usage         []events.TokenUsage
	confirmations []*genai.FunctionCall
	clientCalls   []string
}

func newTranslator(state map[string]any) *translator {
	return &translator{streams: map[string]*stream{}, calls: map[string]bool{}, state: state}
}

// translate returns the AG-UI events for event. The events are valid even when
// it also returns an error, which ends the run.
func (t *translator) translate(event *session.Event) ([]events.Event, error) {
	var out []events.Event
	s := t.stream(event.ID)

	if !event.Partial {
		// Partial events share the state delta of the final one.
		out = append(out, t.stateEvents(event.Actions.StateDelta)...)
	}
	if event.Content != nil {
		if event.Partial {
			for _, part := range event.Content.Parts {
				if part != nil && part.Text != "" {
					out = append(out, t.textDelta(s, event.Author, part.Text, part.Thought)...)
				}
			}
			return out, nil
		}
		parts, err := t.finalParts(s, event)
		out = append(out, parts...)
		if err != nil {
			return out, err
		}
	}
	if !event.Partial {
		out = append(out, t.close(s)...)
		t.addUsage(event)
	}
	if event.RequestedInput != nil {
		return out, errorf(CodeUnsupportedRequest, "the agent asked for workflow input, which is not supported yet")
	}
	if event.ErrorCode != "" {
		return out, errorf(event.ErrorCode, "%s", cmp.Or(event.ErrorMessage, "the model returned an error"))
	}
	return out, nil
}

func (t *translator) stream(id string) *stream {
	if s, ok := t.streams[id]; ok {
		return s
	}
	s := &stream{id: id}
	t.streams[id] = s
	t.order = append(t.order, id)
	return s
}

// textDelta emits a piece of text or reasoning. The text message stays open
// while the model reasons, so that a response has one text message.
func (t *translator) textDelta(s *stream, author, delta string, thought bool) []events.Event {
	var out []events.Event
	if thought {
		s.reasoning += delta
		if s.reasoningID == "" {
			s.reasoningCount++
			s.reasoningID = fmt.Sprintf("%s:reasoning:%d", s.id, s.reasoningCount)
			out = append(out,
				events.NewReasoningStartEvent(s.reasoningID),
				events.NewReasoningMessageStartEvent(s.reasoningID, "reasoning"))
		}
		return append(out, events.NewReasoningMessageContentEvent(s.reasoningID, delta))
	}
	out = closeReasoning(s)
	s.text += delta
	if !s.textOpen {
		s.textOpen = true
		out = append(out, events.NewTextMessageStartEvent(s.id, events.WithRole("assistant"), events.WithName(author)))
	}
	return append(out, events.NewTextMessageContentEvent(s.id, delta))
}

// finalParts handles the parts of a complete event: text that was not streamed
// yet, tool calls and tool results.
func (t *translator) finalParts(s *stream, event *session.Event) ([]events.Event, error) {
	var out []events.Event
	var text, reasoning strings.Builder
	for _, part := range event.Content.Parts {
		if part == nil {
			continue
		}
		if part.Thought {
			reasoning.WriteString(part.Text)
		} else {
			text.WriteString(part.Text)
		}
	}
	// A final text that does not continue the streamed one was rewritten by a
	// callback after the user had seen it. Sending it would repeat the answer.
	if rest, ok := strings.CutPrefix(reasoning.String(), s.reasoning); ok && rest != "" {
		out = append(out, t.textDelta(s, event.Author, rest, true)...)
	}
	if rest, ok := strings.CutPrefix(text.String(), s.text); ok && rest != "" {
		out = append(out, t.textDelta(s, event.Author, rest, false)...)
	}
	out = append(out, t.close(s)...)

	for _, part := range event.Content.Parts {
		switch {
		case part == nil:
		case part.FunctionCall != nil:
			call, err := t.functionCall(event, part.FunctionCall)
			out = append(out, call...)
			if err != nil {
				return out, err
			}
		case part.FunctionResponse != nil:
			if result := toolResult(event, part.FunctionResponse); result != nil {
				out = append(out, result)
			}
		}
	}
	return out, nil
}

func (t *translator) functionCall(event *session.Event, call *genai.FunctionCall) ([]events.Event, error) {
	switch call.Name {
	case toolconfirmation.FunctionCallName:
		t.confirmations = append(t.confirmations, call)
		return nil, nil
	case toolauth.RequestCredentialFunctionCallName:
		return nil, errorf(CodeUnsupportedRequest, "the agent asked for a credential, which is not supported yet")
	case workflow.WorkflowInputFunctionCallName:
		return nil, errorf(CodeUnsupportedRequest, "the agent asked for workflow input, which is not supported yet")
	}
	if t.calls[call.ID] {
		return nil, nil
	}
	t.calls[call.ID] = true
	if slices.Contains(event.LongRunningToolIDs, call.ID) {
		t.clientCalls = append(t.clientCalls, call.ID)
	}
	args := call.Args
	if args == nil {
		args = map[string]any{}
	}
	return []events.Event{
		events.NewToolCallStartEvent(call.ID, call.Name, events.WithParentMessageID(event.ID)),
		events.NewToolCallArgsEvent(call.ID, toJSON(args)),
		events.NewToolCallEndEvent(call.ID),
	}, nil
}

func toolResult(event *session.Event, response *genai.FunctionResponse) events.Event {
	if strings.HasPrefix(response.Name, reservedPrefix) || isPlaceholder(event, response) {
		return nil
	}
	result := events.NewToolCallResultEvent(resultMessageID(event, response), response.ID, toJSON(response.Response))
	role := "tool"
	result.Role = &role
	return result
}

func toJSON(value any) string {
	data, err := json.Marshal(value)
	if err != nil {
		data, _ = json.Marshal(map[string]string{"error": "value has no JSON form"})
	}
	return string(data)
}

func (t *translator) stateEvents(delta map[string]any) []events.Event {
	if t.state == nil {
		// The client may hold no object to patch, so start with a snapshot.
		state := map[string]any{}
		if len(applyDelta(state, delta)) == 0 {
			return nil
		}
		t.state = state
		return []events.Event{t.snapshot()}
	}
	if patch := applyDelta(t.state, delta); len(patch) > 0 {
		return []events.Event{events.NewStateDeltaEvent(patch)}
	}
	return nil
}

func (t *translator) snapshot() events.Event {
	return events.NewStateSnapshotEvent(normalize(t.state))
}

func closeReasoning(s *stream) []events.Event {
	if s.reasoningID == "" {
		return nil
	}
	id := s.reasoningID
	s.reasoningID = ""
	return []events.Event{events.NewReasoningMessageEndEvent(id), events.NewReasoningEndEvent(id)}
}

func (t *translator) close(s *stream) []events.Event {
	out := closeReasoning(s)
	if s.textOpen {
		s.textOpen = false
		out = append(out, events.NewTextMessageEndEvent(s.id))
	}
	delete(t.streams, s.id)
	t.order = slices.DeleteFunc(t.order, func(id string) bool { return id == s.id })
	return out
}

// closeAll ends the messages that are still open when a run stops early.
func (t *translator) closeAll() []events.Event {
	var out []events.Event
	for _, id := range slices.Clone(t.order) {
		out = append(out, t.close(t.streams[id])...)
	}
	return out
}

// addUsage adds the token counts of a model response, one entry per model.
func (t *translator) addUsage(event *session.Event) {
	reported := event.UsageMetadata
	if reported == nil {
		return
	}
	i := slices.IndexFunc(t.usage, func(u events.TokenUsage) bool { return u.Model == event.ModelVersion })
	if i < 0 {
		t.usage = append(t.usage, events.TokenUsage{Model: event.ModelVersion})
		i = len(t.usage) - 1
	}
	total := &t.usage[i]
	addTokens(&total.InputTokens, reported.PromptTokenCount)
	addTokens(&total.OutputTokens, reported.CandidatesTokenCount)
	addTokens(&total.TotalTokens, reported.TotalTokenCount)
	addTokens(&total.ReasoningTokens, reported.ThoughtsTokenCount)
	addTokens(&total.CachedInputTokens, reported.CachedContentTokenCount)
}

// addTokens adds a count. genai uses zero for a count the model left out.
func addTokens(total **int64, count int32) {
	if count <= 0 {
		return
	}
	if *total == nil {
		*total = new(int64)
	}
	**total += int64(count)
}
