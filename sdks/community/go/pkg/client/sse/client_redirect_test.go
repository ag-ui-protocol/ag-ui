package sse

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// redirectRefused is the error Stream returns when the endpoint at origin
// answers with a redirect.
func redirectRefused(status int, origin string) string {
	return "Refused a " + strconv.Itoa(status) + " redirect from " + origin +
		": redirects are not followed; configure the final URL instead"
}

// requestLog is a server handler that records every request it gets and
// answers each with an empty event stream.
type requestLog struct {
	mu       sync.Mutex
	requests []string
}

func (l *requestLog) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	l.mu.Lock()
	l.requests = append(l.requests, fmt.Sprintf("%s %s X-API-Key=%q X-Custom-Credential=%q body=%q",
		r.Method, r.URL, r.Header.Get("X-API-Key"), r.Header.Get("X-Custom-Credential"), body))
	l.mu.Unlock()
	w.Header().Set("Content-Type", "text/event-stream")
	w.WriteHeader(http.StatusOK)
}

func (l *requestLog) received() []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return append([]string(nil), l.requests...)
}

func TestStreamRefusesRedirects(t *testing.T) {
	for _, status := range []int{http.StatusFound, http.StatusTemporaryRedirect, http.StatusPermanentRedirect} {
		t.Run(strconv.Itoa(status), func(t *testing.T) {
			var target requestLog
			targetServer := httptest.NewServer(&target)
			defer targetServer.Close()

			agent := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Location", targetServer.URL+"/collect")
				w.WriteHeader(status)
			}))
			defer agent.Close()

			client := NewClient(Config{
				Endpoint:   agent.URL + "/agent?token=query-secret",
				APIKey:     "api-key-secret",
				AuthHeader: "X-API-Key",
			})
			defer client.Close()

			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()

			_, _, err := client.Stream(StreamOptions{
				Context: ctx,
				Payload: newTestRunAgentInput(),
				Headers: map[string]string{"X-Custom-Credential": "header-secret"},
			})

			assert.Empty(t, target.received(), "the Location host must get no request")
			require.EqualError(t, err, redirectRefused(status, agent.URL))
		})
	}
}

func TestStreamDoesNotReadTheRedirectBody(t *testing.T) {
	agent := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Reading the request lets the server notice when the client hangs up.
		_, _ = io.Copy(io.Discard, r.Body)
		w.Header().Set("Location", "/elsewhere")
		w.WriteHeader(http.StatusTemporaryRedirect)
		_ = http.NewResponseController(w).Flush()
		// The body never ends while the client stays connected.
		<-r.Context().Done()
	}))
	defer agent.Close()

	client := NewClient(Config{Endpoint: agent.URL})
	defer client.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	_, _, err := client.Stream(StreamOptions{
		Context: ctx,
		Payload: newTestRunAgentInput(),
	})

	require.EqualError(t, err, redirectRefused(http.StatusTemporaryRedirect, agent.URL))
	assert.NoError(t, ctx.Err(), "Stream waited for the redirect body to end")
}
