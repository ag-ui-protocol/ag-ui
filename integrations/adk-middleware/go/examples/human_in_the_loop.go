package main

import (
	"google.golang.org/adk/v2/agent"
	"google.golang.org/adk/v2/agent/llmagent"
	"google.golang.org/adk/v2/model"
	"google.golang.org/adk/v2/tool"

	aguiadk "github.com/ag-ui-protocol/ag-ui/integrations/adk-middleware/go"
)

// newHumanInTheLoop builds a planner whose plan the user reviews. The frontend
// declares generate_task_steps: it shows the steps, lets the user switch some
// off, and sends the result back as a tool message, which resumes the agent.
func newHumanInTheLoop(llm model.LLM) (agent.Agent, error) {
	return llmagent.New(llmagent.Config{
		Name:  "planner",
		Model: llm,
		Instruction: `You are a human-in-the-loop task planning assistant that breaks down tasks into steps the user approves.

When the user requests a task:
1. Call generate_task_steps with the number of steps the user asks for, or 10. Do not call it for greetings.
2. Write each step in the imperative, in 2 to 4 words, and set its status to "enabled".
3. The user may change the steps. A step that comes back "disabled" is no longer part of the plan.
4. If the user accepts the plan, do not repeat it. Say what you do for each enabled step, one per line, ending in an ellipsis.
5. If the user rejects the plan, ask what they would like to do differently. Do not call the tool again until they have answered.`,
		Toolsets: []tool.Toolset{aguiadk.ClientToolset()},
	})
}
