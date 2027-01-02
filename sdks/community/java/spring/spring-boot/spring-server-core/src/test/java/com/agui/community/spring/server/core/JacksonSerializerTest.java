package com.agui.community.spring.server.core;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.agui.community.core.agent.RunAgentInput;
import com.agui.community.core.event.Event;
import com.agui.community.core.event.JsonPatchOperation;
import com.agui.community.core.event.StateDeltaEvent;
import com.agui.community.core.event.StateSnapshotEvent;
import com.agui.community.core.event.EventType;
import com.agui.community.core.event.ReasoningEndEvent;
import com.agui.community.core.event.ReasoningMessageContentEvent;
import com.agui.community.core.event.ReasoningMessageEndEvent;
import com.agui.community.core.event.ReasoningMessageStartEvent;
import com.agui.community.core.event.ReasoningStartEvent;
import com.agui.community.core.event.RunFinishedEvent;
import com.agui.community.core.event.TextMessageStartEvent;
import com.agui.community.core.interrupt.Interrupt;
import com.agui.community.core.interrupt.InterruptOutcome;
import com.agui.community.core.interrupt.Resume;
import com.agui.community.core.interrupt.ResumeStatus;
import com.agui.community.core.message.AssistantMessage;
import com.agui.community.core.message.Message;
import com.agui.community.core.message.ReasoningMessage;
import com.agui.community.core.message.Role;
import com.agui.community.core.message.UserMessage;
import com.agui.community.core.serialization.SerializationException;
import com.agui.community.core.tool.Tool;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

class JacksonSerializerTest {

    private final JacksonSerializer serializer = new JacksonSerializer();

    @Test
    void preservesExplicitNullMapEntriesInSnapshotsAndPatchValues() {
        Map<String, Object> state = new LinkedHashMap<>();
        state.put("selected", null);
        state.put("nested", new LinkedHashMap<>(state));
        List<String> items = Arrays.asList("before", null, "after");
        state.put("items", items);
        state.put("rows", Arrays.asList(null, new LinkedHashMap<>(state)));
        StateSnapshotEvent snapshot = new StateSnapshotEvent(state);
        StateDeltaEvent delta = new StateDeltaEvent(List.of(
                new JsonPatchOperation("replace", "/state", state),
                new JsonPatchOperation("replace", "/items", items)));

        for (Event original : List.of(snapshot, delta)) {
            String json = serializer.serialize(original);
            assertEquals(original, serializer.deserialize(json, Event.class), json);
            assertTrue(json.contains("\"selected\":null"), json);
            // Preserve list positions, including null elements, as before the map fix.
            assertTrue(json.contains("\"items\":[\"before\",null,\"after\"]"), json);
            // Optional protocol envelope properties must remain omitted.
            assertFalse(json.contains("\"timestamp\""), json);
            assertFalse(json.contains("\"rawEvent\""), json);
        }
    }

    @Test
    void roundTripsEventViaTypeDiscriminator() {
        Event original = new TextMessageStartEvent("m1", Role.ASSISTANT);

        String json = serializer.serialize(original);
        Event back = serializer.deserialize(json, Event.class);

        assertTrue(json.contains("\"type\":\"TEXT_MESSAGE_START\""), json);
        assertTrue(json.contains("\"role\":\"assistant\""), json);
        assertInstanceOf(TextMessageStartEvent.class, back);
        assertEquals(original, back);
    }

    @Test
    void serializesReasoningMessageStartWithProtocolRequiredRole() {
        // The AG-UI protocol requires role:"reasoning" on REASONING_MESSAGE_START
        // (ReasoningMessageStartEventSchema); a compliant client aborts the run when the
        // field is missing. Lock in the emitted wire shape so this cannot regress.
        String json = serializer.serialize(new ReasoningMessageStartEvent("m1"));

        assertTrue(json.contains("\"type\":\"REASONING_MESSAGE_START\""), json);
        assertTrue(json.contains("\"role\":\"reasoning\""), json);

        Event back = serializer.deserialize(json, Event.class);
        assertInstanceOf(ReasoningMessageStartEvent.class, back);
        assertEquals(Role.REASONING, ((ReasoningMessageStartEvent) back).role());
    }

    @Test
    void roundTripsTheReasoningEventLifecycleViaTypeDiscriminators() {
        // The full reasoning sub-stream a reasoning turn emits, in order. Each frame must
        // serialize under its wire type discriminator and read back as the same event, so
        // a client can consume and replay the reasoning stream.
        List<Event> lifecycle = List.of(
                new ReasoningStartEvent("m1"),
                new ReasoningMessageStartEvent("m1"),
                new ReasoningMessageContentEvent("m1", "planning"),
                new ReasoningMessageEndEvent("m1"),
                new ReasoningEndEvent("m1"));
        List<String> expectedTypes = List.of(
                "REASONING_START", "REASONING_MESSAGE_START", "REASONING_MESSAGE_CONTENT",
                "REASONING_MESSAGE_END", "REASONING_END");

        for (int i = 0; i < lifecycle.size(); i++) {
            Event original = lifecycle.get(i);
            String json = serializer.serialize(original);
            assertTrue(json.contains("\"type\":\"" + expectedTypes.get(i) + "\""), json);
            assertEquals(original, serializer.deserialize(json, Event.class));
        }
    }

    @Test
    void roundTripsMessageViaRoleDiscriminator() {
        Message original = new UserMessage("m1", "hello");

        String json = serializer.serialize(original);
        Message back = serializer.deserialize(json, Message.class);

        assertTrue(json.contains("\"role\":\"user\""), json);
        assertInstanceOf(UserMessage.class, back);
        assertEquals(original, back);
    }

    @Test
    void roundTripsReasoningMessageViaRoleDiscriminator() {
        Message original = new ReasoningMessage("m1", "let me think about this");

        String json = serializer.serialize(original);
        Message back = serializer.deserialize(json, Message.class);

        assertTrue(json.contains("\"role\":\"reasoning\""), json);
        assertInstanceOf(ReasoningMessage.class, back);
        assertEquals(original, back);
    }

    @Test
    void deserializesReasoningMessageFromConversationHistory() {
        String json = "{\"role\":\"reasoning\",\"id\":\"m1\",\"content\":\"weighing the options\"}";

        Message back = serializer.deserialize(json, Message.class);

        assertInstanceOf(ReasoningMessage.class, back);
        assertEquals("weighing the options", back.content());
    }

    @Test
    void roundTripsRunAgentInputWithPolymorphicMessages() {
        RunAgentInput original = new RunAgentInput("t1", "r1",
                List.of(new UserMessage("m1", "hi"), new AssistantMessage("m2", "hello there")),
                List.of());

        String json = serializer.serialize(original);
        RunAgentInput back = serializer.deserialize(json, RunAgentInput.class);

        assertEquals(original, back);
        assertInstanceOf(UserMessage.class, back.messages().get(0));
        assertInstanceOf(AssistantMessage.class, back.messages().get(1));
    }

    @Test
    void deserializesToolWhoseParametersOmitOptionalSchemaFields() {
        // JSON Schema "properties" and "required" are optional; clients omit them
        // for tools with no required arguments.
        String json = """
                {
                  "threadId": "t1",
                  "runId": "r1",
                  "messages": [],
                  "tools": [
                    {"name": "ping", "description": "Ping the server", "parameters": {"type": "object"}}
                  ]
                }
                """;

        RunAgentInput input = serializer.deserialize(json, RunAgentInput.class);

        Tool tool = input.tools().get(0);
        assertEquals("ping", tool.name());
        assertTrue(tool.parameters().properties().isEmpty());
        assertTrue(tool.parameters().required().isEmpty());
        assertEquals("object", tool.parameters().type());
    }

    @Test
    void deserializeListRoundTripsPolymorphicMessages() {
        String json = "[{\"role\":\"user\",\"id\":\"m1\",\"content\":\"hi\"},"
                + "{\"role\":\"assistant\",\"id\":\"m2\",\"content\":\"yo\"}]";

        List<Message> messages = serializer.deserializeList(json, Message.class);

        assertEquals(2, messages.size());
        assertInstanceOf(UserMessage.class, messages.get(0));
        assertInstanceOf(AssistantMessage.class, messages.get(1));
    }

    @Test
    void eventTypeRoundTripsThroughItsWireValue() {
        assertEquals("\"CUSTOM\"", serializer.serialize(EventType.CUSTOM));
        assertEquals(EventType.RUN_STARTED, serializer.deserialize("\"RUN_STARTED\"", EventType.class));
    }

    @Test
    void serializeWrapsFailuresInSerializationException() {
        // A bean with no serializable properties trips Jackson's FAIL_ON_EMPTY_BEANS.
        assertThrows(SerializationException.class, () -> serializer.serialize(new Object()));
    }

    @Test
    void deserializeWrapsFailuresInSerializationException() {
        assertThrows(SerializationException.class, () -> serializer.deserialize("not json", Event.class));
    }

    @Test
    void deserializeListWrapsFailuresInSerializationException() {
        assertThrows(SerializationException.class, () -> serializer.deserializeList("not json", Message.class));
    }

    @Test
    void serializesRunFinishedInterruptOutcomeWithTypeDiscriminator() {
        Event original = new RunFinishedEvent("t1", "r1",
                new InterruptOutcome(List.of(new Interrupt("c1", "input_required", "Confirm?"))),
                null, null, null);

        String json = serializer.serialize(original);
        Event back = serializer.deserialize(json, Event.class);

        assertTrue(json.contains("\"type\":\"RUN_FINISHED\""), json);
        assertTrue(json.contains("\"type\":\"interrupt\""), json);
        assertTrue(json.contains("\"reason\":\"input_required\""), json);
        RunFinishedEvent finished = assertInstanceOf(RunFinishedEvent.class, back);
        InterruptOutcome outcome = assertInstanceOf(InterruptOutcome.class, finished.outcome());
        assertEquals("c1", outcome.interrupts().get(0).id());
    }

    @Test
    void deserializesResumeWithLowercaseStatus() {
        String json = "{\"threadId\":\"t1\",\"runId\":\"r1\","
                + "\"resume\":[{\"interruptId\":\"c1\",\"status\":\"resolved\",\"payload\":\"yes\"}]}";

        RunAgentInput input = serializer.deserialize(json, RunAgentInput.class);

        assertEquals(1, input.resume().size());
        Resume resume = input.resume().get(0);
        assertEquals("c1", resume.interruptId());
        assertEquals(ResumeStatus.RESOLVED, resume.status());
        assertEquals("yes", resume.payload());
    }
}
