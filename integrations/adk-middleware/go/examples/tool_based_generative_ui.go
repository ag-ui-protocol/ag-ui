package main

import (
	"google.golang.org/adk/v2/agent"
	"google.golang.org/adk/v2/agent/llmagent"
	"google.golang.org/adk/v2/model"
	"google.golang.org/adk/v2/tool"

	aguiadk "github.com/ag-ui-protocol/ag-ui/integrations/adk-middleware/go"
)

// newToolBasedGenerativeUI builds a haiku writer. The frontend declares
// generate_haiku and renders its arguments as a card.
func newToolBasedGenerativeUI(llm model.LLM) (agent.Agent, error) {
	return llmagent.New(llmagent.Config{
		Name:  "haiku_writer",
		Model: llm,
		Instruction: `You are an expert haiku generator that creates Japanese haiku and their English translations.

- Write a traditional 5-7-5 haiku in Japanese and an accurate, poetic English translation.
- Always use the generate_haiku tool. Pick its image from the names the tool lists.
- After the tool completes, reply briefly without repeating the haiku or naming the image.`,
		Toolsets: []tool.Toolset{aguiadk.ClientToolset()},
	})
}
