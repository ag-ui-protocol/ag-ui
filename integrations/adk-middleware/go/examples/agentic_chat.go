package main

import (
	"google.golang.org/adk/v2/agent"
	"google.golang.org/adk/v2/agent/llmagent"
	"google.golang.org/adk/v2/model"
	"google.golang.org/adk/v2/tool"

	aguiadk "github.com/ag-ui-protocol/ag-ui/integrations/adk-middleware/go"
)

// newAgenticChat builds a chat agent that can also call the tools the frontend
// declares, such as one that changes the page background.
func newAgenticChat(llm model.LLM) (agent.Agent, error) {
	return llmagent.New(llmagent.Config{
		Name:  "assistant",
		Model: llm,
		Instruction: `You are a helpful assistant. Help users by answering their questions and assisting with their needs.
- If the user greets you without a request, reply with "Hello" and ask "how can I assist you?"
- If the user makes a statement, say something conversational about its topic.
- If the user asks something you can answer from the conversation, answer it.`,
		Toolsets: []tool.Toolset{aguiadk.ClientToolset()},
	})
}
