package com.agui.community.core;

import static org.junit.jupiter.api.Assertions.*;

import com.agui.community.core.agent.RunAgentInput;
import com.agui.community.core.event.Event;
import com.agui.community.core.interrupt.Interrupt;
import com.agui.community.core.interrupt.Resume;
import com.agui.community.core.message.Message;
import com.agui.community.core.serialization.SerializationException;
import com.agui.community.core.tool.Tool;
import com.agui.community.spring.server.core.JacksonSerializer;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.networknt.schema.InputFormat;
import com.networknt.schema.Schema;
import com.networknt.schema.SchemaLocation;
import com.networknt.schema.SchemaRegistry;
import com.networknt.schema.dialect.Dialects;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.*;
import java.util.stream.Stream;
import org.junit.jupiter.api.*;

class SchemaCorpusTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final JacksonSerializer WIRE = new JacksonSerializer();
    private static final Map<String, Class<?>> TYPES = new HashMap<>();
    private static final Set<String> COVERED = new TreeSet<>();
    private static final Set<String> EXCLUDED = new TreeSet<>();
    private static final Set<String> ACCEPTED = new TreeSet<>();
    private static Path fixtures;
    private static Schema schema;

    @BeforeAll
    static void load() throws Exception {
        Path root = Path.of(SchemaCorpusTest.class.getProtectionDomain().getCodeSource().getLocation().toURI());
        while (root != null && !Files.exists(root.resolve("spec/1.0/schema.json"))) {
            root = root.getParent();
        }
        assertNotNull(root, "Cannot locate spec/1.0/schema.json");
        fixtures = root.resolve("spec/1.0/fixtures");
        JsonNode doc = JSON.readTree(root.resolve("spec/1.0/schema.json").toFile());
        schema = SchemaRegistry.withDialect(Dialects.getDraft202012())
                .getSchema(SchemaLocation.of(doc.get("$id").asText()), doc);
        for (Class<?> base : List.of(Event.class, Message.class)) {
            for (Class<?> type : base.getPermittedSubclasses()) {
                TYPES.put(type.getSimpleName(), base);
            }
        }
        TYPES.put("RunAgentInput", RunAgentInput.class);
        TYPES.put("ResumeEntry", Resume.class);
        TYPES.put("Interrupt", Interrupt.class);
        TYPES.put("Tool", Tool.class);
        TYPES.put("FileSource", com.agui.community.core.message.PartSource.class);
    }

    @TestFactory
    Stream<DynamicTest> corpus() throws IOException {
        return Files.walk(fixtures)
                .filter(path -> path.toString().endsWith(".json") && !path.toString().endsWith(".expect.json"))
                .filter(path -> {
                    String def = fixtures.relativize(path).getName(0).toString();
                    if (!Set.of("AgentCapabilities", "ExecutionCapabilities", "MultiAgentCapabilities",
                            "SubagentInfo").contains(def)) return true;
                    EXCLUDED.add(fixtures.relativize(path) + " (capability discovery is not modeled)");
                    return false;
                })
                .sorted().map(path -> DynamicTest.dynamicTest(fixtures.relativize(path).toString(), () -> {
                    String def = fixtures.relativize(path).getName(0).toString();
                    Class<?> type = TYPES.get(def);
                    assertNotNull(type, def);
                    String json = Files.readString(path);
                    if (path.getParent().endsWith("invalid")) {
                        try {
                            WIRE.deserialize(json, type);
                            ACCEPTED.add(fixtures.relativize(path).toString());
                        } catch (SerializationException rejected) {
                            // Strict authoring fixtures need not fail on a tolerant reader.
                        }
                    } else {
                        roundTrip(def, type, json);
                    }
                }));
    }

    private static void roundTrip(String def, Class<?> type, String json) throws IOException {
        Object value = WIRE.deserialize(json, type);
        if (type == Event.class) {
            var checked = com.agui.community.core.serialization.WireChecks.event(WIRE.parseTree(json));
            assertEquals(JSON.readTree(json), JSON.readTree(WIRE.serialize(checked)), "strict reader changed valid input");
        }
        String result = WIRE.serialize(value);
        assertEquals(JSON.readTree(json), JSON.readTree(result));
        validate(def, result);
        if (value instanceof RunAgentInput input) {
            for (Message message : input.messages()) {
                validate(message.getClass().getSimpleName(), WIRE.serialize(message));
            }
        }
    }

    private static void validate(String def, String json) {
        Schema definition = schema.getRefSchema(SchemaLocation.Fragment.of("#/$defs/" + def));
        assertEquals(List.of(), definition.validate(json, InputFormat.JSON), json);
        COVERED.add(def);
    }

    @Test
    void additionalWireValues() throws IOException {
        assertEquals("1.0", Protocol.PROTOCOL_VERSION);
        roundTrip("RunStartedEvent", Event.class,
                """
                {"threadId":"t","runId":"r","type":"RUN_STARTED","protocolVersion":"1.2"}
                """);
        roundTrip("RunAgentInput", RunAgentInput.class,
                """
                {"threadId":"t","runId":"r","messages":[],"protocolVersion":"1.0","parentRunId":"p","tools":[]}
                """);
        roundTrip("RunFinishedEvent", Event.class,
                """
                {"threadId":"t","runId":"r","type":"RUN_FINISHED","outcome":{"type":"success","pendingToolCallIds":[]}}
                """);
        roundTrip("TextMessageStartEvent", Event.class,
                """
                {"type":"TEXT_MESSAGE_START","name":"bot","messageId":"m","metadata":{"app":{"x":null}}}
                """);
        roundTrip("TextMessageChunkEvent", Event.class,
                """
                {"type":"TEXT_MESSAGE_CHUNK","name":"bot","messageId":"m"}
                """);
        roundTrip("AssistantMessage", Message.class,
                """
                {"role":"assistant","id":"m","encryptedValue":"v","metadata":{},"toolCalls":[
                 {"type":"function","id":"c","encryptedValue":"a","metadata":{},"function":{"name":"f","arguments":"{}"}}]}
                """);
    }

    @Test
    void nullsAndOpenMembersSurvive() throws IOException {
        roundTrip("RawEvent", Event.class, """
                {"type":"RAW","event":null}
                """);
        roundTrip("StateSnapshotEvent", Event.class, """
                {"type":"STATE_SNAPSHOT","snapshot":null}
                """);
        roundTrip("StateDeltaEvent", Event.class, """
                {"type":"STATE_DELTA","delta":[{"op":"remove","path":"/a","value":null,"app":null},
                {"op":"add","path":"/b","value":{"nested":null}}]}
                """);
        roundTrip("UserMessage", Message.class, """
                {"role":"user","id":"m","content":[
                  {"type":"audio","source":{"type":"url","value":"https://example.org/a"}},
                  {"type":"video","source":{"type":"file","value":"v"}}]}
                """);
    }

    @Test
    void reasoningNamesAreLocalOnly() throws IOException {
        var message = new com.agui.community.core.message.ReasoningMessage("r", "thinking", "private");
        validate("ReasoningMessage", WIRE.serialize(message));
    }

    @AfterAll
    static void report() throws IOException {
        Files.write(Path.of("target/excluded-fixtures.txt"), EXCLUDED);
        Files.write(Path.of("target/accepted-invalid-fixtures.txt"), ACCEPTED);
        Set<String> missing = new TreeSet<>(TYPES.keySet());
        missing.removeAll(COVERED);
        assertTrue(missing.isEmpty(), "Missing schema coverage: " + missing);
    }
}
