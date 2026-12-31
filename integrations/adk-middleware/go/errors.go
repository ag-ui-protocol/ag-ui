package aguiadk

import "fmt"

// Codes of the errors a run reports in RUN_ERROR.
const (
	// CodeAgentError is a failure inside ADK, the model or a tool. Its message
	// is generic; the cause goes to Config.Logger only.
	CodeAgentError = "AGENT_ERROR"
	// CodeInvalidInput is a RunAgentInput the adapter cannot use.
	CodeInvalidInput = "INVALID_INPUT"
	// CodeThreadBusy is a run on a thread that already has one in progress.
	CodeThreadBusy = "THREAD_BUSY"
	// CodePendingInterrupts is new input on a thread that waits for approvals.
	CodePendingInterrupts = "PENDING_INTERRUPTS"
	// CodePendingToolCalls is a new message or a resume while frontend tool
	// calls have no result yet. A tool message for each of them, which may carry
	// an error, continues the thread.
	CodePendingToolCalls = "PENDING_TOOL_CALLS"
	// CodeInvalidResume is a resume that does not match the pending interrupts.
	CodeInvalidResume = "INVALID_RESUME"
	// CodeUnsupportedRequest is an ADK credential or workflow input request,
	// which this adapter does not support yet.
	CodeUnsupportedRequest = "UNSUPPORTED_REQUEST"
)

// runError is an error whose message is safe to send to the client.
type runError struct {
	code    string
	message string
}

func (e *runError) Error() string { return e.code + ": " + e.message }

func errorf(code, format string, args ...any) error {
	return &runError{code: code, message: fmt.Sprintf(format, args...)}
}
