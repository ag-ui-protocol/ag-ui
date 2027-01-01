package aguiadk

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"iter"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"

	"google.golang.org/genai"

	"google.golang.org/adk/v2/agent"
	"google.golang.org/adk/v2/agent/llmagent"
	"google.golang.org/adk/v2/model"
	"google.golang.org/adk/v2/runner"
	"google.golang.org/adk/v2/session"
	"google.golang.org/adk/v2/tool"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/events"
	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/types"
)

const testUser = "user-1"

// step is the scripted answer to one model call.
type step func(ctx context.Context, req *model.LLMRequest) iter.Seq2[*model.LLMResponse, error]

// scriptedModel plays its steps in order and records the requests it gets.
type scriptedModel struct {
	mu       sync.Mutex
	steps    []step
	requests []*model.LLMRequest
}

func (*scriptedModel) Name() string                     { return "scripted" }
func (*scriptedModel) Capabilities() model.Capabilities { return model.Capabilities{} }

func (m *scriptedModel) GenerateContent(ctx context.Context, req *model.LLMRequest, _ bool) iter.Seq2[*model.LLMResponse, error] {
	m.mu.Lock()
	n := len(m.requests)
	m.requests = append(m.requests, req)
	m.mu.Unlock() // a step may block
	if n >= len(m.steps) {
		return func(yield func(*model.LLMResponse, error) bool) {
			yield(nil, fmt.Errorf("unexpected model call %d", n+1))
		}
	}
	return m.steps[n](ctx, req)
}

// contents returns the conversation of the nth request in a short form.
func (m *scriptedModel) contents(n int) []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []string
	for _, content := range m.requests[n].Contents {
		for _, part := range content.Parts {
			switch {
			case part.FunctionCall != nil:
				out = append(out, fmt.Sprintf("%s call %s %s", content.Role, part.FunctionCall.ID, part.FunctionCall.Name))
			case part.FunctionResponse != nil:
				out = append(out, fmt.Sprintf("%s result %s %s", content.Role, part.FunctionResponse.ID, toJSON(part.FunctionResponse.Response)))
			case part.InlineData != nil:
				out = append(out, fmt.Sprintf("%s data %s %q", content.Role, part.InlineData.MIMEType, part.InlineData.Data))
			case part.FileData != nil:
				out = append(out, fmt.Sprintf("%s file %s", content.Role, part.FileData.FileURI))
			default:
				out = append(out, content.Role+": "+part.Text)
			}
		}
	}
	return out
}

func (m *scriptedModel) calls() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.requests)
}

func responses(list ...*model.LLMResponse) step {
	return func(context.Context, *model.LLMRequest) iter.Seq2[*model.LLMResponse, error] {
		return func(yield func(*model.LLMResponse, error) bool) {
			for _, response := range list {
				if !yield(response, nil) {
					return
				}
			}
		}
	}
}

func final(parts ...*genai.Part) *model.LLMResponse {
	return &model.LLMResponse{TurnComplete: true, Content: &genai.Content{Role: genai.RoleModel, Parts: parts}}
}

func partial(parts ...*genai.Part) *model.LLMResponse {
	return &model.LLMResponse{Partial: true, Content: &genai.Content{Role: genai.RoleModel, Parts: parts}}
}

// says streams text in chunks and then sends the aggregated response, as ADK's
// Gemini model does.
func says(chunks ...string) step {
	var list []*model.LLMResponse
	for _, chunk := range chunks {
		list = append(list, partial(text(chunk)))
	}
	return responses(append(list, final(text(strings.Join(chunks, ""))))...)
}

func text(s string) *genai.Part    { return &genai.Part{Text: s} }
func thought(s string) *genai.Part { return &genai.Part{Text: s, Thought: true} }

func call(id, name string, args map[string]any) *genai.Part {
	return &genai.Part{FunctionCall: &genai.FunctionCall{ID: id, Name: name, Args: args}}
}

func quiet() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

func newTestAgent(t *testing.T, m model.LLM, service session.Service, tools ...tool.Tool) *Agent {
	t.Helper()
	root, err := llmagent.New(llmagent.Config{
		Name: "assistant", Model: m, Tools: tools, Toolsets: []tool.Toolset{ClientToolset()},
	})
	if err != nil {
		t.Fatal(err)
	}
	return serve(t, root, service)
}

func serve(t *testing.T, root agent.Agent, service session.Service) *Agent {
	t.Helper()
	a, err := New(Config{
		Runner: runner.Config{AppName: "app", Agent: root, SessionService: service},
		UserID: func(*http.Request) (string, error) { return testUser, nil },
		Logger: quiet(),
	})
	if err != nil {
		t.Fatal(err)
	}
	return a
}

// client keeps a conversation the way an AG-UI frontend does: it applies the
// events it receives and sends everything back on the next run.
type client struct {
	t        *testing.T
	agent    *Agent
	threadID string
	runs     int
	messages []types.Message
	state    any
	tools    []types.Tool
}

func newClient(t *testing.T, a *Agent) *client {
	return &client{t: t, agent: a, threadID: "thread-1"}
}

func (c *client) user(text string) *client {
	c.messages = append(c.messages, types.Message{
		ID: fmt.Sprintf("user-%d", len(c.messages)), Role: types.RoleUser, Content: text,
	})
	return c
}

func (c *client) toolResult(callID, content, errorText string) *client {
	c.messages = append(c.messages, types.Message{
		ID: "result-" + callID, Role: types.RoleTool, ToolCallID: callID, Content: content, Error: errorText,
	})
	return c
}

func (c *client) input(resume ...types.ResumeEntry) types.RunAgentInput {
	c.t.Helper()
	c.runs++
	// Go through JSON, as a real request does.
	data, err := json.Marshal(types.RunAgentInput{
		ThreadID: c.threadID, RunID: fmt.Sprintf("run-%d", c.runs),
		State: c.state, Messages: c.messages, Tools: c.tools, Resume: resume,
	})
	if err != nil {
		c.t.Fatal(err)
	}
	var input types.RunAgentInput
	if err := json.Unmarshal(data, &input); err != nil {
		c.t.Fatal(err)
	}
	return input
}

func (c *client) run(resume ...types.ResumeEntry) *result {
	c.t.Helper()
	return c.apply(slices.Collect(c.agent.Run(c.t.Context(), testUser, c.input(resume...))))
}

type result struct {
	t      *testing.T
	events []events.Event
}

func (c *client) apply(list []events.Event) *result {
	c.t.Helper()
	if err := events.ValidateSequence(list); err != nil {
		c.t.Fatalf("invalid event sequence: %v\n%s", err, strings.Join((&result{c.t, list}).trace(), "\n"))
	}
	message := func(id string) *types.Message {
		for i := range c.messages {
			if c.messages[i].ID == id {
				return &c.messages[i]
			}
		}
		c.messages = append(c.messages, types.Message{ID: id, Role: types.RoleAssistant})
		return &c.messages[len(c.messages)-1]
	}
	for _, event := range list {
		switch e := event.(type) {
		case *events.TextMessageStartEvent:
			message(e.MessageID).Name = e.Name
		case *events.TextMessageContentEvent:
			m := message(e.MessageID)
			soFar, _ := m.ContentString()
			m.Content = soFar + e.Delta
		case *events.ToolCallStartEvent:
			m := message(*e.ParentMessageID)
			m.ToolCalls = append(m.ToolCalls, types.ToolCall{
				ID: e.ToolCallID, Type: "function", Function: types.FunctionCall{Name: e.ToolCallName},
			})
		case *events.ToolCallArgsEvent:
			for i := range c.messages {
				for j := range c.messages[i].ToolCalls {
					if c.messages[i].ToolCalls[j].ID == e.ToolCallID {
						c.messages[i].ToolCalls[j].Function.Arguments += e.Delta
					}
				}
			}
		case *events.ToolCallResultEvent:
			c.messages = append(c.messages, types.Message{
				ID: e.MessageID, Role: types.RoleTool, ToolCallID: e.ToolCallID, Content: e.Content,
			})
		case *events.StateSnapshotEvent:
			c.state = e.Snapshot
		}
	}
	return &result{t: c.t, events: list}
}

// trace lists the events in a short form for comparison.
func (r *result) trace() []string {
	var out []string
	for _, event := range r.events {
		line := string(event.Type())
		switch e := event.(type) {
		case *events.TextMessageContentEvent:
			line += " " + e.Delta
		case *events.ReasoningMessageContentEvent:
			line += " " + e.Delta
		case *events.ToolCallStartEvent:
			line += " " + e.ToolCallID + " " + e.ToolCallName
		case *events.ToolCallArgsEvent:
			line += " " + e.Delta
		case *events.ToolCallResultEvent:
			line += " " + e.ToolCallID + " " + e.Content
		case *events.StateDeltaEvent:
			line += " " + toJSON(e.Delta)
		case *events.StateSnapshotEvent:
			line += " " + toJSON(e.Snapshot)
		case *events.RunErrorEvent:
			line += " " + *e.Code + " " + e.Message
		case *events.RunFinishedEvent:
			line += " " + string(e.Outcome.Type)
			if len(e.Outcome.PendingToolCallIDs) > 0 {
				line += " " + strings.Join(e.Outcome.PendingToolCallIDs, ",")
			}
		}
		out = append(out, line)
	}
	return out
}

func (r *result) want(lines ...string) *result {
	r.t.Helper()
	equal(r.t, "events", r.trace(), append([]string{"RUN_STARTED"}, lines...))
	return r
}

// wantError checks that the run ended with the given error code.
func (r *result) wantError(code string) *events.RunErrorEvent {
	r.t.Helper()
	last, ok := r.events[len(r.events)-1].(*events.RunErrorEvent)
	if !ok || *last.Code != code {
		r.t.Fatalf("want RUN_ERROR %s, got:\n%s", code, strings.Join(r.trace(), "\n"))
	}
	return last
}

func (r *result) interrupts() []types.Interrupt {
	r.t.Helper()
	last, ok := r.events[len(r.events)-1].(*events.RunFinishedEvent)
	if !ok || last.Outcome.Type != events.RunFinishedOutcomeTypeInterrupt {
		r.t.Fatalf("want an interrupt outcome, got:\n%s", strings.Join(r.trace(), "\n"))
	}
	return last.Outcome.Interrupts
}

func equal(t *testing.T, what string, got, want []string) {
	t.Helper()
	if !slices.Equal(got, want) {
		t.Fatalf("%s:\ngot:\n  %s\nwant:\n  %s", what, strings.Join(got, "\n  "), strings.Join(want, "\n  "))
	}
}
