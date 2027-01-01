package aguiadk

import (
	"google.golang.org/genai"

	"google.golang.org/adk/v2/tool/toolconfirmation"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/types"
)

const interruptReasonConfirmation = "confirmation"

// toInterrupt describes an ADK confirmation request to the client. The metadata
// has the same shape as in the Python adapter, because the two share clients.
func toInterrupt(call *genai.FunctionCall) types.Interrupt {
	request := requestedConfirmation(call)
	interrupt := types.Interrupt{
		ID:     call.ID,
		Reason: interruptReasonConfirmation,
		Metadata: types.Metadata{"adk": map[string]any{
			"originalFunctionCall": normalize(call.Args["originalFunctionCall"]),
			"toolConfirmation":     request,
		}},
	}
	if original, err := toolconfirmation.OriginalCallFrom(call); err == nil {
		interrupt.ToolCallID = original.ID
	}
	if hint, ok := request["hint"].(string); ok {
		interrupt.Message = hint
	}
	if request["payload"] == nil {
		interrupt.ResponseSchema = map[string]any{
			"type":       "object",
			"properties": map[string]any{"confirmed": map[string]any{"type": "boolean"}},
			"required":   []string{"confirmed"},
		}
	}
	return interrupt
}

func requestedConfirmation(call *genai.FunctionCall) map[string]any {
	request, _ := normalize(call.Args["toolConfirmation"]).(map[string]any)
	return request
}

// resumeParts converts the client's answers into the function responses ADK
// waits for. Every pending interrupt must be answered at once.
func resumeParts(resume []types.ResumeEntry, pending []*genai.FunctionCall) ([]*genai.Part, error) {
	byID := make(map[string]*genai.FunctionCall, len(pending))
	for _, call := range pending {
		byID[call.ID] = call
	}
	parts := make([]*genai.Part, 0, len(resume))
	for _, entry := range resume {
		call, ok := byID[entry.InterruptID]
		if !ok {
			return nil, errorf(CodeInvalidResume, "no pending interrupt with ID %q", entry.InterruptID)
		}
		delete(byID, entry.InterruptID)
		request := requestedConfirmation(call)
		confirmed, payload, err := readAnswer(entry, request["payload"])
		if err != nil {
			return nil, err
		}
		parts = append(parts, &genai.Part{FunctionResponse: &genai.FunctionResponse{
			ID: call.ID, Name: toolconfirmation.FunctionCallName,
			Response: map[string]any{"confirmed": confirmed, "hint": request["hint"], "payload": payload},
		}})
	}
	if len(byID) > 0 {
		return nil, errorf(CodeInvalidResume, "resume must answer all %d pending interrupts", len(pending))
	}
	return parts, nil
}

// readAnswer reads the user's decision and the payload the tool gets with it.
//
// A tool can ask for more than a yes or no by requesting its confirmation with
// a payload, and then the answer's payload goes back to it. An answer without a
// clear decision counts as a yes only for such a tool.
func readAnswer(entry types.ResumeEntry, requested any) (confirmed bool, payload any, err error) {
	switch entry.Status {
	case types.ResumeStatusCancelled:
		return false, requested, nil
	case types.ResumeStatusResolved:
	default:
		return false, nil, errorf(CodeInvalidResume, "interrupt %q has unknown status %q", entry.InterruptID, entry.Status)
	}

	answer, ok := entry.Payload.(map[string]any)
	if !ok {
		confirmed, ok := entry.Payload.(bool)
		if !ok {
			return false, nil, noDecision(entry)
		}
		return confirmed, requested, nil
	}

	payload = requested
	if own, ok := answer["payload"]; ok {
		payload = own
	} else if _, ok := answer["confirmed"]; !ok && requested != nil {
		payload = answer
	}
	var decisions []bool
	for _, key := range []string{"confirmed", "approved"} {
		value, ok := answer[key]
		if !ok {
			continue
		}
		decision, ok := value.(bool)
		if !ok {
			return false, nil, noDecision(entry)
		}
		decisions = append(decisions, decision)
	}
	if answer["cancelled"] == true {
		decisions = append(decisions, false)
	}
	switch {
	case len(decisions) == 0 && (requested == nil || len(answer) == 0):
		return false, nil, noDecision(entry)
	case len(decisions) == 0:
		return true, payload, nil
	}
	for _, decision := range decisions {
		if decision != decisions[0] {
			return false, nil, errorf(CodeInvalidResume, "interrupt %q has conflicting answers", entry.InterruptID)
		}
	}
	return decisions[0], payload, nil
}

func noDecision(entry types.ResumeEntry) error {
	return errorf(CodeInvalidResume,
		"interrupt %q needs a boolean, or an object with a boolean \"confirmed\"", entry.InterruptID)
}
