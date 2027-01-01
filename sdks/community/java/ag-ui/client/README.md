# ag-ui · client

Client implementation for the [AG-UI protocol](https://docs.ag-ui.com).

This module lets you talk to a remote AG-UI endpoint as an
[`Agent`](../core/src/main/java/com/agui/community/core/agent/Agent.java). It is
built only on the JDK's `HttpClient` and an injected `Serializer`, so it stays
agnostic to the concrete JSON library you use.

## What's inside

| Type | Purpose |
|------|---------|
| [`HttpAgent`](src/main/java/com/agui/community/client/HttpAgent.java) | An `Agent` that serializes a `RunAgentInput` to JSON, POSTs it to a remote endpoint, and decodes the Server-Sent Events response into a `Flow.Publisher<Event>`. |
| [`SseEventParser`](src/main/java/com/agui/community/client/SseEventParser.java) | Parses a Server-Sent Events byte/line stream into AG-UI events. |
| [`HttpAgentException`](src/main/java/com/agui/community/client/HttpAgentException.java) | Raised (via `onError`) when a request fails or returns an error status. |

## Protocol 1.0

`HttpAgent` checks outgoing requests, strips activity messages and declares
the client version. Incoming events pass through strict field checks, chunk
expansion and ordering checks. Unknown types are dropped. Open metadata and
JSON Patch fields survive. Malformed known fields and truncation fail the
subscription. Handle producer `RunErrorEvent` and `CancelledOutcome` in
`onNext`. A connection may carry another run after a terminal event.

Run `mvn -B verify` from the SDK root to replay the shared 1.0 SSE streams.
The tests use the Spring Jackson adapter at test scope. To check a different
serializer, subclass `SerializerContractTest` and override `serializer()`.
Applications own message history, state reduction and any legacy translation.

## Usage

```java
import com.agui.community.client.HttpAgent;
import com.agui.community.core.agent.Agent;
import com.agui.community.core.agent.RunAgentInput;
import com.agui.community.core.event.Event;

import java.net.URI;
import java.util.concurrent.Flow;

Serializer serializer = /* your Serializer implementation */;

Agent agent = new HttpAgent(URI.create("https://example.com/agent"), serializer);

RunAgentInput input = /* messages, tools, context, state */;

agent.run(input).subscribe(new Flow.Subscriber<>() {
    @Override public void onSubscribe(Flow.Subscription s) { s.request(Long.MAX_VALUE); }
    @Override public void onNext(Event event)              { System.out.println(event); }
    @Override public void onError(Throwable t)             { t.printStackTrace(); }
    @Override public void onComplete()                     { System.out.println("done"); }
});
```

Each subscription triggers a fresh run: the request is sent on subscribe, events
are emitted in order, and the publisher completes when the stream ends.

### Customizing the transport

The default constructor uses `HttpClient.newHttpClient()`, a cached thread pool
(`Executors.newCachedThreadPool()`), and a 5-minute request timeout. Consuming
the SSE response is a long-lived blocking operation, so a cached pool is used to
avoid starving a shared bounded pool. Use the full constructor to control the
`HttpClient`, the `Executor` on which the response stream is consumed, and the
per-request timeout:

```java
Agent agent = new HttpAgent(
        URI.create("https://example.com/agent"),
        serializer,
        myHttpClient,
        myExecutor,
        Duration.ofSeconds(30));
```

## Dependency

```xml
<dependency>
    <groupId>com.ag-ui.community</groupId>
    <artifactId>java-client</artifactId>
    <version>${ag-ui.version}</version>
</dependency>
```

Pulls in [`core`](../core) transitively. See the [root README](../README.md)
for the project overview.
