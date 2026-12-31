# AG-UI adapter for ADK Go

Serve agents built with Google's [Agent Development Kit for Go](https://github.com/google/adk-go) over the AG-UI protocol.

This package runs an ADK `Runner` in-process and translates its events. Any AG-UI client can talk to it. It needs Go 1.26 and ADK Go v2.

## Quickstart

```bash
go get github.com/ag-ui-protocol/ag-ui/integrations/adk-middleware/go
```

```go
package main

import (
	"context"
	"log"
	"net/http"

	"google.golang.org/adk/v2/agent/llmagent"
	"google.golang.org/adk/v2/model/gemini"
	"google.golang.org/adk/v2/runner"
	"google.golang.org/adk/v2/session"
	"google.golang.org/adk/v2/tool"
	"google.golang.org/genai"

	aguiadk "github.com/ag-ui-protocol/ag-ui/integrations/adk-middleware/go"
)

func main() {
	// Reads the API key from GOOGLE_API_KEY.
	model, err := gemini.NewModel(context.Background(), "gemini-2.5-flash", &genai.ClientConfig{})
	if err != nil {
		log.Fatal(err)
	}
	assistant, err := llmagent.New(llmagent.Config{
		Name:        "assistant",
		Model:       model,
		Instruction: "Be helpful.",
		// Gives the agent the tools that the frontend declares.
		Toolsets: []tool.Toolset{aguiadk.ClientToolset()},
	})
	if err != nil {
		log.Fatal(err)
	}
	handler, err := aguiadk.New(aguiadk.Config{
		Runner: runner.Config{
			AppName:        "assistant_app",
			Agent:          assistant,
			SessionService: session.InMemoryService(),
		},
		// Return the signed-in user. See "Users and sessions" below.
		UserID: func(r *http.Request) (string, error) { return "user-123", nil },
	})
	if err != nil {
		log.Fatal(err)
	}
	http.Handle("/agent", handler)
	log.Fatal(http.ListenAndServe("localhost:8000", nil))
}
```

On the frontend, connect with `HttpAgent` from `@ag-ui/client`:

```ts
import { HttpAgent } from "@ag-ui/client";

const agent = new HttpAgent({ url: "http://localhost:8000/agent" });
```

[`examples/`](./examples) has a server with one agent per feature.

## How it works

### Users and sessions

An AG-UI thread is an ADK session with the same ID. ADK keeps sessions per user, so `Config.UserID` decides which threads a request can reach. Take the user from your own authentication, never from the request body.

Clients send the whole conversation on every run. The adapter stores only the messages the session has not seen, and the session stays the source of truth. If the session is gone, for example after a restart with in-memory sessions, the conversation is restored from the client's copy.

A thread runs one request at a time. A second one gets `RUN_ERROR` with the code `THREAD_BUSY`. The check is per process, so route a thread to one replica if you run several.

### Frontend tools

Add `ClientToolset()` to each agent that may call the frontend's tools. A call ends the run, the client executes the tool, and its tool message continues the conversation. A `ToolMessage` with `error` set reaches the model as a failure.

The agent waits until every call has a result. Until then, a new user message gets `RUN_ERROR` with the code `PENDING_TOOL_CALLS` and is not stored. If the user moves on without answering, send a tool message with `error` set for the open calls, together with the new message.

### Tool approvals

A tool that needs a confirmation ends the run with an `interrupt` outcome. This covers `RequireConfirmation` in `functiontool.Config` and `ctx.RequestConfirmation` in the tool itself. Resume with a decision for every open interrupt:

```json
{ "resume": [{ "interruptId": "...", "status": "resolved", "payload": { "confirmed": true } }] }
```

`{"confirmed": false}`, `{"cancelled": true}` and the status `cancelled` all refuse the call, and ADK does not run the tool.

A tool can ask for more than a yes or no by requesting its confirmation with a payload. The client then answers with its own payload, which the tool reads from `ctx.ToolConfirmation().Payload`. It is user input, so check it.

### State

The client's `state` object becomes ADK session state, and changes by the agent go back as `STATE_DELTA`. Keys with the `app:`, `user:` and `temp:` prefixes stay on the server: clients cannot see or set them.

### Context and forwarded properties

`InputFromContext(ctx)` returns the run's `RunAgentInput` in tools, callbacks and instruction providers. The adapter does not add context entries to the prompt by itself.

### Errors

Problems with the input are reported in `RUN_ERROR` with a code and a message. A failure inside ADK, the model or a tool is reported as `AGENT_ERROR` with a generic message, and `Config.Logger` gets the cause.

## Not supported yet

- ADK credential requests (OAuth) and workflow input requests. They end the run with the code `UNSUPPORTED_REQUEST`.
- Sub-agent events. Sub-agents work, and their messages carry the agent's name.
- `system` and `developer` messages. Put instructions on the ADK agent.
- Running again without a new message, for example to regenerate an answer.
- A2UI and live audio.

## Development

```bash
go test -race ./...
```
