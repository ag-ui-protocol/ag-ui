using System.Collections.Concurrent;
using AGUI.Abstractions;
using Anthropic;
using Anthropic.Core;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging;
using Xunit;

namespace AGUI.ClaudeManagedAgents.Tests;

/// <summary>
/// The default Anthropic client and redirects, over real HTTP on two origins.
/// </summary>
public sealed class DefaultClientRedirectTest : IAsyncLifetime
{
    private const string ApiKey = "test-key-not-real";
    private const string RunInput = "made-up run input";

    private static readonly string[] Variables = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"];

    private readonly Dictionary<string, string?> _environment = [];
    private readonly List<WebApplication> _servers = [];

    private sealed record Received(string Method, string Path, string? ApiKey, string Body);

    private sealed record Api(int Port, ConcurrentQueue<Received> Requests);

    public Task InitializeAsync()
    {
        foreach (var name in Variables)
        {
            _environment[name] = Environment.GetEnvironmentVariable(name);
        }

        Environment.SetEnvironmentVariable("ANTHROPIC_API_KEY", ApiKey);
        Environment.SetEnvironmentVariable("ANTHROPIC_AUTH_TOKEN", null);
        return Task.CompletedTask;
    }

    public async Task DisposeAsync()
    {
        foreach (var (name, value) in _environment)
        {
            Environment.SetEnvironmentVariable(name, value);
        }

        foreach (var server in _servers)
        {
            await server.DisposeAsync();
        }
    }

    /// <summary>
    /// Starts a server that answers like the Managed Agents API, for a turn that ends at once.
    /// Requests that <paramref name="redirected"/> picks get a redirect to <paramref name="target"/>.
    /// </summary>
    private async Task<Api> StartAsync(Api? target = null, int status = 307, Func<Received, bool>? redirected = null)
    {
        var builder = WebApplication.CreateSlimBuilder();
        builder.Logging.ClearProviders();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        var server = builder.Build();
        var requests = new ConcurrentQueue<Received>();
        server.Run(async context =>
        {
            using var reader = new StreamReader(context.Request.Body);
            var request = new Received(
                context.Request.Method,
                context.Request.Path,
                context.Request.Headers["x-api-key"],
                await reader.ReadToEndAsync());
            requests.Enqueue(request);
            if (target is not null && redirected!(request))
            {
                // Another host name as well as another port.
                context.Response.StatusCode = status;
                context.Response.Headers.Location =
                    $"http://localhost:{target.Port}{context.Request.Path}{context.Request.QueryString}";
            }
            else if (request.Path.EndsWith("/events/stream", StringComparison.Ordinal))
            {
                context.Response.ContentType = "text/event-stream";
                await context.Response.WriteAsync("event: session.status_idle\ndata: {\"type\":\"session.status_idle\",\"id\":\"idle\",\"stop_reason\":{\"type\":\"end_turn\"}}\n\n");
            }
            else
            {
                context.Response.ContentType = "application/json";
                await context.Response.WriteAsync("{\"id\":\"native\",\"data\":[],\"tools\":[]}");
            }
        });
        _servers.Add(server);
        await server.StartAsync();
        return new Api(new Uri(server.Urls.Single()).Port, requests);
    }

    private static string Origin(Api api) => $"http://127.0.0.1:{api.Port}";

    private static async Task<BaseEvent> RunAsync(ManagedAgentsAgentOptions options)
    {
        options.ManagedAgentId = "a";
        options.EnvironmentId = "e";
        var input = new RunAgentInput
        {
            ThreadId = "t",
            RunId = "r",
            Tools = [],
            Messages = [new AGUIUserMessage { Id = "u", Content = RunInput }],
        };
        BaseEvent? last = null;
        await foreach (var evt in new ManagedAgentsAgent(options).RunAsync(input))
        {
            last = evt;
        }

        return last!;
    }

    /// <summary>The two ways to get a default client.</summary>
    private static ManagedAgentsAgentOptions Defaults(bool viaClient) =>
        viaClient ? new() { Client = new AnthropicManagedAgentsClient() } : new();

    [Theory]
    [InlineData(302, false)]
    [InlineData(307, false)]
    [InlineData(307, true)]
    public async Task ApiKeyDoesNotReachARedirectTarget(int status, bool viaClient)
    {
        var target = await StartAsync();
        var entry = await StartAsync(target, status, _ => true);
        Environment.SetEnvironmentVariable("ANTHROPIC_BASE_URL", Origin(entry));

        var last = await RunAsync(Defaults(viaClient));

        Assert.Empty(target.Requests);

        // Refused at once: the SDK does not retry it.
        Assert.Single(entry.Requests);
        Assert.IsType<RunErrorEvent>(last);
    }

    [Fact]
    public async Task RunInputDoesNotReachARedirectTarget()
    {
        var target = await StartAsync();
        var entry = await StartAsync(
            target,
            redirected: r => r.Method == "POST" && r.Path.EndsWith("/events", StringComparison.Ordinal));
        Environment.SetEnvironmentVariable("ANTHROPIC_BASE_URL", Origin(entry));

        var last = await RunAsync(new());

        // The input was sent to the configured API, and only there.
        Assert.Contains(entry.Requests, r => r.Body.Contains(RunInput, StringComparison.Ordinal));
        Assert.Empty(target.Requests);
        Assert.IsType<RunErrorEvent>(last);
    }

    [Fact]
    public async Task RunThatIsNotRedirectedCompletes()
    {
        var api = await StartAsync();
        Environment.SetEnvironmentVariable("ANTHROPIC_BASE_URL", Origin(api));

        var last = await RunAsync(new());

        Assert.IsType<RunFinishedEvent>(last);
        Assert.All(api.Requests, r => Assert.Equal(ApiKey, r.ApiKey));
        Assert.Contains(api.Requests, r => r.Body.Contains(RunInput, StringComparison.Ordinal));
    }

    [Fact]
    public async Task ClientTheCallerPassesIsUsedAsItIs()
    {
        var target = await StartAsync();
        var entry = await StartAsync(target, redirected: _ => true);
        var client = new AnthropicClient(new ClientOptions { ApiKey = "callers-key", BaseUrl = Origin(entry) });

        var last = await RunAsync(new() { AnthropicClient = client });

        Assert.IsType<RunFinishedEvent>(last);
        Assert.All(target.Requests, r => Assert.Equal("callers-key", r.ApiKey));
        Assert.NotEmpty(target.Requests);
    }
}
