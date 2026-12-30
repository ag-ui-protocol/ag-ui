using System.Text.Json;
using AGUI.Abstractions;
using Microsoft.Extensions.AI;
using Xunit;

namespace AGUI.Server.UnitTests;

/// <summary>
/// Regression coverage for ag-ui#3625: on a continuation turn a client tool that already produced a
/// result is re-declared as a cached-result proxy. The proxy must keep advertising the client's
/// declared name, description and parameter schema, otherwise the tool list the model sees changes
/// between runs and every provider prompt cache misses from the first client tool result onwards.
/// </summary>
public sealed class ContinuationClientToolDeclarationTest
{
    private const string ThreadId = "thread-1";
    private const string RunId = "run-2";
    private const string WeatherTool = "get_weather";
    private const string TimeTool = "get_time";

    private static readonly JsonElement WeatherParameters = JsonDocument.Parse(
        """
        {
          "type": "object",
          "properties": {
            "city": { "type": "string", "description": "City to look up" }
          },
          "required": ["city"]
        }
        """).RootElement.Clone();

    private static readonly JsonElement TimeParameters = JsonDocument.Parse(
        """
        {
          "type": "object",
          "properties": {
            "timeZone": { "type": "string" }
          }
        }
        """).RootElement.Clone();

    [Fact]
    public void Continuation_AnsweredClientTool_KeepsDeclaredParameterSchema()
    {
        var tool = ContinuationTool(WeatherTool);

        Assert.True(
            JsonElement.DeepEquals(WeatherParameters, tool.JsonSchema),
            $"Expected the declared parameter schema, got {tool.JsonSchema.GetRawText()}.");
    }

    [Fact]
    public void Continuation_AnsweredClientTool_KeepsDeclaredDescription()
    {
        var tool = ContinuationTool(WeatherTool);

        Assert.Equal("Gets the current weather for a city", tool.Description);
    }

    /// <summary>
    /// The sibling branch of the same loop: a declared client tool with no result yet is passed
    /// through unchanged, so its definition is the control for the answered-tool regression.
    /// </summary>
    [Fact]
    public void Continuation_NotYetCalledClientTool_KeepsDeclaredDefinition()
    {
        var tool = ContinuationTool(TimeTool);

        Assert.Equal("Gets the current time", tool.Description);
        Assert.True(
            JsonElement.DeepEquals(TimeParameters, tool.JsonSchema),
            $"Expected the declared parameter schema, got {tool.JsonSchema.GetRawText()}.");
    }

    /// <summary>
    /// The answered call must still resolve server-side: the proxy returns the result the client
    /// already produced for it. This behaviour predates the fix and must survive it.
    /// </summary>
    [Fact]
    public async Task Continuation_AnsweredClientTool_ProxyStillReturnsCachedResultAsync()
    {
        var context = ContinuationInput().ToChatRequestContext(AGUIJsonSerializerContext.Default.Options);

        var proxy = Assert.Single(
            context.ChatOptions.Tools!.OfType<AIFunction>(),
            tool => tool.Name == WeatherTool);

        var result = await proxy.InvokeAsync(new AIFunctionArguments());

        Assert.Equal("22C, sunny", result?.ToString());
    }

    private static AIFunctionDeclaration ContinuationTool(string name)
    {
        var context = ContinuationInput().ToChatRequestContext(AGUIJsonSerializerContext.Default.Options);

        var tool = Assert.Single(
            context.ChatOptions.Tools!.OfType<AIFunctionDeclaration>(),
            candidate => candidate.Name == name);
        Assert.Equal(name, tool.Name);
        return tool;
    }

    private static RunAgentInput ContinuationInput() =>
        new()
        {
            ThreadId = ThreadId,
            RunId = RunId,
            Tools =
            [
                new AGUITool
                {
                    Name = WeatherTool,
                    Description = "Gets the current weather for a city",
                    Parameters = WeatherParameters,
                },
                new AGUITool
                {
                    Name = TimeTool,
                    Description = "Gets the current time",
                    Parameters = TimeParameters,
                },
            ],
            Messages =
            [
                new AGUIUserMessage { Id = "user-1", Content = "What's the weather in Amsterdam?" },
                new AGUIAssistantMessage
                {
                    Id = "assistant-1",
                    ToolCalls =
                    [
                        new AGUIToolCall
                        {
                            Id = "call-1",
                            Function = new AGUIToolCallFunction
                            {
                                Name = WeatherTool,
                                Arguments = """{"city":"Amsterdam"}""",
                            },
                        },
                    ],
                },
                new AGUIToolMessage { Id = "tool-1", ToolCallId = "call-1", Content = "22C, sunny" },
            ],
        };
}
