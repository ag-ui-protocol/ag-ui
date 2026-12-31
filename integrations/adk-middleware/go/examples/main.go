// Command examples serves one ADK agent per AG-UI feature.
//
// It needs a Gemini API key in GOOGLE_API_KEY.
package main

import (
	"context"
	"errors"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"time"

	"google.golang.org/adk/v2/agent"
	"google.golang.org/adk/v2/model"
	"google.golang.org/adk/v2/model/gemini"
	"google.golang.org/adk/v2/runner"
	"google.golang.org/adk/v2/session"
	"google.golang.org/genai"

	aguiadk "github.com/ag-ui-protocol/ag-ui/integrations/adk-middleware/go"
)

// features maps each route to the function that builds its agent.
var features = map[string]func(model.LLM) (agent.Agent, error){
	"agentic_chat":             newAgenticChat,
	"backend_tool_rendering":   newBackendToolRendering,
	"human_in_the_loop":        newHumanInTheLoop,
	"interrupt":                newInterrupt,
	"shared_state":             newSharedState,
	"tool_based_generative_ui": newToolBasedGenerativeUI,
}

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}

func run() error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()

	llm, err := gemini.NewModel(ctx, envOr("ADK_GO_MODEL", "gemini-2.5-flash"), &genai.ClientConfig{})
	if err != nil {
		return err
	}
	handler, err := newHandler(llm)
	if err != nil {
		return err
	}
	server := &http.Server{
		Addr:              net.JoinHostPort(envOr("HOST", "127.0.0.1"), envOr("PORT", "8000")),
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
	}
	go func() {
		<-ctx.Done()
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = server.Shutdown(ctx)
	}()
	log.Printf("serving %d agents on http://%s", len(features), server.Addr)
	if err := server.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

func newHandler(llm model.LLM) (http.Handler, error) {
	mux := http.NewServeMux()
	for name, newAgent := range features {
		root, err := newAgent(llm)
		if err != nil {
			return nil, err
		}
		served, err := aguiadk.New(aguiadk.Config{
			Runner: runner.Config{
				AppName:        name,
				Agent:          root,
				SessionService: session.InMemoryService(),
			},
			// This demo has no sign-in, so everybody is the same user. A real
			// server must take the user from its own authentication.
			UserID: func(*http.Request) (string, error) { return "demo-user", nil },
		})
		if err != nil {
			return nil, err
		}
		mux.Handle("/"+name, served)
	}
	mux.HandleFunc("GET /healthz", func(http.ResponseWriter, *http.Request) {})
	return mux, nil
}

func envOr(name, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}
