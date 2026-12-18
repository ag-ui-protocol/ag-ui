using System.Text.Json;
using System.Text.Json.Serialization.Metadata;
using AGUI.Abstractions;
using Microsoft.Extensions.AI;
using Xunit;

namespace AGUI.Server.UnitTests;

public sealed class RunAgentInputExtensionsTest
{
    [Theory]
    [InlineData("a", "b", "a")]
    [InlineData("a", "b", "b")]
    [InlineData(null, "b", null)]
    [InlineData("a", null, "a")]
    [InlineData("", null, "")]
    public void ToChatRequestContext_ForeignReasoning_StaysOnOriginalInputBetweenParallelCalls(
        string? firstOwner, string? reasoningOwner, string? secondOwner)
    {
        static AGUIAssistantMessage Call(string id, string? owner) => new()
        {
            Id = id, SubagentRunId = owner,
            ToolCalls = [new AGUIToolCall { Id = id, Function = new AGUIToolCallFunction { Name = "search" } }]
        };

        var input = new RunAgentInput
        {
            Messages =
            [
                Call("tc1", firstOwner),
                new AGUIReasoningMessage
                {
                    Id = "r1", SubagentRunId = reasoningOwner, Content = "Other invocation", EncryptedValue = "opaque"
                },
                Call("tc2", secondOwner),
                new AGUIToolMessage { Id = "t1", ToolCallId = "tc1", Content = "one" },
                new AGUIToolMessage { Id = "t2", ToolCallId = "tc2", Content = "two" }
            ]
        };

        var context = input.ToChatRequestContext(AGUIJsonSerializerContext.Default.Options);

        Assert.Equal([ChatRole.Assistant, ChatRole.Tool, ChatRole.Tool], context.Messages.Select(m => m.Role));
        var assistant = context.Messages[0];
        Assert.Equal(firstOwner, assistant.AdditionalProperties?["agui.subagentRunId"]);
        Assert.Collection(assistant.Contents,
            first => Assert.Equal("tc1", Assert.IsType<FunctionCallContent>(first).CallId),
            last => Assert.Equal("tc2", Assert.IsType<FunctionCallContent>(last).CallId));
        Assert.True(context.ChatOptions.TryGetRunAgentInput(out var original));
        var reasoning = Assert.IsType<AGUIReasoningMessage>(original.Messages[1]);
        Assert.Equal("r1", reasoning.Id);
        Assert.Equal(reasoningOwner, reasoning.SubagentRunId);
        Assert.Equal("opaque", reasoning.EncryptedValue);
    }

    [Fact]
    public void ToChatRequestContext_MixedToolContinuation_PreservesAssistantMetadataAndReasoning()
    {
        using var parameters = JsonDocument.Parse("""{"type":"object","properties":{}}""");
        var input = new RunAgentInput
        {
            Tools = [new AGUITool { Name = "ui", Parameters = parameters.RootElement }],
            Messages =
            [
                new AGUIReasoningMessage
                {
                    Id = "r1", SubagentRunId = "s1", Content = "Plan", EncryptedValue = "opaque"
                },
                new AGUIAssistantMessage
                {
                    Id = "a1", SubagentRunId = "s1",
                    ToolCalls =
                    [
                        new AGUIToolCall { Id = "tc1", Function = new AGUIToolCallFunction { Name = "ui" } },
                        new AGUIToolCall { Id = "tc2", Function = new AGUIToolCallFunction { Name = "server" } }
                    ]
                },
                new AGUIToolMessage { Id = "t1", ToolCallId = "tc1", Content = "done" }
            ]
        };

        var context = input.ToChatRequestContext(AIJsonUtilities.DefaultOptions);

        var assistant = Assert.Single(context.Messages, m => m.Role == ChatRole.Assistant);
        Assert.Equal("a1", assistant.MessageId);
        Assert.Equal("s1", assistant.AdditionalProperties?["agui.subagentRunId"]);
        Assert.Collection(assistant.Contents,
            first => Assert.Equal("opaque", Assert.IsType<TextReasoningContent>(first).ProtectedData),
            second => Assert.Equal("tc1", Assert.IsType<FunctionCallContent>(second).CallId),
            last =>
            {
                var request = Assert.IsType<ToolApprovalRequestContent>(last);
                Assert.Equal("tc2", Assert.IsType<FunctionCallContent>(request.ToolCall).CallId);
            });
    }

    [Fact]
    public void TryGetRunAgentState_NoInput_ReturnsFalse()
    {
        var options = new ChatOptions();

        Assert.False(options.TryGetRunAgentState(RunAgentStateJsonSerializerContext.Default.DocumentState, out var state));
        Assert.Null(state);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("null")]
    public void TryGetRunAgentState_NoState_ReturnsFalse(string? json)
    {
        var options = CreateOptions(json);

        Assert.False(options.TryGetRunAgentState(RunAgentStateJsonSerializerContext.Default.DocumentState, out var state));
        Assert.Null(state);
    }

    [Fact]
    public void TryGetRunAgentState_UndefinedState_ReturnsFalse()
    {
        var input = new RunAgentInput { State = default(JsonElement) };
        var options = input.ToChatRequestContext(AGUIJsonSerializerContext.Default.Options).ChatOptions;

        Assert.False(options.TryGetRunAgentState(RunAgentStateJsonSerializerContext.Default.DocumentState, out var state));
        Assert.Null(state);
    }

    [Fact]
    public void TryGetRunAgentState_Object_UsesProvidedMetadataAndDoesNotMutateInput()
    {
        var options = CreateOptions("""{"document_title":"Draft","revision":2}""");

        Assert.True(options.TryGetRunAgentState(RunAgentStateJsonSerializerContext.Default.DocumentState, out var state));
        Assert.NotNull(state);
        Assert.Equal("Draft", state.DocumentTitle);
        Assert.Equal(2, state.Revision);

        state.DocumentTitle = "Changed";
        Assert.True(options.TryGetRunAgentInput(out var input));
        Assert.Equal("Draft", input.State!.Value.GetProperty("document_title").GetString());
        Assert.Equal(2, input.State.Value.GetProperty("revision").GetInt32());
    }

    [Fact]
    public void TryGetRunAgentState_CustomConverter_ReturningNullStillReportsSuppliedState()
    {
        var options = CreateOptions("{}");
        var serializerOptions = new JsonSerializerOptions();
        serializerOptions.Converters.Add(new NullDocumentStateConverter());
        var context = new RunAgentStateJsonSerializerContext(serializerOptions);

        Assert.True(options.TryGetRunAgentState(context.DocumentState, out var state));
        Assert.Null(state);
    }

    [Fact]
    public void TryGetRunAgentState_EmptyObject_ReturnsTrue()
    {
        var options = CreateOptions("{}");

        Assert.True(options.TryGetRunAgentState(RunAgentStateJsonSerializerContext.Default.DocumentState, out var state));
        Assert.NotNull(state);
        Assert.Equal(string.Empty, state.DocumentTitle);
        Assert.Equal(0, state.Revision);
    }

    [Theory]
    [InlineData("0", 0)]
    [InlineData("42", 42)]
    public void TryGetRunAgentState_ValueType_ReturnsTrue(string json, int expected)
    {
        var options = CreateOptions(json);

        Assert.True(options.TryGetRunAgentState(RunAgentStateJsonSerializerContext.Default.Int32, out var state));
        Assert.Equal(expected, state);
    }

    [Fact]
    public void TryGetRunAgentState_MissingValueType_ReturnsFalseWithDefault()
    {
        var options = CreateOptions(null);

        Assert.False(options.TryGetRunAgentState(RunAgentStateJsonSerializerContext.Default.Int32, out var state));
        Assert.Equal(0, state);
    }

    [Fact]
    public void TryGetRunAgentState_Array_ReturnsTypedArray()
    {
        var options = CreateOptions("[1,2]");

        Assert.True(options.TryGetRunAgentState(RunAgentStateJsonSerializerContext.Default.Int32Array, out var state));
        Assert.Equal(new[] { 1, 2 }, state);
    }

    [Theory]
    [InlineData("[]")]
    [InlineData("42")]
    [InlineData("{\"revision\":\"invalid\"}")]
    public void TryGetRunAgentState_IncompatibleState_ThrowsJsonException(string json)
    {
        var options = CreateOptions(json);

        Assert.Throws<JsonException>(() => options.TryGetRunAgentState(RunAgentStateJsonSerializerContext.Default.DocumentState, out _));
    }

    [Fact]
    public void TryGetRunAgentState_NullOptions_ThrowsArgumentNullException()
    {
        Assert.Throws<ArgumentNullException>("options", () =>
            ((ChatOptions)null!).TryGetRunAgentState(RunAgentStateJsonSerializerContext.Default.DocumentState, out _));
    }

    [Fact]
    public void TryGetRunAgentState_NullMetadata_ThrowsEvenWithoutState()
    {
        Assert.Throws<ArgumentNullException>("jsonTypeInfo", () =>
            new ChatOptions().TryGetRunAgentState((JsonTypeInfo<DocumentState>)null!, out _));
    }

    private static ChatOptions CreateOptions(string? json)
    {
        using var document = json is null ? null : JsonDocument.Parse(json);
        var input = new RunAgentInput { State = document?.RootElement.Clone() };
        return input.ToChatRequestContext(AGUIJsonSerializerContext.Default.Options).ChatOptions;
    }
}
