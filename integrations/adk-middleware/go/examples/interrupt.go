package main

import (
	"fmt"

	"google.golang.org/adk/v2/agent"
	"google.golang.org/adk/v2/agent/llmagent"
	"google.golang.org/adk/v2/model"
	"google.golang.org/adk/v2/tool"
	"google.golang.org/adk/v2/tool/functiontool"
)

type meetingArgs struct {
	Topic    string `json:"topic" jsonschema:"Short description of the meeting purpose"`
	Attendee string `json:"attendee,omitempty" jsonschema:"Who the meeting is with, if known"`
}

// scheduleMeeting pauses itself. Its first call asks the user to pick a time.
// ADK calls it again with the answer, and never if the user cancels.
func scheduleMeeting(ctx agent.Context, args meetingArgs) (string, error) {
	confirmation := ctx.ToolConfirmation()
	if confirmation == nil {
		err := ctx.RequestConfirmation("Pick a time for: "+args.Topic, args)
		return "Waiting for the user to pick a time.", err
	}
	// The payload is what the client sent, so check it like any other input.
	choice, _ := confirmation.Payload.(map[string]any)
	label, _ := choice["chosen_label"].(string)
	if label == "" {
		return "User did not pick a time. Meeting NOT scheduled: " + args.Topic, nil
	}
	return fmt.Sprintf("Meeting scheduled for %s: %s", label, args.Topic), nil
}

func newInterrupt(llm model.LLM) (agent.Agent, error) {
	scheduleMeetingTool, err := functiontool.New(functiontool.Config{
		Name:        "schedule_meeting",
		Description: "Ask the user to pick a meeting time, then schedule the meeting.",
	}, scheduleMeeting)
	if err != nil {
		return nil, err
	}
	return llmagent.New(llmagent.Config{
		Name:  "scheduler",
		Model: llm,
		Instruction: `You are a scheduling assistant.

Whenever the user asks you to book a call or schedule a meeting, call the schedule_meeting tool. Pass a short topic and, if known, the attendee.

The tool pauses and shows the user a time picker. Once it resumes, briefly confirm the time, or say that you did not schedule anything because they cancelled. Do not ask for approval yourself.

Only report a meeting as booked when the schedule_meeting result says so.`,
		Tools: []tool.Tool{scheduleMeetingTool},
	})
}
