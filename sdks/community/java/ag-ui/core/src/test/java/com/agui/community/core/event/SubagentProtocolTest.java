package com.agui.community.core.event;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;

import com.agui.community.core.serialization.Serializer;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.stream.Stream;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.Arguments;
import org.junit.jupiter.params.provider.MethodSource;

/** Protocol fixtures exercise the Serializer seam without a runtime JSON dependency. */
class SubagentProtocolTest {

    private static final ObjectMapper JSON = new ObjectMapper();

    static Stream<Arguments> protocolFrames() throws IOException {
        try (InputStream input = SubagentProtocolTest.class.getResourceAsStream("/subagent-events.json")) {
            assertNotNull(input, "protocol fixtures must be packaged as test resources");
            List<Arguments> cases = new ArrayList<>();
            for (JsonNode entry : JSON.readTree(input)) {
                cases.add(Arguments.of(entry.path("name").asText(), entry.path("model").asText(), entry.get("event")));
            }
            return cases.stream();
        }
    }

    static Stream<Arguments> parentAgentFrames() throws IOException {
        return protocolFrames()
                .filter(args -> !((JsonNode) args.get()[2]).path("type").asText().startsWith("SUBAGENT_"))
                .map(args -> {
                    ObjectNode frame = ((ObjectNode) args.get()[2]).deepCopy();
                    frame.remove("subagentRunId");
                    return Arguments.of(args.get()[0], args.get()[1], frame);
                });
    }

    @ParameterizedTest(name = "{0}")
    @MethodSource("protocolFrames")
    void roundTripsSubagentFramesThroughTheEventDiscriminator(String name, String model, JsonNode frame)
            throws IOException {
        assertRoundTrip(model, frame);
    }

    @ParameterizedTest(name = "{0}")
    @MethodSource("parentAgentFrames")
    void parentAgentFramesRemainUnattributed(String name, String model, JsonNode frame) throws IOException {
        assertRoundTrip(model, frame);
    }

    private void assertRoundTrip(String model, JsonNode frame) throws IOException {
        // Resolve the fixture's expected model at runtime so missing protocol models
        // fail as behavior assertions, without requiring a new API just to compile.
        Class<? extends Event> eventClass = assertDoesNotThrow(() ->
                Class.forName(Event.class.getPackageName() + "." + model).asSubclass(Event.class));
        Serializer serializer = new com.agui.community.spring.server.core.JacksonSerializer();

        Event event = assertDoesNotThrow(() -> serializer.deserialize(frame.toString(), Event.class));
        assertEquals(eventClass, event.getClass());
        assertEquals(frame.path("type").asText(), event.type().value());
        JsonNode written = JSON.readTree(serializer.serialize(event));
        assertEquals(frame, written, "wire fields must survive both directions without added nulls");
        assertEquals(event, serializer.deserialize(written.toString(), Event.class));
    }
}
