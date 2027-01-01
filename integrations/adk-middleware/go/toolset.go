package aguiadk

import (
	"context"
	"strings"
	"sync/atomic"

	"google.golang.org/genai"

	"google.golang.org/adk/v2/agent"
	"google.golang.org/adk/v2/model"
	"google.golang.org/adk/v2/tool"
	"google.golang.org/adk/v2/tool/toolutils"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/types"
)

// reservedPrefix starts the names of ADK's own function calls, such as
// adk_request_confirmation. A client must never be able to use one: ADK runs
// the tool call that a confirmation request in the session names.
const reservedPrefix = "adk_"

type runContextKey struct{}

// runContext carries one run's input to the code ADK calls during that run.
type runContext struct {
	input *types.RunAgentInput
	// toolsRead reports that some agent asked for the client's tools.
	toolsRead atomic.Bool
}

// InputFromContext returns the input of the AG-UI run that ctx belongs to. Use
// it in tools, callbacks and instruction providers to read the context entries
// and forwarded properties the client sent. Treat the input as read-only and as
// untrusted.
func InputFromContext(ctx context.Context) (*types.RunAgentInput, bool) {
	rc, ok := ctx.Value(runContextKey{}).(*runContext)
	if !ok {
		return nil, false
	}
	return rc.input, true
}

// ClientToolset returns a toolset with the tools that the client declares in
// RunAgentInput.Tools. Add it to the Toolsets of the LLM agent that should call
// them. The tools are read per run, so one agent can serve concurrent clients.
//
// A call to one of these tools ends the run. The client executes the tool and
// sends its result as a tool message, which continues the conversation.
func ClientToolset() tool.Toolset { return clientToolset{} }

type clientToolset struct{}

func (clientToolset) Name() string { return "ag_ui_client_tools" }

func (clientToolset) Tools(ctx agent.ReadonlyContext) ([]tool.Tool, error) {
	rc, ok := ctx.Value(runContextKey{}).(*runContext)
	if !ok {
		return nil, nil
	}
	rc.toolsRead.Store(true)
	tools := make([]tool.Tool, 0, len(rc.input.Tools))
	for _, t := range rc.input.Tools {
		tools = append(tools, clientTool{t})
	}
	return tools, nil
}

func validateClientTools(tools []types.Tool) error {
	for _, t := range tools {
		if t.Name == "" {
			return errorf(CodeInvalidInput, "a tool has no name")
		}
		if strings.HasPrefix(t.Name, reservedPrefix) {
			return errorf(CodeInvalidInput, "tool name %q is reserved", t.Name)
		}
	}
	return nil
}

// clientTool declares a tool that runs in the client. It is long-running and
// returns no result, which makes ADK end the run at the call.
type clientTool struct{ def types.Tool }

func (t clientTool) Name() string        { return t.def.Name }
func (t clientTool) Description() string { return t.def.Description }
func (t clientTool) IsLongRunning() bool { return true }

func (t clientTool) Declaration() *genai.FunctionDeclaration {
	schema := t.def.Parameters
	if schema == nil {
		schema = map[string]any{"type": "object", "properties": map[string]any{}}
	}
	return &genai.FunctionDeclaration{
		Name:                 t.def.Name,
		Description:          t.def.Description,
		ParametersJsonSchema: schema,
	}
}

func (t clientTool) ProcessRequest(_ agent.Context, req *model.LLMRequest) error {
	return toolutils.PackTool(req, t)
}

func (t clientTool) Run(agent.Context, any) (map[string]any, error) { return nil, nil }
