package com.agui.community.client;

import static org.junit.jupiter.api.Assertions.*;

import com.agui.community.core.agent.RunAgentInput;
import com.agui.community.core.event.Event;
import com.agui.community.core.event.RunErrorEvent;
import com.agui.community.core.serialization.Serializer;
import com.agui.community.spring.server.core.JacksonSerializer;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicReference;
import java.util.stream.Stream;
import org.junit.jupiter.api.DynamicTest;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestFactory;

/** Shared between the standalone SDK tests and the Spring reactor's actual adapter. */
class ConformanceTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final Serializer WIRE = new JacksonSerializer();
    private static final HttpClient HTTP = HttpClient.newHttpClient();

    private static Path streamsDirectory() throws Exception {
        Path root = Path.of(ConformanceTest.class.getProtectionDomain().getCodeSource().getLocation().toURI());
        while (root != null && !Files.exists(root.resolve("spec/1.0/schema.json"))) root = root.getParent();
        assertNotNull(root, "Cannot find spec/1.0");
        return root.resolve("spec/1.0/conformance/streams");
    }

    @Test
    void reopeningAToolCallAppendsArguments() throws Exception {
        // 1.0 events/tool-calls: further arguments append when a closed call reopens.
        ArrayNode events = (ArrayNode) JSON.readTree("""
                [
                  {"type":"TOOL_CALL_START","toolCallId":"c","toolCallName":"f","parentMessageId":"m"},
                  {"type":"TOOL_CALL_ARGS","toolCallId":"c","delta":"["},
                  {"type":"TOOL_CALL_END","toolCallId":"c"},
                  {"type":"TOOL_CALL_START","toolCallId":"c","toolCallName":"f","parentMessageId":"m"},
                  {"type":"TOOL_CALL_ARGS","toolCallId":"c","delta":"]"},
                  {"type":"TOOL_CALL_END","toolCallId":"c"}
                ]
                """);
        var messages = new ConformanceReducer(JSON.createObjectNode(), events).messages();
        assertEquals(1, messages.size());
        assertEquals(1, messages.at("/0/toolCalls").size());
        assertEquals("[]", messages.at("/0/toolCalls/0/function/arguments").asText());
    }

    @TestFactory
    Stream<DynamicTest> rejectsWrongExpectations() throws Exception {
        // 1.0 basic/patterns/streaming and events/state. Event names alone cannot
        // distinguish correct delivery from dropped content or a wrong snapshot.
        JsonNode quiet = JSON.readTree(streamsDirectory().resolve("conformant-run-is-quiet.json").toFile());
        return Stream.of("messages", "messageCount", "messageAbsentPaths", "state").map(key ->
                DynamicTest.dynamicTest("checks " + key, () -> {
                    JsonNode fixture = quiet.deepCopy();
                    var expected = fixture.withObject("/expect");
                    switch (key) {
                        case "messages" -> expected.putArray(key).addObject().put("content", "wrong");
                        case "messageCount" -> expected.put(key, 0);
                        case "messageAbsentPaths" -> expected.putArray(key).add("0.content");
                        case "state" -> expected.putObject(key).put("answered", false);
                    }
                    assertThrows(AssertionError.class, () -> replay(fixture));
                }));
    }

    @TestFactory
    Stream<DynamicTest> streams() throws Exception {
        Path dir = streamsDirectory();
        var paths = Files.readAllLines(dir.resolve("MANIFEST.txt")).stream()
                .filter(line -> line.endsWith(".json")).toList();
        assertFalse(paths.isEmpty());
        return paths.stream().map(file -> DynamicTest.dynamicTest(file,
                () -> replay(JSON.readTree(dir.resolve(file).toFile()))));
    }

    private void replay(JsonNode fixture) throws Exception {
        JsonNode frames = fixture.get("stream");
        ObjectNode expected = fixture.withObject("/expect").deepCopy();
        if (fixture.at("/expectOverrides/java") instanceof ObjectNode overrides) expected.setAll(overrides);
        ObjectNode input = JSON.createObjectNode();
        input.put("threadId", frames.get(0).path("threadId").asText("thread"));
        input.put("runId", frames.get(0).path("runId").asText("run"));
        input.putArray("messages");
        if (fixture.get("input") instanceof ObjectNode fields) input.setAll(fields);

        StringBuilder body = new StringBuilder();
        frames.forEach(frame -> body.append("data: ").append(frame).append("\n\n"));
        byte[] response = body.toString().getBytes(StandardCharsets.UTF_8);
        AtomicReference<JsonNode> request = new AtomicReference<>();
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> {
            try (exchange) {
                request.set(JSON.readTree(exchange.getRequestBody()));
                exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
                exchange.sendResponseHeaders(200, response.length);
                exchange.getResponseBody().write(response);
            }
        });
        server.start();
        try {
            var uri = URI.create("http://127.0.0.1:" + server.getAddress().getPort());
            var agent = new HttpAgent(uri, WIRE, HTTP, ForkJoinPool.commonPool(), Duration.ofSeconds(5));
            List<Event> events = new ArrayList<>();
            CompletableFuture<Throwable> done = new CompletableFuture<>();
            agent.run(WIRE.deserialize(input.toString(), RunAgentInput.class)).subscribe(new Flow.Subscriber<>() {
                public void onSubscribe(Flow.Subscription s) { s.request(Long.MAX_VALUE); }
                public void onNext(Event event) { events.add(event); }
                public void onError(Throwable error) { done.complete(error); }
                public void onComplete() { done.complete(null); }
            });
            Throwable failure = done.get(10, TimeUnit.SECONDS);
            String name = fixture.get("name").asText();
            assertEquals(expected.get("outcome").asText(), failure == null ? "completed" : "failed",
                    name + ": " + failure);
            String error = expected.path("errorContains").asText("");
            if (!error.isEmpty()) {
                assertNotNull(failure);
                assertTrue(failure.getMessage().contains(error), name + ": " + failure);
            }
            if (expected.has("runError")) {
                JsonNode runError = expected.get("runError");
                assertTrue(events.stream().anyMatch(e -> e instanceof RunErrorEvent r &&
                        (runError.asBoolean(false) || r.message().contains(runError.asText()))), name);
            }
            var types = events.stream().map(event -> event.type().value()).toList();
            if (expected.has("eventTypes")) assertEquals(expected.get("eventTypes"), JSON.valueToTree(types), name);
            for (var type : expected.path("eventTypesAbsent")) assertFalse(types.contains(type.asText()), name);
            ArrayNode delivered = JSON.createArrayNode();
            for (var event : events) delivered.add(JSON.readTree(WIRE.serialize(event)));
            expected.path("eventPaths").fields().forEachRemaining(entry ->
                    assertEquals(entry.getValue(), at(delivered, entry.getKey()), name + " " + entry.getKey()));
            for (var path : expected.path("eventAbsentPaths")) assertTrue(at(delivered, path.asText()).isMissingNode(), name);
            var reduced = new ConformanceReducer(input, delivered);
            var messages = reduced.messages();
            if (expected.has("messageCount")) assertEquals(expected.get("messageCount").intValue(), messages.size(), name);
            if (expected.has("messages")) subset(expected.get("messages"), messages);
            for (var path : expected.path("messageAbsentPaths")) {
                assertTrue(at(messages, path.asText()).isMissingNode(), name + " " + path);
            }
            if (expected.has("state")) subset(expected.get("state"), reduced.state());
            assertNotNull(request.get());
            if (expected.has("request")) subset(expected.get("request"), request.get());
            for (var path : expected.path("requestAbsentPaths")) assertTrue(at(request.get(), path.asText()).isMissingNode(), name);
        } finally {
            server.stop(0);
        }
    }

    private static JsonNode at(JsonNode root, String dotted) {
        return root.at("/" + dotted.replace('.', '/'));
    }

    private static void subset(JsonNode expected, JsonNode actual) {
        if (expected.isObject()) {
            assertTrue(actual.isObject());
            expected.fields().forEachRemaining(entry -> subset(entry.getValue(), actual.path(entry.getKey())));
        } else if (expected.isArray()) {
            assertTrue(actual.isArray());
            assertEquals(expected.size(), actual.size());
            for (int i = 0; i < expected.size(); i++) subset(expected.get(i), actual.get(i));
        } else {
            assertEquals(expected, actual);
        }
    }
}
