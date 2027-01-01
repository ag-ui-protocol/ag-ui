package main

import (
	"google.golang.org/adk/v2/agent"
	"google.golang.org/adk/v2/agent/llmagent"
	"google.golang.org/adk/v2/model"
	"google.golang.org/adk/v2/tool"
	"google.golang.org/adk/v2/tool/functiontool"

	aguiadk "github.com/ag-ui-protocol/ag-ui/integrations/adk-middleware/go"
)

type weatherArgs struct {
	Location string `json:"location" jsonschema:"City name in English"`
}

type weather struct {
	Location    string  `json:"location"`
	Temperature float64 `json:"temperature"`
	FeelsLike   float64 `json:"feelsLike"`
	Humidity    float64 `json:"humidity"`
	WindSpeed   float64 `json:"windSpeed"`
	Conditions  string  `json:"conditions"`
}

// getWeather runs on the server. It returns sample data, so that the demo needs
// no weather service. The frontend renders the result as a card.
func getWeather(_ agent.Context, args weatherArgs) (weather, error) {
	return weather{
		Location:    args.Location,
		Temperature: 21,
		FeelsLike:   20,
		Humidity:    65,
		WindSpeed:   12,
		Conditions:  "Mainly clear",
	}, nil
}

func newBackendToolRendering(llm model.LLM) (agent.Agent, error) {
	getWeatherTool, err := functiontool.New(functiontool.Config{
		Name:        "get_weather",
		Description: "Get the current weather for a location.",
	}, getWeather)
	if err != nil {
		return nil, err
	}
	return llmagent.New(llmagent.Config{
		Name:  "assistant",
		Model: llm,
		Instruction: `You are a helpful weather assistant that provides accurate weather information.
- Always ask for a location if none is provided.
- Use the get_weather tool to fetch current weather data.
- Keep responses concise but informative.`,
		Tools:    []tool.Tool{getWeatherTool},
		Toolsets: []tool.Toolset{aguiadk.ClientToolset()},
	})
}
