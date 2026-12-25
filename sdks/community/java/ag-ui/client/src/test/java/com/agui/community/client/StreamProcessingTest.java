package com.agui.community.client;

import static org.junit.jupiter.api.Assertions.*;

import com.agui.community.core.serialization.SerializationException;
import com.agui.community.core.serialization.WireChecks;
import com.agui.community.spring.server.core.JacksonSerializer;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

class StreamProcessingTest {
    private final List<Map<String, Object>> delivered = new ArrayList<>();
    private final ChunkExpander chunks = new ChunkExpander(new RunVerifier(), delivered::add);

    @Test
    void untaggedReasoningAndToolContinuationsLeaveParentChunksOpen() {
        // 1.0 events/subagents, Ownership applies to reasoning messages, spans and tools.
        var verifier = new RunVerifier();
        var pipeline = new ChunkExpander(verifier, verifier::accept);
        pipeline.accept(Map.of("type", "RUN_STARTED"));
        pipeline.accept(Map.of("type", "REASONING_START", "messageId", "r", "subagentRunId", "s"));
        pipeline.accept(Map.of("type", "REASONING_MESSAGE_START", "messageId", "m", "subagentRunId", "s"));
        pipeline.accept(Map.of("type", "TEXT_MESSAGE_START", "messageId", "t", "subagentRunId", "s"));
        pipeline.accept(Map.of("type", "TEXT_MESSAGE_CHUNK", "messageId", "p", "delta", "A"));
        pipeline.accept(Map.of("type", "REASONING_MESSAGE_CONTENT", "messageId", "m", "delta", "x"));
        pipeline.accept(Map.of("type", "REASONING_MESSAGE_END", "messageId", "m"));
        pipeline.accept(Map.of("type", "REASONING_END", "messageId", "r"));
        pipeline.accept(Map.of("type", "TOOL_CALL_START", "toolCallId", "c", "toolCallName", "f",
                "parentMessageId", "t"));
        pipeline.accept(Map.of("type", "TOOL_CALL_END", "toolCallId", "c"));
        pipeline.accept(Map.of("type", "TEXT_MESSAGE_END", "messageId", "t"));
        pipeline.accept(Map.of("type", "TEXT_MESSAGE_CHUNK", "delta", "B"));
        pipeline.accept(Map.of("type", "RUN_FINISHED"));
        verifier.endOfStream();
    }

    @Test
    void untaggedSubagentEndDoesNotSplitRepeatedParentChunkId() {
        // AG-UI 1.0 events/subagents (Ownership) and basic/patterns/streaming (Closing a chunk stream).
        var verifier = new RunVerifier();
        var pipeline = new ChunkExpander(verifier, frame -> {
            verifier.accept(frame);
            delivered.add(frame);
        });
        var start = Map.<String, Object>of("type", "RUN_STARTED", "threadId", "t", "runId", "r");
        var sub = Map.<String, Object>of("type", "SUBAGENT_STARTED", "subagentRunId", "s", "name", "sub");
        var open = Map.<String, Object>of("type", "TEXT_MESSAGE_START", "messageId", "m", "subagentRunId", "s");
        var end = Map.<String, Object>of("type", "TEXT_MESSAGE_END", "messageId", "m");
        var done = Map.<String, Object>of("type", "SUBAGENT_FINISHED", "subagentRunId", "s");
        var finish = Map.<String, Object>of("type", "RUN_FINISHED", "threadId", "t", "runId", "r");
        pipeline.accept(start);
        pipeline.accept(sub);
        pipeline.accept(open);
        pipeline.accept(Map.of("type", "TEXT_MESSAGE_CHUNK", "messageId", "p", "delta", "A"));
        pipeline.accept(end);
        pipeline.accept(Map.of("type", "TEXT_MESSAGE_CHUNK", "messageId", "p", "delta", "B"));
        pipeline.accept(done);
        pipeline.accept(finish);
        verifier.endOfStream();
        assertEquals(List.of(start, sub, open,
                Map.of("type", "TEXT_MESSAGE_START", "messageId", "p", "role", "assistant"),
                Map.of("type", "TEXT_MESSAGE_CONTENT", "messageId", "p", "delta", "A"), end,
                Map.of("type", "TEXT_MESSAGE_CONTENT", "messageId", "p", "delta", "B"), done,
                Map.of("type", "TEXT_MESSAGE_END", "messageId", "p"), finish), delivered);
    }

    @Test
    void untaggedReasoningCanContinueTheOnlyMatchingSubagent() {
        chunks.accept(Map.of("type", "REASONING_MESSAGE_CHUNK", "messageId", "m", "subagentRunId", "s"));
        chunks.accept(Map.of("type", "REASONING_MESSAGE_CHUNK", "metadata", Map.of("trace", 1)));
        chunks.accept(Map.of("type", "REASONING_MESSAGE_CHUNK", "delta", "x", "metadata", Map.of("count", 2)));
        chunks.accept(Map.of("type", "SUBAGENT_FINISHED", "subagentRunId", "s"));
        assertEquals("reasoning", delivered.get(0).get("role"));
        assertEquals(Map.of("trace", 1, "count", 2), delivered.get(1).get("metadata"));
        assertEquals("s", delivered.get(1).get("subagentRunId"));
        assertEquals("REASONING_MESSAGE_END", delivered.get(2).get("type"));
    }

    @Test
    void ambiguousContinuationFailsUnlessTheParentHasAnOpenStream() {
        for (String id : List.of("s1", "s2")) {
            chunks.accept(Map.of("type", "TEXT_MESSAGE_CHUNK", "messageId", id, "subagentRunId", id));
        }
        var continuation = Map.<String, Object>of("type", "TEXT_MESSAGE_CHUNK", "delta", "text");
        assertThrows(HttpAgentException.class, () -> chunks.accept(continuation));
        chunks.accept(Map.of("type", "TEXT_MESSAGE_CHUNK", "messageId", "parent"));
        chunks.accept(continuation);
        assertEquals("parent", delivered.get(3).get("messageId"));
    }

    @Test
    void duplicateOwnersAndConflictingNamesAreFatal() {
        chunks.accept(Map.of("type", "TEXT_MESSAGE_CHUNK", "messageId", "m", "name", "first"));
        assertThrows(HttpAgentException.class, () ->
                chunks.accept(Map.of("type", "TEXT_MESSAGE_CHUNK", "name", "second")));
        RunVerifier verifier = new RunVerifier();
        verifier.accept(Map.of("type", "RUN_STARTED"));
        verifier.accept(Map.of("type", "TEXT_MESSAGE_START", "messageId", "m", "subagentRunId", "s1"));
        assertThrows(HttpAgentException.class, () -> verifier.accept(
                Map.of("type", "TOOL_CALL_START", "parentMessageId", "m", "toolCallId", "c", "subagentRunId", "s2")));
    }

    @Test
    void errorAbandonsOpenEntitiesAndOnlyAllowsRestart() {
        RunVerifier verifier = new RunVerifier();
        verifier.accept(Map.of("type", "RUN_STARTED"));
        verifier.accept(Map.of("type", "SUBAGENT_STARTED", "subagentRunId", "s"));
        verifier.accept(Map.of("type", "REASONING_START", "messageId", "m"));
        verifier.accept(Map.of("type", "RUN_ERROR"));
        assertThrows(HttpAgentException.class, () -> verifier.accept(Map.of("type", "RUN_ERROR")));
        verifier.accept(Map.of("type", "RUN_STARTED"));
        verifier.accept(Map.of("type", "RUN_FINISHED"));
        verifier.endOfStream();
    }

    @Test
    void outgoingDropsActivityUnknownPropertiesAndPartsWhoseRequiredSourceIsUnknown() {
        var tree = new JacksonSerializer().parseTree("""
                {"threadId":"t","runId":"r","future":true,"protocolVersion":"0.0.57","messages":[
                  {"id":"a","role":"activity","activityType":"search","content":{}},
                  {"id":"u","role":"user","content":[{"type":"audio","source":{"type":"future"}}]}]}
                """);
        assertEquals(Map.of("threadId", "t", "runId", "r", "protocolVersion", "1.0",
                "messages", List.of(Map.of("id", "u", "role", "user", "content", List.of()))),
                WireChecks.outgoing(tree));
        assertThrows(SerializationException.class, () -> WireChecks.outgoing(
                Map.of("threadId", "t", "runId", 5, "messages", List.of())));
    }

    @Test
    void malformedChunkFieldsAreRejectedBeforeExpansion() {
        assertThrows(SerializationException.class, () ->
                WireChecks.event(Map.of("type", "TEXT_MESSAGE_CHUNK", "messageId", 7)));
        assertThrows(SerializationException.class, () ->
                WireChecks.event(Map.of("type", "TOOL_CALL_CHUNK", "delta", true)));
        assertThrows(SerializationException.class, () ->
                WireChecks.event(Map.of("type", "REASONING_MESSAGE_CHUNK", "timestamp", 1.5)));
    }
}
