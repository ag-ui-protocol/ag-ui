package main

import (
	"context"
	"io"
	"iter"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"google.golang.org/adk/v2/model"
	"google.golang.org/genai"
)

type stubModel struct{}

func (stubModel) Name() string                     { return "stub" }
func (stubModel) Capabilities() model.Capabilities { return model.Capabilities{} }
func (stubModel) GenerateContent(context.Context, *model.LLMRequest, bool) iter.Seq2[*model.LLMResponse, error] {
	return func(yield func(*model.LLMResponse, error) bool) {
		yield(&model.LLMResponse{Content: genai.NewContentFromText("Hello", genai.RoleModel), TurnComplete: true}, nil)
	}
}

func TestEveryFeatureAnswers(t *testing.T) {
	handler, err := newHandler(stubModel{})
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(handler)
	defer server.Close()
	for name := range features {
		t.Run(name, func(t *testing.T) {
			response, err := http.Post(server.URL+"/"+name, "application/json", strings.NewReader(
				`{"threadId":"t","runId":"r","messages":[{"id":"1","role":"user","content":"Hi"}]}`))
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = response.Body.Close() }()
			body, err := io.ReadAll(response.Body)
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(string(body), `"delta":"Hello"`) || !strings.Contains(string(body), "RUN_FINISHED") {
				t.Errorf("status %s, body:\n%s", response.Status, body)
			}
		})
	}
}
