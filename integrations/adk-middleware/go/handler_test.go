package aguiadk

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"iter"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"google.golang.org/adk/v2/model"
	"google.golang.org/adk/v2/session"
)

const validBody = `{"threadId":"t","runId":"r","state":{},"messages":[{"id":"u1","role":"user","content":"hi"}],"tools":[],"context":[],"forwardedProps":{}}`

func TestHandlerStreamsServerSentEvents(t *testing.T) {
	a := newTestAgent(t, &scriptedModel{steps: []step{says("Hello")}}, session.InMemoryService())
	server := httptest.NewServer(a)
	defer server.Close()

	response, err := http.Post(server.URL, "application/json", strings.NewReader(validBody))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = response.Body.Close() }()
	if response.StatusCode != http.StatusOK || response.Header.Get("Content-Type") != "text/event-stream" {
		t.Fatalf("status %s, headers %v", response.Status, response.Header)
	}
	body, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	var types []string
	for frame := range strings.SplitSeq(strings.TrimSuffix(string(body), "\n\n"), "\n\n") {
		_, data, ok := strings.Cut("\n"+frame, "\ndata: ")
		var event struct{ Type string }
		if !ok || json.Unmarshal([]byte(data), &event) != nil {
			t.Fatalf("invalid frame %q", frame)
		}
		types = append(types, event.Type)
	}
	equal(t, "event types", types, []string{
		"RUN_STARTED", "TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END", "STATE_SNAPSHOT", "RUN_FINISHED",
	})
}

func TestHandlerRejectsBadRequests(t *testing.T) {
	m := &scriptedModel{}
	a := newTestAgent(t, m, session.InMemoryService())
	a.config.UserID = func(r *http.Request) (string, error) {
		switch user := r.Header.Get("X-User"); user {
		case "":
			return "", nil
		case "bad":
			return "", errors.New("token expired for secret-tenant")
		default:
			return user, nil
		}
	}
	for name, tc := range map[string]struct {
		method, user, body string
		status             int
	}{
		"method":        {http.MethodGet, "u", "", http.StatusMethodNotAllowed},
		"no user":       {http.MethodPost, "", validBody, http.StatusUnauthorized},
		"refused user":  {http.MethodPost, "bad", validBody, http.StatusUnauthorized},
		"not JSON":      {http.MethodPost, "u", "{", http.StatusBadRequest},
		"no thread ID":  {http.MethodPost, "u", `{"runId":"r"}`, http.StatusBadRequest},
		"no run ID":     {http.MethodPost, "u", `{"threadId":"t"}`, http.StatusBadRequest},
		"body too long": {http.MethodPost, "u", `{"threadId":"` + strings.Repeat("x", maxBodyBytes) + `"}`, http.StatusRequestEntityTooLarge},
	} {
		t.Run(name, func(t *testing.T) {
			request := httptest.NewRequest(tc.method, "/", strings.NewReader(tc.body))
			request.Header.Set("X-User", tc.user)
			recorder := httptest.NewRecorder()
			a.ServeHTTP(recorder, request)
			if recorder.Code != tc.status {
				t.Errorf("status = %d, want %d", recorder.Code, tc.status)
			}
			if strings.Contains(recorder.Body.String(), "secret") {
				t.Errorf("the response leaks the cause: %s", recorder.Body)
			}
		})
	}
	if m.calls() != 0 {
		t.Error("the model was called")
	}
}

func TestDisconnectStopsTheAgent(t *testing.T) {
	stopped := make(chan struct{})
	a := newTestAgent(t, &scriptedModel{steps: []step{
		func(ctx context.Context, _ *model.LLMRequest) iter.Seq2[*model.LLMResponse, error] {
			return func(yield func(*model.LLMResponse, error) bool) {
				defer close(stopped)
				if yield(partial(text("hi")), nil) {
					<-ctx.Done()
					yield(nil, ctx.Err())
				}
			}
		},
	}}, session.InMemoryService())
	server := httptest.NewServer(a)
	defer server.Close()

	ctx, cancel := context.WithCancel(t.Context())
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, server.URL, strings.NewReader(validBody))
	if err != nil {
		t.Fatal(err)
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = response.Body.Close() }()

	// The first text arrives while the model is still working, so the stream is
	// flushed event by event.
	lines := bufio.NewScanner(response.Body)
	for lines.Scan() && !strings.Contains(lines.Text(), "TEXT_MESSAGE_CONTENT") {
	}
	cancel()
	<-stopped
}
