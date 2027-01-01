// Package aguiadk serves agents built with the Agent Development Kit for Go
// (google.golang.org/adk/v2) over the AG-UI protocol.
//
// [New] wraps a [runner.Config] in an [Agent], which is an [http.Handler] that
// accepts a RunAgentInput and streams AG-UI events back. Add [ClientToolset] to
// an LLM agent to give it the tools the frontend declares.
package aguiadk
