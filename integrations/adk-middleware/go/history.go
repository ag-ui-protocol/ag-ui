package aguiadk

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"log/slog"
	"slices"
	"strings"

	"google.golang.org/genai"

	"google.golang.org/adk/v2/agent"
	"google.golang.org/adk/v2/model"
	"google.golang.org/adk/v2/session"
	"google.golang.org/adk/v2/tool/toolconfirmation"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/types"
)

// toolCall is a function call stored in the session.
type toolCall struct {
	name string
	// client reports that the client answers the call.
	client bool
}

// sessionIndex is what an ADK session says about the AG-UI thread.
type sessionIndex struct {
	messages      map[string]bool // AG-UI message IDs already stored
	calls         map[string]toolCall
	clientCalls   []string        // IDs of the calls that the client answers
	answered      map[string]bool // IDs of calls that have a result
	confirmations []*genai.FunctionCall
}

func indexSession(stored session.Session) *sessionIndex {
	idx := &sessionIndex{
		messages: map[string]bool{},
		calls:    map[string]toolCall{},
		answered: map[string]bool{},
	}
	for event := range stored.Events().All() {
		idx.add(event)
	}
	return idx
}

func (idx *sessionIndex) add(event *session.Event) {
	// The adapter uses the event ID as the ID of the message it emits.
	idx.messages[event.ID] = true
	for _, id := range toStrings(event.Actions.StateDelta[messageIDsKey]) {
		idx.messages[id] = true
	}
	if event.Content == nil {
		return
	}
	for _, part := range event.Content.Parts {
		if part == nil {
			continue
		}
		if call := part.FunctionCall; call != nil {
			// Some models reuse IDs. The new call has no result yet.
			delete(idx.answered, call.ID)
			if call.Name == toolconfirmation.FunctionCallName {
				idx.confirmations = append(idx.confirmations, call)
			} else {
				client := slices.Contains(event.LongRunningToolIDs, call.ID)
				idx.calls[call.ID] = toolCall{name: call.Name, client: client}
				if client {
					idx.clientCalls = append(idx.clientCalls, call.ID)
				}
			}
		}
		if response := part.FunctionResponse; response != nil && !isPlaceholder(event, response) {
			idx.answered[response.ID] = true
			idx.messages[resultMessageID(event, response)] = true
		}
	}
}

// resultMessageID returns the ID of the tool message for response.
func resultMessageID(event *session.Event, response *genai.FunctionResponse) string {
	return event.ID + ":" + response.ID
}

// isPlaceholder reports whether response only says that the call waits for the
// user's confirmation. ADK emits the real one once the user has answered.
func isPlaceholder(event *session.Event, response *genai.FunctionResponse) bool {
	_, ok := event.Actions.RequestedToolConfirmations[response.ID]
	return ok
}

func (idx *sessionIndex) pendingConfirmations() []*genai.FunctionCall {
	var pending []*genai.FunctionCall
	for _, call := range idx.confirmations {
		if !idx.answered[call.ID] {
			pending = append(pending, call)
		}
	}
	return pending
}

// openCalls returns the client's calls that still lack a result. The model must
// not be called before they have one, because it would see an incomplete turn.
func (idx *sessionIndex) openCalls() []string {
	var open []string
	for _, id := range idx.clientCalls {
		if !idx.answered[id] && !slices.Contains(open, id) {
			open = append(open, id)
		}
	}
	return open
}

// plan is what a run has to do with its input.
type plan struct {
	// store is appended to the session first.
	store []*session.Event
	// content starts the ADK run. It is nil when the agent has to wait for more
	// tool results or for the user's approval.
	content    *genai.Content
	messageIDs []string
	// pendingCalls and pendingConfirmations are what a waiting agent waits for.
	pendingCalls         []string
	pendingConfirmations []*genai.FunctionCall
}

type planner struct {
	ctx    context.Context
	input  *types.RunAgentInput
	root   agent.Agent
	idx    *sessionIndex
	logger *slog.Logger
}

// plan works out which messages the session has not seen and what they mean.
// Clients send the whole conversation on every run, while ADK keeps its own
// copy, which stays the source of truth.
func (p *planner) plan() (*plan, error) {
	pending := p.idx.pendingConfirmations()
	fresh, err := p.newEvents()
	if err != nil {
		return nil, err
	}

	onlyToolResults := !slices.ContainsFunc(fresh, func(event *session.Event) bool {
		return event.Content.Parts[0].FunctionResponse == nil
	})

	if len(p.input.Resume) > 0 {
		if !onlyToolResults {
			return nil, errorf(CodeInvalidResume, "a resume cannot be combined with new messages")
		}
		return p.resume(fresh, pending)
	}
	if len(fresh) == 0 {
		return nil, errorf(CodeInvalidInput, "the input has no new user or tool message")
	}
	if len(pending) > 0 {
		if !onlyToolResults {
			return nil, errorf(CodePendingInterrupts,
				"the thread waits for %d approvals; resume or cancel them first", len(pending))
		}
		return &plan{store: fresh, pendingConfirmations: pending}, nil
	}

	last := fresh[len(fresh)-1]
	if last.Author != genai.RoleUser {
		return nil, errorf(CodeInvalidInput, "the last new message must be a user or tool message")
	}
	if open := p.idx.openCalls(); len(open) > 0 {
		if !onlyToolResults {
			return nil, pendingCallsError(open)
		}
		return &plan{store: fresh, pendingCalls: open}, nil
	}
	return &plan{
		store:      fresh[:len(fresh)-1],
		content:    last.Content,
		messageIDs: toStrings(last.Actions.StateDelta[messageIDsKey]),
	}, nil
}

func (p *planner) resume(toolResults []*session.Event, pending []*genai.FunctionCall) (*plan, error) {
	parts, err := resumeParts(p.input.Resume, pending)
	if err != nil {
		return nil, err
	}
	if open := p.idx.openCalls(); len(open) > 0 {
		return nil, pendingCallsError(open)
	}
	return &plan{store: toolResults, content: &genai.Content{Role: genai.RoleUser, Parts: parts}}, nil
}

func pendingCallsError(open []string) error {
	return errorf(CodePendingToolCalls, "send a tool message for %s first; it may carry an error",
		strings.Join(open, ", "))
}

// newEvents converts the messages that the session has not seen. Consecutive
// tool messages answer one model turn, so they share an event.
func (p *planner) newEvents() ([]*session.Event, error) {
	var fresh []*session.Event
	var toolResults *session.Event
	for i := range p.input.Messages {
		message := &p.input.Messages[i]
		event, err := p.newEvent(message, p.input.Messages[i+1:])
		if err != nil {
			return nil, err
		}
		if event == nil {
			continue
		}
		if message.Role == types.RoleTool {
			if toolResults != nil {
				toolResults.Content.Parts = append(toolResults.Content.Parts, event.Content.Parts...)
				toolResults.Actions.StateDelta[messageIDsKey] = append(
					toStrings(toolResults.Actions.StateDelta[messageIDsKey]), message.ID)
				p.idx.add(event)
				continue
			}
			toolResults = event
		} else {
			toolResults = nil
		}
		p.idx.add(event)
		fresh = append(fresh, event)
	}
	return fresh, nil
}

// newEvent converts one message, or returns nil if there is nothing to store.
// later is the rest of the conversation.
func (p *planner) newEvent(message *types.Message, later []types.Message) (*session.Event, error) {
	var parts []*genai.Part
	var err error
	author, role := genai.RoleUser, genai.RoleUser
	var clientCalls []string

	switch message.Role {
	case types.RoleActivity, types.RoleReasoning:
		// Neither is input: activity is UI-only, and ADK keeps the model's own
		// reasoning, signatures included.
		return nil, nil
	case types.RoleUser:
		if p.idx.messages[message.ID] {
			return nil, nil
		}
		parts, err = p.contentParts(message)
		if err == nil && len(parts) == 0 {
			err = errorf(CodeInvalidInput, "message %q has no usable content", message.ID)
		}
	case types.RoleAssistant:
		if p.idx.messages[message.ID] {
			return nil, nil
		}
		for _, call := range message.ToolCalls {
			if _, known := p.idx.calls[call.ID]; known {
				return nil, nil
			}
		}
		author, role = p.author(message.Name), genai.RoleModel
		parts, clientCalls, err = assistantParts(message, later)
		if err == nil && len(parts) == 0 {
			return nil, nil
		}
	case types.RoleTool:
		if p.idx.messages[message.ID] || p.idx.answered[message.ToolCallID] {
			return nil, nil
		}
		call, known := p.idx.calls[message.ToolCallID]
		if !known {
			return nil, errorf(CodeInvalidInput, "message %q answers unknown tool call %q", message.ID, message.ToolCallID)
		}
		if !call.client {
			return nil, errorf(CodeInvalidInput, "tool call %q is not the client's to answer", message.ToolCallID)
		}
		parts, err = p.toolResult(message, call.name)
	default:
		return nil, errorf(CodeInvalidInput,
			"%s messages are not supported; put instructions on the ADK agent", message.Role)
	}
	if err != nil {
		return nil, err
	}

	event := session.NewEvent(p.ctx, "ag-ui-"+p.input.RunID)
	event.Author = author
	event.LLMResponse = model.LLMResponse{Content: &genai.Content{Role: role, Parts: parts}}
	event.LongRunningToolIDs = clientCalls
	event.Actions.StateDelta = map[string]any{messageIDsKey: []string{message.ID}}
	return event, nil
}

// author returns the agent that an assistant message belongs to.
func (p *planner) author(name string) string {
	if name != "" && p.root.FindAgent(name) != nil {
		return name
	}
	return p.root.Name()
}

// assistantParts converts an assistant message that the session does not know.
// It leaves out calls that got no result before the user went on. The session
// that waited for them is gone, so nothing would ever answer them.
func assistantParts(message *types.Message, later []types.Message) (parts []*genai.Part, callIDs []string, err error) {
	wentOn := slices.ContainsFunc(later, func(m types.Message) bool { return m.Role == types.RoleUser })

	if text, _ := message.ContentString(); text != "" {
		parts = append(parts, genai.NewPartFromText(text))
	}
	for _, call := range message.ToolCalls {
		if strings.HasPrefix(call.Function.Name, reservedPrefix) {
			return nil, nil, errorf(CodeInvalidInput, "tool name %q is reserved", call.Function.Name)
		}
		if wentOn && !slices.ContainsFunc(later, func(m types.Message) bool { return m.ToolCallID == call.ID }) {
			continue
		}
		args := map[string]any{}
		if call.Function.Arguments != "" {
			if err := json.Unmarshal([]byte(call.Function.Arguments), &args); err != nil {
				return nil, nil, errorf(CodeInvalidInput, "tool call %q needs a JSON object as arguments", call.ID)
			}
		}
		parts = append(parts, &genai.Part{FunctionCall: &genai.FunctionCall{
			ID: call.ID, Name: call.Function.Name, Args: args,
		}})
		callIDs = append(callIDs, call.ID)
	}
	return parts, callIDs, nil
}

func (p *planner) toolResult(message *types.Message, name string) ([]*genai.Part, error) {
	content, err := p.contentParts(message)
	if err != nil {
		return nil, err
	}
	var text strings.Builder
	var media []*genai.FunctionResponsePart
	for _, part := range content {
		switch {
		case part.InlineData != nil:
			media = append(media, &genai.FunctionResponsePart{InlineData: &genai.FunctionResponseBlob{
				Data: part.InlineData.Data, MIMEType: part.InlineData.MIMEType, DisplayName: part.InlineData.DisplayName,
			}})
		case part.FileData != nil:
			media = append(media, &genai.FunctionResponsePart{FileData: &genai.FunctionResponseFileData{
				FileURI: part.FileData.FileURI, MIMEType: part.FileData.MIMEType, DisplayName: part.FileData.DisplayName,
			}})
		default:
			text.WriteString(part.Text)
		}
	}

	response := map[string]any{}
	if text.Len() > 0 {
		var value any
		if json.Unmarshal([]byte(text.String()), &value) != nil {
			value = text.String()
		}
		if object, ok := value.(map[string]any); ok {
			response = object
		} else {
			response["result"] = value
		}
	}
	if message.Error != "" {
		response["error"] = message.Error
	} else if len(response) == 0 {
		response["result"] = nil
	}
	return []*genai.Part{{FunctionResponse: &genai.FunctionResponse{
		ID: message.ToolCallID, Name: name, Response: response, Parts: media,
	}}}, nil
}

// contentParts converts message content. A part that ADK has no use for is
// skipped with a warning, because AG-UI requires that it not fail the run.
func (p *planner) contentParts(message *types.Message) ([]*genai.Part, error) {
	if message.Content == nil {
		return nil, nil
	}
	if text, ok := message.ContentString(); ok {
		if text == "" {
			return nil, nil
		}
		return []*genai.Part{genai.NewPartFromText(text)}, nil
	}
	contents, ok := message.ContentInputContents()
	if !ok {
		return nil, errorf(CodeInvalidInput, "message %q has invalid content", message.ID)
	}
	var parts []*genai.Part
	for _, content := range contents {
		if content.Type == types.InputContentTypeText {
			if content.Text != "" {
				parts = append(parts, genai.NewPartFromText(content.Text))
			}
			continue
		}
		part, err := mediaPart(content)
		if err != nil {
			return nil, errorf(CodeInvalidInput, "message %q: %v", message.ID, err)
		}
		if part == nil {
			p.logger.WarnContext(p.ctx, "ag-ui: skipping a content part ADK cannot use",
				"message", message.ID, "type", content.Type)
			continue
		}
		parts = append(parts, part)
	}
	return parts, nil
}

func mediaPart(content types.InputContent) (*genai.Part, error) {
	data, url, mimeType, name := content.Data, content.URL, content.MimeType, content.Filename
	if source := content.Source; source != nil {
		mimeType = source.MimeType
		switch source.Type {
		case types.InputContentSourceTypeData:
			data = source.Value
		case types.InputContentSourceTypeURL:
			url = source.Value
		}
	}
	if metadata, ok := content.Metadata.(map[string]any); ok && name == "" {
		name, _ = metadata["filename"].(string)
	}
	switch {
	case data != "":
		decoded, err := base64.StdEncoding.DecodeString(data)
		if err != nil {
			return nil, fmt.Errorf("%s content is not valid base64", content.Type)
		}
		return &genai.Part{InlineData: &genai.Blob{Data: decoded, MIMEType: mimeType, DisplayName: name}}, nil
	case url != "":
		return &genai.Part{FileData: &genai.FileData{FileURI: url, MIMEType: mimeType, DisplayName: name}}, nil
	}
	return nil, nil
}
