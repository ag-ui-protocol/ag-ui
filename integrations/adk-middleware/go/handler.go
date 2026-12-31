package aguiadk

import (
	"encoding/json"
	"errors"
	"net/http"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/types"
	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/encoding/sse"
)

// maxBodyBytes bounds a request. It leaves room for inline attachments, which
// clients resend with the conversation.
const maxBodyBytes = 64 << 20

var _ http.Handler = (*Agent)(nil)

// ServeHTTP runs the agent for a RunAgentInput sent with POST and streams the
// AG-UI events as server-sent events. A client that disconnects stops the run.
func (a *Agent) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	userID, err := a.config.UserID(r)
	if err != nil || userID == "" {
		a.config.Logger.WarnContext(r.Context(), "ag-ui: request without a user", "error", err)
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	var input types.RunAgentInput
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxBodyBytes)).Decode(&input); err != nil {
		if _, ok := errors.AsType[*http.MaxBytesError](err); ok {
			http.Error(w, "request body too large", http.StatusRequestEntityTooLarge)
			return
		}
		http.Error(w, "invalid RunAgentInput", http.StatusBadRequest)
		return
	}
	if input.ThreadID == "" || input.RunID == "" {
		http.Error(w, "threadId and runId are required", http.StatusBadRequest)
		return
	}

	header := w.Header()
	header.Set("Content-Type", "text/event-stream")
	header.Set("Cache-Control", "no-cache")
	header.Set("X-Accel-Buffering", "no") // stops nginx from buffering the stream

	writer := sse.NewSSEWriter().WithLogger(a.config.Logger)
	for event := range a.Run(r.Context(), userID, input) {
		if err := writer.WriteEvent(r.Context(), w, event); err != nil {
			return
		}
	}
}
