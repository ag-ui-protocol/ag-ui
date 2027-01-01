package aguiadk

import (
	"testing"

	"google.golang.org/adk/v2/agent"
	"google.golang.org/adk/v2/agent/llmagent"
	"google.golang.org/adk/v2/model"
	"google.golang.org/adk/v2/session"
	"google.golang.org/adk/v2/tool/functiontool"
)

func TestSharedState(t *testing.T) {
	var seen any
	paint := mustTool(t, functiontool.Config{Name: "paint"}, func(ctx agent.Context, _ map[string]any) (map[string]any, error) {
		state := ctx.State()
		seen, _ = state.Get("color")
		for key, value := range map[string]any{
			"color": "blue", "a/b~c": false, "old": nil,
			"app:secret": 1, "user:secret": 2, "temp:secret": 3, "_ag_ui_x": 4,
		} {
			if err := state.Set(key, value); err != nil {
				return nil, err
			}
		}
		return map[string]any{}, nil
	})
	m := &scriptedModel{steps: []step{
		responses(final(call("c1", "paint", nil))), says("ok"),
		says("ok"), responses(final(call("c2", "paint", nil))), says("ok"),
	}}
	service := session.InMemoryService()
	c := newClient(t, newTestAgent(t, m, service, paint))
	c.state = map[string]any{"color": "red", "old": "x"}

	c.user("paint").run().want(
		"TOOL_CALL_START c1 paint", "TOOL_CALL_ARGS {}", "TOOL_CALL_END",
		`STATE_DELTA [{"op":"add","path":"/a~1b~0c","value":false},{"op":"replace","path":"/color","value":"blue"},{"op":"remove","path":"/old"}]`,
		"TOOL_CALL_RESULT c1 {}",
		"TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT ok", "TEXT_MESSAGE_END",
		`STATE_SNAPSHOT {"a/b~c":false,"color":"blue"}`, "RUN_FINISHED success")
	if seen != "red" {
		t.Errorf("the tool saw color %v", seen)
	}

	// The client removes a key. It must not come back to the agent.
	c.state = map[string]any{"a/b~c": false}
	c.user("next").run()
	c.user("paint").run()
	if seen != nil {
		t.Errorf("the tool saw the removed color %v", seen)
	}
}

func TestStateWithoutAClientState(t *testing.T) {
	set := mustTool(t, functiontool.Config{Name: "set"}, func(ctx agent.Context, _ map[string]any) (map[string]any, error) {
		return map[string]any{}, ctx.State().Set("n", 1)
	})
	m := &scriptedModel{steps: []step{says("ok"), responses(final(call("c1", "set", nil))), says("ok")}}
	c := newClient(t, newTestAgent(t, m, session.InMemoryService(), set))

	// Nobody uses state, so the stream does not mention it.
	c.user("hi").run().want("TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT ok", "TEXT_MESSAGE_END", "RUN_FINISHED success")

	// There is no object to patch yet, so the first change is a snapshot.
	c.user("set").run().want(
		"TOOL_CALL_START c1 set", "TOOL_CALL_ARGS {}", "TOOL_CALL_END",
		`STATE_SNAPSHOT {"n":1}`, "TOOL_CALL_RESULT c1 {}",
		"TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT ok", "TEXT_MESSAGE_END",
		`STATE_SNAPSHOT {"n":1}`, "RUN_FINISHED success")
}

func TestStateSetWhileStreamingIsSentOnce(t *testing.T) {
	root, err := llmagent.New(llmagent.Config{
		Name: "assistant", Model: &scriptedModel{steps: []step{says("a", "b")}},
		BeforeModelCallbacks: []llmagent.BeforeModelCallback{
			func(ctx agent.Context, _ *model.LLMRequest) (*model.LLMResponse, error) {
				return nil, ctx.State().Set("n", 1)
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	c := newClient(t, serve(t, root, session.InMemoryService()))
	c.state = map[string]any{}
	c.user("hi").run().want(
		"TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT a", "TEXT_MESSAGE_CONTENT b",
		`STATE_DELTA [{"op":"add","path":"/n","value":1}]`, "TEXT_MESSAGE_END",
		`STATE_SNAPSHOT {"n":1}`, "RUN_FINISHED success")
}

func TestClientCannotReachOtherScopes(t *testing.T) {
	for _, key := range []string{"app:admin", "user:admin", "temp:admin", "_ag_ui_message_ids"} {
		m := &scriptedModel{}
		c := newClient(t, newTestAgent(t, m, session.InMemoryService()))
		c.state = map[string]any{key: true}
		c.user("hi").run().wantError(CodeInvalidInput)
		if m.calls() != 0 {
			t.Errorf("%s: the model was called", key)
		}
	}
}
