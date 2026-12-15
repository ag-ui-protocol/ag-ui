package com.agui.community.client;

import static org.junit.jupiter.api.Assertions.*;

import com.agui.community.core.event.Event;
import com.agui.community.core.event.JsonPatchOperation;
import com.agui.community.core.serialization.SerializationException;
import com.agui.community.core.serialization.Serializer;
import com.agui.community.spring.server.core.JacksonSerializer;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

/** Override serializer() to check another adapter against the client contract. */
public class SerializerContractTest {
    protected Serializer serializer() {
        return new JacksonSerializer();
    }

    @Test
    void noScalarCoercion() {
        Serializer adapter = serializer();
        for (String frame : List.of(
                """
                {"type":"TEXT_MESSAGE_CONTENT","messageId":"m","delta":5}
                """,
                """
                {"type":"TEXT_MESSAGE_END","messageId":"m","timestamp":"5"}
                """,
                """
                {"type":"TEXT_MESSAGE_END","messageId":"m","timestamp":1.5}
                """)) {
            Object tree = adapter.parseTree(frame);
            assertThrows(SerializationException.class, () -> adapter.bind(tree, Event.class), frame);
        }
    }

    @Test
    void preservesOpenObjectsAndNulls() {
        Serializer adapter = serializer();
        Object tree = adapter.parseTree("""
                {"op":"add","path":"/x","value":{"first":null,"second":2},"extension":null}
                """);
        Map<?, ?> map = assertInstanceOf(Map.class, tree);
        assertEquals(List.of("op", "path", "value", "extension"), List.copyOf(map.keySet()));
        assertEquals(tree, adapter.parseTree(adapter.serialize(adapter.bind(tree, JsonPatchOperation.class))));
    }
}
