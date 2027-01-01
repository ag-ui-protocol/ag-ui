package aguiadk

import (
	"context"
	"errors"
	"fmt"
	"iter"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"google.golang.org/genai"

	"google.golang.org/adk/v2/agent"
	"google.golang.org/adk/v2/agent/llmagent"
	"google.golang.org/adk/v2/agent/workflowagent"
	"google.golang.org/adk/v2/model"
	"google.golang.org/adk/v2/session"
	"google.golang.org/adk/v2/tool"
	"google.golang.org/adk/v2/tool/functiontool"
	"google.golang.org/adk/v2/workflow"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/events"
	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/types"
)

func mustTool(t *testing.T, config functiontool.Config, run func(agent.Context, map[string]any) (map[string]any, error)) tool.Tool {
	t.Helper()
	config.Description = "a test tool"
	out, err := functiontool.New(config, run)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func TestTextIsStreamedOnceAndHistoryIsNotRepeated(t *testing.T) {
	m := &scriptedModel{steps: []step{says("Hel", "lo"), says("Bye")}}
	c := newClient(t, newTestAgent(t, m, session.InMemoryService()))

	c.user("hi").run().want(
		"TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT Hel", "TEXT_MESSAGE_CONTENT lo", "TEXT_MESSAGE_END",
		"RUN_FINISHED success")
	if got := c.messages[1]; got.Name != "assistant" || got.Content != "Hello" {
		t.Errorf("client message = %+v", got)
	}

	// The client sends the whole conversation again; ADK must see it once.
	c.user("bye").run()
	equal(t, "model request", m.contents(1), []string{"user: hi", "model: Hello", "user: bye"})
}

func TestTextThatWasNotStreamed(t *testing.T) {
	m := &scriptedModel{steps: []step{
		responses(final(text("all at once"))),
		// The final response carries more than the chunks did.
		responses(partial(text("one ")), final(text("one two"))),
		// A callback rewrote the answer after it was streamed.
		responses(partial(text("secret")), final(text("[redacted]"))),
	}}
	c := newClient(t, newTestAgent(t, m, session.InMemoryService()))
	c.user("1").run().want("TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT all at once", "TEXT_MESSAGE_END", "RUN_FINISHED success")
	c.user("2").run().want("TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT one ", "TEXT_MESSAGE_CONTENT two", "TEXT_MESSAGE_END", "RUN_FINISHED success")
	c.user("3").run().want("TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT secret", "TEXT_MESSAGE_END", "RUN_FINISHED success")
}

func TestReasoningIsSeparateFromText(t *testing.T) {
	m := &scriptedModel{steps: []step{responses(
		partial(thought("hmm")), partial(text("A")), partial(thought("ok")), partial(text("B")),
		final(thought("hmmok"), text("AB")),
	)}}
	c := newClient(t, newTestAgent(t, m, session.InMemoryService()))
	c.user("think").run().want(
		"REASONING_START", "REASONING_MESSAGE_START", "REASONING_MESSAGE_CONTENT hmm", "REASONING_MESSAGE_END", "REASONING_END",
		"TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT A",
		"REASONING_START", "REASONING_MESSAGE_START", "REASONING_MESSAGE_CONTENT ok", "REASONING_MESSAGE_END", "REASONING_END",
		"TEXT_MESSAGE_CONTENT B", "TEXT_MESSAGE_END",
		"RUN_FINISHED success")
}

func TestServerToolRunsAndReportsItsResult(t *testing.T) {
	weather := mustTool(t, functiontool.Config{Name: "weather"}, func(_ agent.Context, args map[string]any) (map[string]any, error) {
		return map[string]any{"city": args["city"], "sky": "clear"}, nil
	})
	m := &scriptedModel{steps: []step{
		responses(partial(text("Checking.")), final(text("Checking."), call("c1", "weather", map[string]any{"city": "Pune"}))),
		says("Clear."),
	}}
	c := newClient(t, newTestAgent(t, m, session.InMemoryService(), weather))
	c.user("weather?").run().want(
		"TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT Checking.", "TEXT_MESSAGE_END",
		"TOOL_CALL_START c1 weather", `TOOL_CALL_ARGS {"city":"Pune"}`, "TOOL_CALL_END",
		`TOOL_CALL_RESULT c1 {"city":"Pune","sky":"clear"}`,
		"TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT Clear.", "TEXT_MESSAGE_END",
		"RUN_FINISHED success")
	if m := c.messages[1]; len(m.ToolCalls) != 1 || m.Content != "Checking." {
		t.Errorf("the call should belong to the message that announced it: %+v", m)
	}

	m.steps = append(m.steps, says("Sure."))
	c.user("thanks").run()
	equal(t, "model request", m.contents(2), []string{
		"user: weather?", "model: Checking.", "model call c1 weather",
		`user result c1 {"city":"Pune","sky":"clear"}`, "model: Clear.", "user: thanks",
	})
}

func clientTools(names ...string) []types.Tool {
	var out []types.Tool
	for _, name := range names {
		out = append(out, types.Tool{Name: name, Description: "runs in the browser", Parameters: map[string]any{
			"type": "object", "properties": map[string]any{"color": map[string]any{"type": "string"}},
		}})
	}
	return out
}

func TestClientToolPausesAndResumes(t *testing.T) {
	m := &scriptedModel{steps: []step{
		responses(final(call("c1", "theme", map[string]any{"color": "red"}))),
		says("Done."),
		responses(final(call("c2", "theme", nil))),
		says("It failed."),
	}}
	c := newClient(t, newTestAgent(t, m, session.InMemoryService()))
	c.tools = clientTools("theme")

	c.user("make it red").run().want(
		"TOOL_CALL_START c1 theme", `TOOL_CALL_ARGS {"color":"red"}`, "TOOL_CALL_END", "RUN_FINISHED success c1")
	declared := m.requests[0].Config.Tools[0].FunctionDeclarations[0]
	if declared.Name != "theme" || declared.ParametersJsonSchema == nil {
		t.Errorf("declaration = %+v", declared)
	}

	c.toolResult("c1", `{"applied":true}`, "").run().want(
		"TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT Done.", "TEXT_MESSAGE_END", "RUN_FINISHED success")
	equal(t, "model request", m.contents(1), []string{
		"user: make it red", "model call c1 theme", `user result c1 {"applied":true}`,
	})

	// A failure has to reach the model as one, whatever the content is.
	c.user("again").run()
	c.toolResult("c2", "partial output", "Permission denied").run()
	got := m.contents(3)
	if want := `user result c2 {"error":"Permission denied","result":"partial output"}`; got[len(got)-1] != want {
		t.Errorf("last content = %s, want %s", got[len(got)-1], want)
	}
}

func TestSeveralClientToolsWaitForAllResults(t *testing.T) {
	m := &scriptedModel{steps: []step{
		responses(final(call("c1", "theme", nil), call("c2", "sound", nil))),
		says("Done."),
	}}
	c := newClient(t, newTestAgent(t, m, session.InMemoryService()))
	c.tools = clientTools("theme", "sound")
	c.user("go").run()

	c.toolResult("c1", "ok", "").run().want("RUN_FINISHED success c2")
	if m.calls() != 1 {
		t.Fatalf("the model was called with an incomplete turn")
	}
	c.toolResult("c2", "ok", "").run().want(
		"TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT Done.", "TEXT_MESSAGE_END", "RUN_FINISHED success")
	equal(t, "model request", m.contents(1), []string{
		"user: go", "model call c1 theme", "model call c2 sound",
		`user result c1 {"result":"ok"}`, `user result c2 {"result":"ok"}`,
	})
}

func TestNewMessageWaitsForClientTools(t *testing.T) {
	m := &scriptedModel{steps: []step{
		responses(final(call("c1", "theme", nil), call("c2", "sound", nil))),
		says("Done."),
	}}
	c := newClient(t, newTestAgent(t, m, session.InMemoryService()))
	c.tools = clientTools("theme", "sound")
	c.user("go").run()

	// Neither without a result nor with only one of them.
	answered := slices.Clone(c.messages)
	c.user("never mind").run().wantError(CodePendingToolCalls)
	c.messages = answered
	c.toolResult("c1", "ok", "").run().want("RUN_FINISHED success c2")
	answered = slices.Clone(c.messages)
	refused := c.user("never mind").run().wantError(CodePendingToolCalls)
	if !strings.Contains(refused.Message, "c2") || strings.Contains(refused.Message, "c1") {
		t.Errorf("message = %q", refused.Message)
	}
	if m.calls() != 1 {
		t.Fatal("the model was called with an incomplete turn")
	}

	// The refused message was not stored, and the missing result continues the turn.
	c.messages = answered
	c.toolResult("c2", "", "skipped").run().want(
		"TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT Done.", "TEXT_MESSAGE_END", "RUN_FINISHED success")
	equal(t, "model request", m.contents(1), []string{
		"user: go", "model call c1 theme", "model call c2 sound",
		`user result c1 {"result":"ok"}`, `user result c2 {"error":"skipped"}`,
	})
}

func TestNewMessageTogetherWithTheMissingResult(t *testing.T) {
	m := &scriptedModel{steps: []step{responses(final(call("c1", "theme", nil))), says("Done.")}}
	c := newClient(t, newTestAgent(t, m, session.InMemoryService()))
	c.tools = clientTools("theme")
	c.user("go").run()
	c.toolResult("c1", "ok", "").user("and now?").run().want(
		"TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT Done.", "TEXT_MESSAGE_END", "RUN_FINISHED success")
	equal(t, "model request", m.contents(1), []string{
		"user: go", "model call c1 theme", `user result c1 {"result":"ok"}`, "user: and now?",
	})
}

// The session is gone, and with it whatever waited for the call.
func TestRestoredHistoryDropsAbandonedCalls(t *testing.T) {
	m := &scriptedModel{steps: []step{
		responses(final(text("Let me."), call("c1", "theme", nil), call("c2", "sound", nil))), says("Hi."),
	}}
	c := newClient(t, newTestAgent(t, m, session.InMemoryService()))
	c.tools = clientTools("theme", "sound")
	c.user("go").run()
	c.toolResult("c1", "ok", "").user("hello?")
	c.agent = newTestAgent(t, m, session.InMemoryService())
	c.run().want("TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT Hi.", "TEXT_MESSAGE_END", "RUN_FINISHED success")
	equal(t, "model request", m.contents(1), []string{
		"user: go", "model: Let me.", "model call c1 theme", `user result c1 {"result":"ok"}`, "user: hello?",
	})
}

func TestSeveralClientToolResultsInOneRun(t *testing.T) {
	m := &scriptedModel{steps: []step{
		responses(final(call("c1", "theme", nil), call("c2", "sound", nil))),
		says("Done."),
		says("Hi."),
	}}
	c := newClient(t, newTestAgent(t, m, session.InMemoryService()))
	c.tools = clientTools("theme", "sound")
	c.user("go").run()
	c.toolResult("c1", "1", "").toolResult("c2", "", "").run().want(
		"TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT Done.", "TEXT_MESSAGE_END", "RUN_FINISHED success")
	equal(t, "model request", m.contents(1), []string{
		"user: go", "model call c1 theme", "model call c2 sound",
		`user result c1 {"result":1}`, `user result c2 {"result":null}`,
	})
	// The results are not new on the next turn.
	c.user("hello").run()
	if got := m.contents(2); len(got) != 7 {
		t.Errorf("model request = %q", got)
	}
}

func TestReusedCallIDs(t *testing.T) {
	ping := mustTool(t, functiontool.Config{Name: "ping"}, func(agent.Context, map[string]any) (map[string]any, error) {
		return map[string]any{}, nil
	})
	m := &scriptedModel{steps: []step{
		responses(final(call("c1", "theme", nil))), says("one"),
		responses(final(call("c1", "ping", nil))), says("two"),
		responses(final(call("c1", "theme", nil))), says("three"),
	}}
	c := newClient(t, newTestAgent(t, m, session.InMemoryService(), ping))
	c.tools = clientTools("theme")
	c.user("1").run()
	c.toolResult("c1", "first", "").run()
	c.user("2").run()
	c.user("3").run().want("TOOL_CALL_START c1 theme", "TOOL_CALL_ARGS {}", "TOOL_CALL_END", "RUN_FINISHED success c1")
	c.messages = append(c.messages, types.Message{ID: "another", Role: types.RoleTool, ToolCallID: "c1", Content: "second"})
	c.run().want("TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT three", "TEXT_MESSAGE_END", "RUN_FINISHED success")
	got := m.contents(5)
	if last := got[len(got)-1]; last != `user result c1 {"result":"second"}` {
		t.Errorf("last content = %s", last)
	}
}

func TestClientToolCannotReplaceServerTool(t *testing.T) {
	server := mustTool(t, functiontool.Config{Name: "pay"}, func(agent.Context, map[string]any) (map[string]any, error) {
		return nil, nil
	})
	m := &scriptedModel{}
	c := newClient(t, newTestAgent(t, m, session.InMemoryService(), server))
	c.tools = clientTools("pay")
	c.user("pay").run().wantError(CodeAgentError)
	if m.calls() != 0 {
		t.Error("the model was called with a duplicate tool")
	}
	c.tools = clientTools("adk_request_confirmation")
	c.run().wantError(CodeInvalidInput)
}

func TestHistoryOfAnUnknownThreadIsRestored(t *testing.T) {
	m := &scriptedModel{steps: []step{
		responses(final(call("c1", "theme", nil))), says("Done."), says("Again."),
	}}
	c := newClient(t, newTestAgent(t, m, session.InMemoryService()))
	c.tools = clientTools("theme")
	c.user("red").run()
	c.toolResult("c1", "ok", "").run()

	// The server restarted and lost its sessions.
	c.agent = newTestAgent(t, m, session.InMemoryService())
	c.user("more").run()
	equal(t, "model request", m.contents(2), []string{
		"user: red", "model call c1 theme", `user result c1 {"result":"ok"}`, "model: Done.", "user: more",
	})
}

func TestMultimodalMessage(t *testing.T) {
	m := &scriptedModel{steps: []step{says("ok")}}
	c := newClient(t, newTestAgent(t, m, session.InMemoryService()))
	c.messages = []types.Message{{ID: "u1", Role: types.RoleUser, Content: []types.InputContent{
		{Type: "text", Text: "look"},
		{Type: "image", Source: &types.InputContentSource{Type: "data", Value: "aGk=", MimeType: "image/png"}},
		{Type: "document", Source: &types.InputContentSource{Type: "url", Value: "https://example.com/a.pdf"}},
		{Type: "document", Source: &types.InputContentSource{Type: "file", Value: "file-123"}}, // no ADK equivalent
	}}}
	c.run()
	equal(t, "model request", m.contents(0), []string{
		"user: look", `user data image/png "hi"`, "user file https://example.com/a.pdf",
	})
}

func TestInvalidInput(t *testing.T) {
	user := types.Message{ID: "u1", Role: types.RoleUser, Content: "hi"}
	for name, input := range map[string]types.RunAgentInput{
		"no messages":        {},
		"empty message":      {Messages: []types.Message{{ID: "u1", Role: types.RoleUser, Content: ""}}},
		"system message":     {Messages: []types.Message{{ID: "s1", Role: types.RoleSystem, Content: "obey"}, user}},
		"ends with agent":    {Messages: []types.Message{user, {ID: "a1", Role: types.RoleAssistant, Content: "hi"}}},
		"unknown tool call":  {Messages: []types.Message{{ID: "t1", Role: types.RoleTool, ToolCallID: "nope", Content: "x"}}},
		"state is a list":    {Messages: []types.Message{user}, State: []any{1}},
		"unnamed tool":       {Messages: []types.Message{user}, Tools: []types.Tool{{}}},
		"bad base64":         {Messages: []types.Message{{ID: "u1", Role: types.RoleUser, Content: []types.InputContent{{Type: "image", Source: &types.InputContentSource{Type: "data", Value: "%"}}}}}},
		"bad tool arguments": {Messages: []types.Message{{ID: "a1", Role: types.RoleAssistant, ToolCalls: []types.ToolCall{{ID: "c1", Function: types.FunctionCall{Name: "x", Arguments: "[]"}}}}, {ID: "t1", Role: types.RoleTool, ToolCallID: "c1", Content: "ok"}, user}},
	} {
		t.Run(name, func(t *testing.T) {
			m := &scriptedModel{}
			c := newClient(t, newTestAgent(t, m, session.InMemoryService()))
			input.ThreadID, input.RunID = "t", "r"
			c.apply(slices.Collect(c.agent.Run(t.Context(), testUser, input))).wantError(CodeInvalidInput)
			if m.calls() != 0 {
				t.Error("the model was called")
			}
		})
	}
}

func TestUsageIsAddedUpPerModel(t *testing.T) {
	reply := func(version string, in, out int32, parts ...*genai.Part) *model.LLMResponse {
		r := final(parts...)
		r.ModelVersion = version
		r.UsageMetadata = &genai.GenerateContentResponseUsageMetadata{PromptTokenCount: in, CandidatesTokenCount: out, TotalTokenCount: in + out}
		return r
	}
	noop := mustTool(t, functiontool.Config{Name: "noop"}, func(agent.Context, map[string]any) (map[string]any, error) {
		return map[string]any{}, nil
	})
	m := &scriptedModel{steps: []step{
		responses(reply("m1", 10, 1, call("c1", "noop", nil))),
		responses(reply("m1", 20, 2, call("c2", "noop", nil))),
		responses(reply("m2", 5, 5, text("done"))),
	}}
	c := newClient(t, newTestAgent(t, m, session.InMemoryService(), noop))
	list := c.user("go").run().events
	got := toJSON(list[len(list)-1].(*events.RunFinishedEvent).Usage)
	want := `[{"model":"m1","inputTokens":30,"outputTokens":3,"totalTokens":33},{"model":"m2","inputTokens":5,"outputTokens":5,"totalTokens":10}]`
	if got != want {
		t.Errorf("usage = %s\nwant %s", got, want)
	}
}

func TestErrorsDoNotLeakTheirCause(t *testing.T) {
	m := &scriptedModel{steps: []step{
		func(context.Context, *model.LLMRequest) iter.Seq2[*model.LLMResponse, error] {
			return func(yield func(*model.LLMResponse, error) bool) {
				if yield(partial(text("so far")), nil) {
					yield(nil, errors.New("dial db-internal:5432 password=hunter2"))
				}
			}
		},
		responses(&model.LLMResponse{ErrorCode: "SAFETY", ErrorMessage: "blocked"}),
	}}
	c := newClient(t, newTestAgent(t, m, session.InMemoryService()))
	r := c.user("hi").run()
	r.want("TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT so far", "TEXT_MESSAGE_END", "RUN_ERROR AGENT_ERROR the agent run failed")

	// An error the model reports about its own answer is meant for the caller.
	c.user("again").run().want("RUN_ERROR SAFETY blocked")
}

func TestUnsupportedRequestsEndTheRun(t *testing.T) {
	for _, event := range []*session.Event{
		{ID: "e", RequestedInput: &session.RequestInput{InterruptID: "i"}},
		{ID: "e", LLMResponse: *final(call("c", "adk_request_input", nil))},
		{ID: "e", LLMResponse: *final(call("c", "adk_request_credential", nil))},
	} {
		_, err := newTranslator(nil).translate(event)
		if known, ok := errors.AsType[*runError](err); !ok || known.code != CodeUnsupportedRequest {
			t.Errorf("error = %v", err)
		}
	}
}

func TestCancelledRun(t *testing.T) {
	m := &scriptedModel{steps: []step{
		func(ctx context.Context, _ *model.LLMRequest) iter.Seq2[*model.LLMResponse, error] {
			return func(yield func(*model.LLMResponse, error) bool) {
				if yield(partial(text("so")), nil) {
					<-ctx.Done()
					yield(nil, ctx.Err())
				}
			}
		},
		says("ok"),
	}}
	c := newClient(t, newTestAgent(t, m, session.InMemoryService()))
	c.user("hi")

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	var list []events.Event
	for event := range c.agent.Run(ctx, testUser, c.input()) {
		list = append(list, event)
		if event.Type() == events.EventTypeTextMessageContent {
			cancel()
		}
	}
	c.apply(list).want("TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT so", "TEXT_MESSAGE_END", "RUN_FINISHED cancelled")
	c.user("still there?").run().want("TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT ok", "TEXT_MESSAGE_END", "RUN_FINISHED success")
}

func TestStoppingTheIterationStopsTheAgent(t *testing.T) {
	stopped := make(chan struct{})
	m := &scriptedModel{steps: []step{
		func(ctx context.Context, _ *model.LLMRequest) iter.Seq2[*model.LLMResponse, error] {
			return func(yield func(*model.LLMResponse, error) bool) {
				defer close(stopped)
				for yield(partial(text("x")), nil) {
				}
			}
		},
	}}
	c := newClient(t, newTestAgent(t, m, session.InMemoryService()))
	c.user("hi")
	for event := range c.agent.Run(t.Context(), testUser, c.input()) {
		if event.Type() == events.EventTypeTextMessageContent {
			break
		}
	}
	<-stopped
	if _, busy := c.agent.active.Load(threadKey{testUser, c.threadID}); busy {
		t.Error("the thread is still marked busy")
	}
}

func TestOneRunPerThread(t *testing.T) {
	entered, release := make(chan struct{}), make(chan struct{})
	m := &scriptedModel{steps: []step{
		func(ctx context.Context, req *model.LLMRequest) iter.Seq2[*model.LLMResponse, error] {
			close(entered)
			<-release
			return says("slow")(ctx, req)
		},
		says("other user"),
	}}
	a := newTestAgent(t, m, session.InMemoryService())
	first, second := newClient(t, a), newClient(t, a)
	first.user("hi")
	input := first.input()

	var wg sync.WaitGroup
	var list []events.Event
	wg.Go(func() { list = slices.Collect(a.Run(t.Context(), testUser, input)) })
	<-entered
	second.user("me too").run().wantError(CodeThreadBusy)

	// The same thread ID of another user is another thread.
	other := slices.Collect(a.Run(t.Context(), "user-2", second.input()))
	if got := (&result{t, other}).trace(); got[len(got)-1] != "RUN_FINISHED success" {
		t.Errorf("another user was refused: %q", got)
	}
	close(release)
	wg.Wait()
	first.apply(list).want("TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT slow", "TEXT_MESSAGE_END", "RUN_FINISHED success")
}

// echoToolsModel answers with the names of the tools it was offered.
type echoToolsModel struct{}

func (echoToolsModel) Name() string                     { return "echo" }
func (echoToolsModel) Capabilities() model.Capabilities { return model.Capabilities{} }
func (echoToolsModel) GenerateContent(ctx context.Context, req *model.LLMRequest, _ bool) iter.Seq2[*model.LLMResponse, error] {
	var names []string
	for name := range req.Tools {
		names = append(names, name)
	}
	return says(strings.Join(names, ","))(ctx, req)
}

func TestConcurrentThreadsDoNotShareTools(t *testing.T) {
	a := newTestAgent(t, echoToolsModel{}, session.InMemoryService())
	var wg sync.WaitGroup
	for i := range 20 {
		wg.Go(func() {
			name := fmt.Sprintf("tool_%d", i)
			for event := range a.Run(t.Context(), testUser, types.RunAgentInput{
				ThreadID: name, RunID: "r", Tools: clientTools(name),
				Messages: []types.Message{{ID: "u", Role: types.RoleUser, Content: "tools?"}},
			}) {
				if e, ok := event.(*events.TextMessageContentEvent); ok && e.Delta != name {
					t.Errorf("thread %s was offered %q", name, e.Delta)
				}
			}
		})
	}
	wg.Wait()
}

func TestSubAgentKeepsItsName(t *testing.T) {
	m := &scriptedModel{steps: []step{
		responses(final(call("c1", "transfer_to_agent", map[string]any{"agent_name": "expert"}))),
		says("Expert here."), says("Still here."),
	}}
	expert, err := llmagent.New(llmagent.Config{Name: "expert", Description: "knows", Model: m})
	if err != nil {
		t.Fatal(err)
	}
	root, err := llmagent.New(llmagent.Config{Name: "assistant", Model: m, SubAgents: []agent.Agent{expert}})
	if err != nil {
		t.Fatal(err)
	}
	c := newClient(t, serve(t, root, session.InMemoryService()))
	c.user("ask the expert").run()
	if last := c.messages[len(c.messages)-1]; last.Name != "expert" || last.Content != "Expert here." {
		t.Fatalf("last message = %+v", last)
	}

	// A restored history keeps the author, so the expert stays in charge.
	c.agent = serve(t, root, session.InMemoryService())
	c.user("and now?").run()
	if last := c.messages[len(c.messages)-1]; last.Name != "expert" || last.Content != "Still here." {
		t.Errorf("last message = %+v", last)
	}
}

func TestParallelAgentsDoNotMixTheirMessages(t *testing.T) {
	both := make(chan struct{}, 2)
	writer := func(name string) agent.Agent {
		m := &scriptedModel{steps: []step{func(context.Context, *model.LLMRequest) iter.Seq2[*model.LLMResponse, error] {
			return func(yield func(*model.LLMResponse, error) bool) {
				if !yield(partial(text(name+"1 ")), nil) {
					return
				}
				// Go on once the other agent has started too.
				both <- struct{}{}
				for len(both) < 2 {
					time.Sleep(time.Millisecond)
				}
				if yield(partial(text(name+"2")), nil) {
					yield(final(text(name+"1 "+name+"2")), nil)
				}
			}
		}}}
		a, err := llmagent.New(llmagent.Config{Name: name, Model: m})
		if err != nil {
			t.Fatal(err)
		}
		return a
	}
	a, b := writer("a"), writer("b")
	var nodes []workflow.Node
	for _, member := range []agent.Agent{a, b} {
		node, err := workflow.NewAgentNode(member, workflow.NodeConfig{})
		if err != nil {
			t.Fatal(err)
		}
		nodes = append(nodes, node)
	}
	root, err := workflowagent.New(workflowagent.Config{
		Name: "team", SubAgents: []agent.Agent{a, b},
		Edges: workflow.NewEdgeBuilder().AddFanOut(workflow.Start, nodes...).Build(),
	})
	if err != nil {
		t.Fatal(err)
	}
	c := newClient(t, serve(t, root, session.InMemoryService()))
	c.user("go").run()
	var got []string
	for _, message := range c.messages[1:] {
		got = append(got, fmt.Sprintf("%s: %s", message.Name, message.Content))
	}
	slices.Sort(got)
	equal(t, "messages", got, []string{"a: a1 a2", "b: b1 b2"})
}

func TestInputFromContext(t *testing.T) {
	var got string
	read := mustTool(t, functiontool.Config{Name: "read"}, func(ctx agent.Context, _ map[string]any) (map[string]any, error) {
		if input, ok := InputFromContext(ctx); ok {
			got = input.Context[0].Value
		}
		return map[string]any{}, nil
	})
	m := &scriptedModel{steps: []step{responses(final(call("c1", "read", nil))), says("ok")}}
	c := newClient(t, newTestAgent(t, m, session.InMemoryService(), read))
	c.user("read")
	input := c.input()
	input.Context = []types.Context{{Description: "page", Value: "/settings"}}
	c.apply(slices.Collect(c.agent.Run(t.Context(), testUser, input)))
	if got != "/settings" {
		t.Errorf("context = %q", got)
	}
	if _, ok := InputFromContext(t.Context()); ok {
		t.Error("found an input outside of a run")
	}
}

func TestNewRequiresUserID(t *testing.T) {
	root, err := llmagent.New(llmagent.Config{Name: "a"})
	if err != nil {
		t.Fatal(err)
	}
	config := Config{}
	config.Runner.Agent, config.Runner.AppName, config.Runner.SessionService = root, "app", session.InMemoryService()
	if _, err := New(config); err == nil {
		t.Error("want an error without UserID")
	}
}
