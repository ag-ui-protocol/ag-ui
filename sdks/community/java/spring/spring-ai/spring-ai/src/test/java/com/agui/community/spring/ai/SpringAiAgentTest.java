package com.agui.community.spring.ai;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.agui.community.core.agent.RunAgentInput;
import com.agui.community.core.event.Event;
import com.agui.community.core.event.EventType;
import com.agui.community.core.event.JsonPatchOperation;
import com.agui.community.core.event.RunErrorEvent;
import com.agui.community.core.event.MessagesSnapshotEvent;
import com.agui.community.core.event.ReasoningMessageContentEvent;
import com.agui.community.core.event.ReasoningMessageStartEvent;
import com.agui.community.core.event.RunFinishedEvent;
import com.agui.community.core.event.StateDeltaEvent;
import com.agui.community.core.event.StateSnapshotEvent;
import com.agui.community.core.event.TextMessageContentEvent;
import com.agui.community.core.event.TextMessageStartEvent;
import com.agui.community.core.event.ToolCallResultEvent;
import com.agui.community.core.event.ToolCallStartEvent;
import com.agui.community.core.interrupt.Interrupt;
import com.agui.community.core.interrupt.InterruptOutcome;
import com.agui.community.core.interrupt.Resume;
import com.agui.community.core.interrupt.ResumeStatus;
import com.agui.community.core.message.Message;
import com.agui.community.core.message.Role;
import com.agui.community.core.message.UserMessage;
import com.agui.community.core.tool.Tool;
import com.agui.community.core.tool.ToolParameters;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.stream.Collectors;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Supplier;
import org.junit.jupiter.api.Test;
import org.springframework.ai.chat.client.ChatClient;
import org.springframework.ai.chat.messages.AssistantMessage;
import org.springframework.ai.chat.messages.ToolResponseMessage;
import org.springframework.ai.chat.model.ChatModel;
import org.springframework.ai.chat.model.ChatResponse;
import org.springframework.ai.chat.model.Generation;
import org.springframework.ai.chat.model.ToolContext;
import org.springframework.ai.chat.prompt.Prompt;
import org.springframework.ai.tool.ToolCallback;
import org.springframework.ai.tool.definition.ToolDefinition;
import reactor.adapter.JdkFlowAdapter;
import reactor.core.publisher.Flux;

/**
 * End-to-end tests that drive the agent through a real {@link ChatClient} (built
 * over a fake {@link ChatModel}). The detailed chunk-to-event mapping is covered
 * by {@link SpringAiEventTranslatorTest}.
 */
class SpringAiAgentTest {

    private static final RunAgentInput INPUT = new RunAgentInput("t1", "r1",
            List.of(new UserMessage("m1", "hi")), List.of());

    @Test
    void emitsInterruptOutcomeForPendingClientToolCallsWhenEnabled() {
        Tool tool = new Tool("get_weather", "Get the weather",
                new ToolParameters(Map.of("city", Map.of("type", "string")), List.of("city")));
        ChatModel model = streaming(toolChunk("call-1", "get_weather", "{\"city\":\"Paris\"}"));
        RunAgentInput input = new RunAgentInput("t1", "r1",
                List.of(new UserMessage("m1", "weather?")), List.of(tool));
        SpringAiAgent agent = SpringAiAgent.builder(ChatClient.create(model))
                .messageIdGenerator(sequentialIds())
                .emitInterruptOutcome(true)
                .build();

        List<Event> events = collect(agent.run(input));

        RunFinishedEvent finished = (RunFinishedEvent) events.get(events.size() - 1);
        InterruptOutcome outcome = assertInstanceOf(InterruptOutcome.class, finished.outcome());
        assertEquals(1, outcome.interrupts().size());
        Interrupt interrupt = outcome.interrupts().get(0);
        assertEquals("call-1", interrupt.id());
        assertEquals("call-1", interrupt.toolCallId());
        assertEquals("tool_call", interrupt.reason());
        assertEquals("get_weather", interrupt.message());
        // Additive: the client tool call is still surfaced as TOOL_CALL_* events.
        assertTrue(events.stream().anyMatch(e -> e.type() == EventType.TOOL_CALL_START));
    }

    @Test
    void doesNotEmitInterruptOutcomeByDefault() {
        Tool tool = new Tool("get_weather", "Get the weather",
                new ToolParameters(Map.of("city", Map.of("type", "string")), List.of("city")));
        ChatModel model = streaming(toolChunk("call-1", "get_weather", "{\"city\":\"Paris\"}"));
        RunAgentInput input = new RunAgentInput("t1", "r1",
                List.of(new UserMessage("m1", "weather?")), List.of(tool));
        SpringAiAgent agent = new SpringAiAgent(ChatClient.create(model), sequentialIds());

        List<Event> events = collect(agent.run(input));

        RunFinishedEvent finished = (RunFinishedEvent) events.get(events.size() - 1);
        assertNull(finished.outcome());
    }

    @Test
    void foldsResumeAnswersBackInAsToolResults() {
        AtomicReference<Prompt> captured = new AtomicReference<>();
        RunAgentInput input = new RunAgentInput("t1", "r1", null,
                List.of(new UserMessage("u1", "weather?")), List.of(), List.of(), null,
                List.of(new Resume("call-1", ResumeStatus.RESOLVED, "sunny")));
        SpringAiAgent agent = new SpringAiAgent(ChatClient.create(capturingModel(captured)), () -> "msg-1");

        collect(agent.run(input));

        ToolResponseMessage toolResponse = captured.get().getInstructions().stream()
                .filter(ToolResponseMessage.class::isInstance)
                .map(ToolResponseMessage.class::cast)
                .findFirst()
                .orElseThrow();
        ToolResponseMessage.ToolResponse response = toolResponse.getResponses().get(0);
        assertEquals("call-1", response.id());
        assertEquals("sunny", response.responseData());
    }

    @Test
    void backendInterruptToolPausesTheRunEvenWithoutTheFlag() {
        Tool approval = new Tool("request_approval", "Ask the human to approve",
                new ToolParameters(Map.of("approved", Map.of("type", "boolean")), List.of("approved")));
        ChatModel model = streaming(toolChunk("call-9", "request_approval", "{}"));
        // emitInterruptOutcome is NOT set: interrupt tools always interrupt.
        SpringAiAgent agent = SpringAiAgent.builder(ChatClient.create(model))
                .messageIdGenerator(sequentialIds())
                .interruptTools(List.of(approval))
                .build();

        List<Event> events = collect(agent.run(INPUT));

        RunFinishedEvent finished = (RunFinishedEvent) events.get(events.size() - 1);
        InterruptOutcome outcome = assertInstanceOf(InterruptOutcome.class, finished.outcome());
        Interrupt interrupt = outcome.interrupts().get(0);
        assertEquals("call-9", interrupt.toolCallId());
        assertEquals("input_required", interrupt.reason());
        assertEquals("request_approval", interrupt.message());
        // the tool's parameters are advertised as the expected response schema
        assertNotNull(interrupt.responseSchema());
    }

    @Test
    void rejectsAnUnansweredInterruptToolCallFromHistory() {
        // History carries the assistant's call to a configured interrupt tool, with no
        // tool result and no resume entry answering it. The model must not be consulted:
        // the run is rejected before it starts instead of reporting success.
        Tool approval = new Tool("request_approval", "Ask the human to approve",
                new ToolParameters(Map.of("approved", Map.of("type", "boolean")), List.of("approved")));
        AtomicInteger modelCalls = new AtomicInteger();
        ChatModel model = new ChatModel() {
            @Override
            public ChatResponse call(Prompt prompt) {
                modelCalls.incrementAndGet();
                return new ChatResponse(List.of());
            }

            @Override
            public Flux<ChatResponse> stream(Prompt prompt) {
                modelCalls.incrementAndGet();
                return Flux.just(chunk("ok"));
            }
        };
        RunAgentInput input = new RunAgentInput("t1", "r1", null,
                List.of(new UserMessage("u1", "refund ORD-1001"),
                        assistantToolCallMessage("a1", "c1", "request_approval", "{\"approved\":true}")),
                List.of(), List.of(), null, List.of());
        SpringAiAgent agent = SpringAiAgent.builder(ChatClient.create(model))
                .messageIdGenerator(sequentialIds())
                .interruptTools(List.of(approval))
                .build();

        List<Event> events = collect(agent.run(input));

        assertEquals(1, events.size(), events.toString());
        RunErrorEvent error = assertInstanceOf(RunErrorEvent.class, events.get(0));
        assertEquals("uncovered_interrupt", error.code());
        assertTrue(error.message().contains("c1"), error.message());
        assertEquals(0, modelCalls.get(), "the model must not run while an approval stands open");
    }

    @Test
    void rejectsAPartialResumeNamingTheUncoveredInterrupt() {
        // Resuming only one of two trailing interrupt calls is an uncovered interrupt, not
        // a licence to drop the answer that was supplied. Reject and let the consumer retry
        // with full coverage instead of silently discarding the resolved entry.
        Tool approval = new Tool("request_approval", "Ask the human to approve",
                new ToolParameters(Map.of("approved", Map.of("type", "boolean")), List.of("approved")));
        AtomicInteger modelCalls = new AtomicInteger();
        ChatModel model = new ChatModel() {
            @Override
            public ChatResponse call(Prompt prompt) {
                modelCalls.incrementAndGet();
                return new ChatResponse(List.of());
            }

            @Override
            public Flux<ChatResponse> stream(Prompt prompt) {
                modelCalls.incrementAndGet();
                return Flux.just(chunk("ok"));
            }
        };
        var assistant = new com.agui.community.core.message.AssistantMessage("a1", "", null,
                List.of(
                        new com.agui.community.core.message.ToolCall("c1",
                                new com.agui.community.core.message.FunctionCall("request_approval", "{}")),
                        new com.agui.community.core.message.ToolCall("c2",
                                new com.agui.community.core.message.FunctionCall("request_approval", "{}"))));
        RunAgentInput input = new RunAgentInput("t1", "r1", null,
                List.of(new UserMessage("u1", "refund"), assistant), List.of(), List.of(), null,
                List.of(new Resume("c1", ResumeStatus.RESOLVED, Map.of("approved", true))));
        SpringAiAgent agent = SpringAiAgent.builder(ChatClient.create(model))
                .messageIdGenerator(sequentialIds())
                .interruptTools(List.of(approval))
                .build();

        List<Event> events = collect(agent.run(input));

        assertEquals(1, events.size(), events.toString());
        RunErrorEvent error = assertInstanceOf(RunErrorEvent.class, events.get(0));
        assertTrue(error.message().contains("c2"), error.message());
        assertFalse(error.message().contains("c1"), error.message());
        assertEquals(0, modelCalls.get());
    }

    @Test
    void proceedsWhenTheResumeCoversEveryTrailingInterrupt() {
        Tool approval = new Tool("request_approval", "Ask the human to approve",
                new ToolParameters(Map.of("approved", Map.of("type", "boolean")), List.of("approved")));
        AtomicReference<Prompt> captured = new AtomicReference<>();
        var assistant = new com.agui.community.core.message.AssistantMessage("a1", "", null,
                List.of(
                        new com.agui.community.core.message.ToolCall("c1",
                                new com.agui.community.core.message.FunctionCall("request_approval", "{}")),
                        new com.agui.community.core.message.ToolCall("c2",
                                new com.agui.community.core.message.FunctionCall("request_approval", "{}"))));
        RunAgentInput input = new RunAgentInput("t1", "r1", null,
                List.of(new UserMessage("u1", "refund"), assistant), List.of(), List.of(), null,
                List.of(new Resume("c1", ResumeStatus.RESOLVED, Map.of("approved", true)),
                        new Resume("c2", ResumeStatus.CANCELLED, null)));
        SpringAiAgent agent = SpringAiAgent.builder(ChatClient.create(capturingModel(captured)))
                .messageIdGenerator(() -> "msg-1")
                .interruptTools(List.of(approval))
                .build();

        List<Event> events = collect(agent.run(input));

        RunFinishedEvent finished = (RunFinishedEvent) events.get(events.size() - 1);
        assertNull(finished.outcome());
        assertNotNull(captured.get(), "the model should have run");
        List<String> answered = captured.get().getInstructions().stream()
                .filter(ToolResponseMessage.class::isInstance)
                .map(ToolResponseMessage.class::cast)
                .flatMap(message -> message.getResponses().stream())
                .map(ToolResponseMessage.ToolResponse::id)
                .toList();
        assertTrue(answered.containsAll(List.of("c1", "c2")), answered.toString());
        List<String> toolResults = events.stream()
                .filter(e -> e.type() == EventType.TOOL_CALL_RESULT)
                .map(e -> ((ToolCallResultEvent) e).toolCallId())
                .toList();
        assertTrue(toolResults.containsAll(List.of("c1", "c2")), toolResults.toString());
    }

    @Test
    void doesNotRejectWhenAResumeEntryAnswersTheInterrupt() {
        Tool approval = new Tool("request_approval", "Ask the human to approve",
                new ToolParameters(Map.of("approved", Map.of("type", "boolean")), List.of("approved")));
        AtomicReference<Prompt> captured = new AtomicReference<>();
        RunAgentInput input = new RunAgentInput("t1", "r1", null,
                List.of(new UserMessage("u1", "refund ORD-1001"),
                        assistantToolCallMessage("a1", "c1", "request_approval", "{\"approved\":true}")),
                List.of(), List.of(), null,
                List.of(new Resume("c1", ResumeStatus.RESOLVED, Map.of("approved", true))));
        SpringAiAgent agent = SpringAiAgent.builder(ChatClient.create(capturingModel(captured)))
                .messageIdGenerator(() -> "msg-1")
                .interruptTools(List.of(approval))
                .build();

        List<Event> events = collect(agent.run(input));

        RunFinishedEvent finished = (RunFinishedEvent) events.get(events.size() - 1);
        assertNull(finished.outcome(), "an explicitly resolved interrupt must not be rejected");
        assertTrue(captured.get().getInstructions().stream()
                        .filter(ToolResponseMessage.class::isInstance)
                        .map(ToolResponseMessage.class::cast)
                        .flatMap(message -> message.getResponses().stream())
                        .anyMatch(response -> "c1".equals(response.id())),
                "the resolved answer must be folded back in as a tool result");
    }

    @Test
    void doesNotRejectWhenAResumeEntryCancelsTheInterrupt() {
        // Cancellation is an explicit answer: never reject it as open.
        Tool approval = new Tool("request_approval", "Ask the human to approve",
                new ToolParameters(Map.of("approved", Map.of("type", "boolean")), List.of("approved")));
        AtomicReference<Prompt> captured = new AtomicReference<>();
        RunAgentInput input = new RunAgentInput("t1", "r1", null,
                List.of(new UserMessage("u1", "refund ORD-1001"),
                        assistantToolCallMessage("a1", "c1", "request_approval", "{}")),
                List.of(), List.of(), null,
                List.of(new Resume("c1", ResumeStatus.CANCELLED, null)));
        SpringAiAgent agent = SpringAiAgent.builder(ChatClient.create(capturingModel(captured)))
                .messageIdGenerator(() -> "msg-1")
                .interruptTools(List.of(approval))
                .build();

        List<Event> events = collect(agent.run(input));

        RunFinishedEvent finished = (RunFinishedEvent) events.get(events.size() - 1);
        assertNull(finished.outcome(), "an explicitly cancelled interrupt must not be rejected");
        assertTrue(captured.get().getInstructions().stream()
                        .filter(ToolResponseMessage.class::isInstance)
                        .map(ToolResponseMessage.class::cast)
                        .flatMap(message -> message.getResponses().stream())
                        .anyMatch(response -> "c1".equals(response.id())
                                && response.responseData().contains("cancelled")),
                "the cancelled answer must be folded back in as a tool result");
    }

    @Test
    void doesNotRejectWhenAToolResultAnswersTheInterrupt() {
        Tool approval = new Tool("request_approval", "Ask the human to approve",
                new ToolParameters(Map.of("approved", Map.of("type", "boolean")), List.of("approved")));
        AtomicReference<Prompt> captured = new AtomicReference<>();
        RunAgentInput input = new RunAgentInput("t1", "r1", null,
                List.of(new UserMessage("u1", "refund ORD-1001"),
                        assistantToolCallMessage("a1", "c1", "request_approval", "{}"),
                        new com.agui.community.core.message.ToolMessage("tr1", "approved", "c1")),
                List.of(), List.of(), null, List.of());
        SpringAiAgent agent = SpringAiAgent.builder(ChatClient.create(capturingModel(captured)))
                .messageIdGenerator(() -> "msg-1")
                .interruptTools(List.of(approval))
                .build();

        List<Event> events = collect(agent.run(input));

        RunFinishedEvent finished = (RunFinishedEvent) events.get(events.size() - 1);
        assertNull(finished.outcome(), "a tool result answers the interrupt");
        assertNotNull(captured.get(), "the model should have run");
    }

    @Test
    void rejectsEvenWhenAnEarlierTurnAnsweredAReusedToolCallId() {
        // Providers reuse tool-call ids such as `call_0`. A result from an earlier turn
        // must not mask a still-open call in the trailing turn that reuses the same id.
        Tool approval = new Tool("request_approval", "Ask the human to approve",
                new ToolParameters(Map.of("approved", Map.of("type", "boolean")), List.of("approved")));
        AtomicInteger modelCalls = new AtomicInteger();
        ChatModel model = new ChatModel() {
            @Override
            public ChatResponse call(Prompt prompt) {
                modelCalls.incrementAndGet();
                return new ChatResponse(List.of());
            }

            @Override
            public Flux<ChatResponse> stream(Prompt prompt) {
                modelCalls.incrementAndGet();
                return Flux.just(chunk("ok"));
            }
        };
        RunAgentInput input = new RunAgentInput("t1", "r1", null,
                List.of(new UserMessage("u1", "refund"),
                        assistantToolCallMessage("a1", "call_0", "request_approval", "{}"),
                        new com.agui.community.core.message.ToolMessage("tr1", "approved", "call_0"),
                        new UserMessage("u2", "refund another"),
                        assistantToolCallMessage("a2", "call_0", "request_approval", "{}")),
                List.of(), List.of(), null, List.of());
        SpringAiAgent agent = SpringAiAgent.builder(ChatClient.create(model))
                .messageIdGenerator(sequentialIds())
                .interruptTools(List.of(approval))
                .build();

        List<Event> events = collect(agent.run(input));

        assertEquals(1, events.size(), events.toString());
        RunErrorEvent error = assertInstanceOf(RunErrorEvent.class, events.get(0));
        assertTrue(error.message().contains("call_0"), error.message());
        assertEquals(0, modelCalls.get());
    }

    @Test
    void rejectsAnUnansweredInterruptCallInAnEarlierAssistantTurn() {
        // The scan covers the whole history, not just the trailing assistant turn. An
        // interrupt-tool call with neither a result nor a resume entry stays open however
        // many assistant turns follow it — an answered call leaves a tool result behind
        // (see emitsToolCallResultForAnInterruptAnswer).
        Tool approval = new Tool("request_approval", "Ask the human to approve",
                new ToolParameters(Map.of("approved", Map.of("type", "boolean")), List.of("approved")));
        AtomicInteger modelCalls = new AtomicInteger();
        ChatModel model = new ChatModel() {
            @Override
            public ChatResponse call(Prompt prompt) {
                modelCalls.incrementAndGet();
                return new ChatResponse(List.of());
            }

            @Override
            public Flux<ChatResponse> stream(Prompt prompt) {
                modelCalls.incrementAndGet();
                return Flux.just(chunk("ok"));
            }
        };
        RunAgentInput input = new RunAgentInput("t1", "r1", null,
                List.of(new UserMessage("u1", "refund ORD-1001"),
                        assistantToolCallMessage("a1", "c1", "request_approval", "{}"),
                        new com.agui.community.core.message.AssistantMessage(
                                "a2", "Approved and refunded.")),
                List.of(), List.of(), null, List.of());
        SpringAiAgent agent = SpringAiAgent.builder(ChatClient.create(model))
                .messageIdGenerator(sequentialIds())
                .interruptTools(List.of(approval))
                .build();

        List<Event> events = collect(agent.run(input));

        assertEquals(1, events.size(), events.toString());
        RunErrorEvent error = assertInstanceOf(RunErrorEvent.class, events.get(0));
        assertTrue(error.message().contains("c1"), error.message());
        assertEquals(0, modelCalls.get());
    }

    @Test
    void emitsToolCallResultForAnInterruptAnswer() {
        // A resume answer must leave a tool result in the transcript, so a later run can
        // tell the answered call apart from one that is still open.
        Tool approval = new Tool("request_approval", "Ask the human to approve",
                new ToolParameters(Map.of("approved", Map.of("type", "boolean")), List.of("approved")));
        AtomicReference<Prompt> captured = new AtomicReference<>();
        RunAgentInput input = new RunAgentInput("t1", "r1", null,
                List.of(new UserMessage("u1", "refund ORD-1001"),
                        assistantToolCallMessage("a1", "c1", "request_approval", "{}")),
                List.of(), List.of(), null,
                List.of(new Resume("c1", ResumeStatus.RESOLVED, Map.of("approved", true))));
        SpringAiAgent agent = SpringAiAgent.builder(ChatClient.create(capturingModel(captured)))
                .messageIdGenerator(() -> "msg-1")
                .interruptTools(List.of(approval))
                .build();

        List<Event> events = collect(agent.run(input));

        ToolCallResultEvent result = (ToolCallResultEvent) events.stream()
                .filter(e -> e.type() == EventType.TOOL_CALL_RESULT)
                .findFirst()
                .orElseThrow();
        assertEquals("c1", result.toolCallId());
        assertEquals(Role.TOOL, result.role());
        assertEquals("{\"approved\":true}", result.content());
        assertNotNull(captured.get(), "the model should have run");
    }

    @Test
    void doesNotRejectAfterARecordedInterruptAnswer() {
        // The emitted TOOL_CALL_RESULT, fed back as the next run's history, answers the
        // call — so a follow-up run is not mistaken for one with an open approval.
        Tool approval = new Tool("request_approval", "Ask the human to approve",
                new ToolParameters(Map.of("approved", Map.of("type", "boolean")), List.of("approved")));
        AtomicReference<Prompt> firstCaptured = new AtomicReference<>();
        var assistant = assistantToolCallMessage("a1", "c1", "request_approval", "{}");
        RunAgentInput first = new RunAgentInput("t1", "r1", null,
                List.of(new UserMessage("u1", "refund ORD-1001"), assistant),
                List.of(), List.of(), null,
                List.of(new Resume("c1", ResumeStatus.RESOLVED, Map.of("approved", true))));
        SpringAiAgent agent = SpringAiAgent.builder(ChatClient.create(capturingModel(firstCaptured)))
                .messageIdGenerator(sequentialIds())
                .interruptTools(List.of(approval))
                .build();
        List<Event> firstEvents = collect(agent.run(first));

        ToolCallResultEvent result = (ToolCallResultEvent) firstEvents.stream()
                .filter(e -> e.type() == EventType.TOOL_CALL_RESULT)
                .findFirst()
                .orElseThrow();

        AtomicReference<Prompt> secondCaptured = new AtomicReference<>();
        RunAgentInput second = new RunAgentInput("t1", "r2", null,
                List.of(new UserMessage("u1", "refund ORD-1001"), assistant,
                        new com.agui.community.core.message.ToolMessage(
                                result.messageId(), result.content(), result.toolCallId()),
                        new UserMessage("u2", "thanks")),
                List.of(), List.of(), null, List.of());
        SpringAiAgent secondAgent = SpringAiAgent.builder(ChatClient.create(capturingModel(secondCaptured)))
                .messageIdGenerator(sequentialIds())
                .interruptTools(List.of(approval))
                .build();
        List<Event> secondEvents = collect(secondAgent.run(second));

        assertTrue(secondEvents.stream().noneMatch(e -> e.type() == EventType.RUN_ERROR),
                secondEvents.toString());
        assertEquals(EventType.RUN_FINISHED, secondEvents.get(secondEvents.size() - 1).type());
        assertNotNull(secondCaptured.get(), "the follow-up run should reach the model");
    }

    @Test
    void doesNotRejectUnansweredCallsToNonInterruptTools() {
        // A plain (client) tool call left without a result is the ordinary frontend-tool
        // path, not an interrupt; it must be forwarded, not turned into an interrupt.
        Tool approval = new Tool("request_approval", "Ask the human to approve",
                new ToolParameters(Map.of("approved", Map.of("type", "boolean")), List.of("approved")));
        AtomicReference<Prompt> captured = new AtomicReference<>();
        RunAgentInput input = new RunAgentInput("t1", "r1", null,
                List.of(new UserMessage("u1", "weather?"),
                        assistantToolCallMessage("a1", "c1", "get_weather", "{\"city\":\"Paris\"}")),
                List.of(), List.of(), null, List.of());
        SpringAiAgent agent = SpringAiAgent.builder(ChatClient.create(capturingModel(captured)))
                .messageIdGenerator(() -> "msg-1")
                .interruptTools(List.of(approval))
                .build();

        List<Event> events = collect(agent.run(input));

        RunFinishedEvent finished = (RunFinishedEvent) events.get(events.size() - 1);
        assertNull(finished.outcome());
        assertNotNull(captured.get(), "the model should have run");
    }

    @Test
    void wrapsTheModelResponseInTheRunLifecycle() {
        ChatClient chatClient = ChatClient.create(streaming(chunk("hello")));
        SpringAiAgent agent = new SpringAiAgent(chatClient, () -> "msg-1");

        List<Event> events = collect(agent.run(INPUT));

        assertEquals(EventType.RUN_STARTED, events.get(0).type());
        assertEquals(EventType.RUN_FINISHED, events.get(events.size() - 1).type());
        assertTrue(events.stream().anyMatch(e -> e.type() == EventType.TEXT_MESSAGE_START));
        assertTrue(events.stream().anyMatch(e -> e.type() == EventType.TEXT_MESSAGE_END));

        String text = events.stream()
                .filter(e -> e instanceof TextMessageContentEvent)
                .map(e -> ((TextMessageContentEvent) e).delta())
                .reduce("", String::concat);
        assertEquals("hello", text);
    }

    @Test
    void streamsTextFromAnAsynchronousModel() {
        ChatModel asyncModel = new ChatModel() {
            @Override
            public ChatResponse call(Prompt prompt) {
                return new ChatResponse(List.of());
            }

            @Override
            public Flux<ChatResponse> stream(Prompt prompt) {
                // Emit on another thread, as a real model (Ollama) does.
                return Flux.just(chunk("Hello "), chunk("world"))
                        .delayElements(java.time.Duration.ofMillis(10));
            }
        };
        SpringAiAgent agent = new SpringAiAgent(ChatClient.create(asyncModel), () -> "msg-1");

        List<Event> events = collect(agent.run(INPUT));

        String text = events.stream()
                .filter(e -> e instanceof TextMessageContentEvent)
                .map(e -> ((TextMessageContentEvent) e).delta())
                .reduce("", String::concat);
        assertEquals("Hello world", text);
    }

    @Test
    void surfacesModelFailureAsRunError() {
        ChatModel failing = new ChatModel() {
            @Override
            public ChatResponse call(Prompt prompt) {
                throw new IllegalStateException("model exploded");
            }

            @Override
            public Flux<ChatResponse> stream(Prompt prompt) {
                return Flux.error(new IllegalStateException("model exploded"));
            }
        };
        SpringAiAgent agent = new SpringAiAgent(ChatClient.create(failing), () -> "msg-1");

        List<Event> events = collect(agent.run(INPUT));
        Event last = events.get(events.size() - 1);

        RunErrorEvent error = assertInstanceOf(RunErrorEvent.class, last);
        assertTrue(error.message().contains("model exploded"), error.message());
    }

    @Test
    void forwardsRunInputToolCallsWithoutExecutingThem() {
        // A client-side tool from the run input. In Spring AI 2.0.0 the advertised tools
        // are carried by the ToolCallingAdvisor rather than on the captured Prompt options,
        // so we verify the agent's contract behaviourally: when the model calls a client
        // tool, the agent surfaces it as TOOL_CALL_* events and does NOT execute it itself.
        Tool tool = new Tool("get_weather", "Get the weather for a city",
                new ToolParameters(Map.of("city", Map.of("type", "string")), List.of("city")));
        ChatModel model = streaming(toolChunk("call-1", "get_weather", "{\"city\":\"Paris\"}"));
        RunAgentInput input = new RunAgentInput("t1", "r1",
                List.of(new UserMessage("m1", "weather?")), List.of(tool));

        SpringAiAgent agent = new SpringAiAgent(ChatClient.create(model), sequentialIds());
        List<Event> events = collect(agent.run(input));

        ToolCallStartEvent start = (ToolCallStartEvent) events.stream()
                .filter(e -> e.type() == EventType.TOOL_CALL_START)
                .findFirst()
                .orElseThrow();
        assertEquals("get_weather", start.toolCallName());
        // The agent must not run a client tool itself (no backend result emitted).
        assertTrue(events.stream().noneMatch(e -> e.type() == EventType.TOOL_CALL_RESULT),
                "client tools must be forwarded, not executed by the agent");
        assertEquals(EventType.RUN_FINISHED, events.get(events.size() - 1).type());
    }

    @Test
    void emitsInitialStateSnapshotAndAdvertisesStateToolWhenSharingEnabled() {
        AtomicReference<Prompt> captured = new AtomicReference<>();
        ChatModel capturing = new ChatModel() {
            @Override
            public ChatResponse call(Prompt prompt) {
                return new ChatResponse(List.of());
            }

            @Override
            public Flux<ChatResponse> stream(Prompt prompt) {
                captured.set(prompt);
                return Flux.just(chunk("ok"));
            }
        };
        RunAgentInput input = new RunAgentInput("t1", "r1", Map.of("count", 1),
                List.of(new UserMessage("m1", "hi")), List.of(), List.of(), null);
        SpringAiAgent agent = SpringAiAgent.builder(ChatClient.create(capturing))
                .messageIdGenerator(() -> "msg-1")
                .shareState(true)
                .build();

        List<Event> events = collect(agent.run(input));

        // Initial snapshot is emitted right after RUN_STARTED.
        assertEquals(EventType.RUN_STARTED, events.get(0).type());
        StateSnapshotEvent snapshot = assertInstanceOf(StateSnapshotEvent.class, events.get(1));
        assertEquals(Map.of("count", 1), snapshot.snapshot());

        // The update_state tool is advertised: the model's prompt references it.
        assertTrue(captured.get().getContents().contains("update_state"), captured.get().getContents());
    }

    @Test
    void emitsNoStateEventsWhenSharingDisabled() {
        ChatClient chatClient = ChatClient.create(streaming(chunk("ok")));
        RunAgentInput input = new RunAgentInput("t1", "r1", Map.of("count", 1),
                List.of(new UserMessage("m1", "hi")), List.of(), List.of(), null);
        SpringAiAgent agent = new SpringAiAgent(chatClient, () -> "msg-1");

        List<Event> events = collect(agent.run(input));

        assertTrue(events.stream().noneMatch(e -> e.type() == EventType.STATE_SNAPSHOT));
    }

    @Test
    void injectsStateIntoThePromptByDefault() {
        AtomicReference<Prompt> captured = new AtomicReference<>();
        RunAgentInput input = new RunAgentInput("t1", "r1", Map.of("count", 7),
                List.of(new UserMessage("m1", "hi")), List.of(), List.of(), null);
        SpringAiAgent agent = SpringAiAgent.builder(ChatClient.create(capturingModel(captured)))
                .messageIdGenerator(() -> "msg-1")
                .shareState(true)
                .build();

        collect(agent.run(input));

        String prompt = captured.get().getContents();
        assertTrue(prompt.contains("count"), prompt);
        assertTrue(prompt.contains("update_state"), prompt);
    }

    @Test
    void usesACustomStatePromptWhenConfigured() {
        AtomicReference<Prompt> captured = new AtomicReference<>();
        RunAgentInput input = new RunAgentInput("t1", "r1", Map.of("count", 7),
                List.of(new UserMessage("m1", "hi")), List.of(), List.of(), null);
        SpringAiAgent agent = SpringAiAgent.builder(ChatClient.create(capturingModel(captured)))
                .messageIdGenerator(() -> "msg-1")
                .shareState(true)
                .statePrompt(state -> "SHARED_STATE_MARKER " + state)
                .build();

        collect(agent.run(input));

        assertTrue(captured.get().getContents().contains("SHARED_STATE_MARKER"), captured.get().getContents());
    }

    @Test
    void emitsStateDeltaWhenConfiguredForDeltaUpdates() {
        ChatModel model = streaming(toolChunk("call-1", "update_state", "{\"state\":{\"count\":2}}"));
        RunAgentInput input = new RunAgentInput("t1", "r1", Map.of("count", 1),
                List.of(new UserMessage("m1", "increment")), List.of(), List.of(), null);
        SpringAiAgent agent = SpringAiAgent.builder(ChatClient.create(model))
                .messageIdGenerator(() -> "msg-1")
                .shareState(true)
                .stateUpdates(SpringAiAgent.StateUpdates.DELTA)
                .build();

        List<Event> events = collect(agent.run(input));

        // Initial baseline is still a snapshot; the model's update becomes a delta.
        assertTrue(events.stream().anyMatch(e -> e.type() == EventType.STATE_SNAPSHOT));
        StateDeltaEvent delta = (StateDeltaEvent) events.stream()
                .filter(e -> e.type() == EventType.STATE_DELTA)
                .findFirst()
                .orElseThrow();
        assertEquals(1, delta.delta().size());
        JsonPatchOperation op = delta.delta().get(0);
        assertEquals("replace", op.op());
        assertEquals("/count", op.path());
        assertEquals(2, ((Number) op.value()).intValue());
    }

    private static ChatResponse toolChunk(String id, String name, String arguments) {
        AssistantMessage message = AssistantMessage.builder()
                .toolCalls(List.of(new AssistantMessage.ToolCall(id, "function", name, arguments)))
                .build();
        return new ChatResponse(List.of(new Generation(message)));
    }

    @Test
    void executesBackendToolEmitsResultAndContinues() {
        ToolCallback weather = backendTool("getWeather", "{\"temperature\":21}");
        ChatModel model = new ChatModel() {
            @Override
            public ChatResponse call(Prompt prompt) {
                return new ChatResponse(List.of());
            }

            @Override
            public Flux<ChatResponse> stream(Prompt prompt) {
                boolean afterToolResult = prompt.getInstructions().stream()
                        .anyMatch(m -> m instanceof ToolResponseMessage);
                if (afterToolResult) {
                    return Flux.just(chunk("It is 21 degrees in Paris."));
                }
                AssistantMessage toolCall = AssistantMessage.builder()
                        .toolCalls(List.of(new AssistantMessage.ToolCall(
                                "call-1", "function", "getWeather", "{\"location\":\"Paris\"}")))
                        .build();
                return Flux.just(new ChatResponse(List.of(new Generation(toolCall))));
            }
        };
        SpringAiAgent agent = SpringAiAgent.builder(ChatClient.create(model))
                .messageIdGenerator(sequentialIds())
                .tools(List.of(weather))
                .build();

        List<Event> events = collect(agent.run(INPUT));

        assertEquals(
                List.of(
                        EventType.RUN_STARTED,
                        EventType.TOOL_CALL_START,
                        EventType.TOOL_CALL_ARGS,
                        EventType.TOOL_CALL_END,
                        EventType.TOOL_CALL_RESULT,
                        EventType.TEXT_MESSAGE_START,
                        EventType.TEXT_MESSAGE_CONTENT,
                        EventType.TEXT_MESSAGE_END,
                        EventType.RUN_FINISHED),
                events.stream().map(Event::type).toList());

        ToolCallResultEvent result = (ToolCallResultEvent) events.stream()
                .filter(e -> e.type() == EventType.TOOL_CALL_RESULT)
                .findFirst()
                .orElseThrow();
        assertEquals("call-1", result.toolCallId());
        assertTrue(result.content().contains("21"), result.content());

        // The result is its own conversation message: role TOOL and a fresh id, distinct
        // from the assistant turn that made the call - so a front end does not overwrite
        // the assistant tool call (and any generative UI rendered from it) with the result.
        assertEquals(Role.TOOL, result.role());
        ToolCallStartEvent start = (ToolCallStartEvent) events.stream()
                .filter(e -> e.type() == EventType.TOOL_CALL_START)
                .findFirst()
                .orElseThrow();
        assertNotEquals(start.parentMessageId(), result.messageId(),
                "tool result must not reuse the assistant message id");
    }

    @Test
    void emitsBackendResultThenStopsWhenAClientToolIsAlsoCalled() {
        ToolCallback weather = backendTool("getWeather", "{\"temperature\":21}");
        ChatModel model = new ChatModel() {
            @Override
            public ChatResponse call(Prompt prompt) {
                return new ChatResponse(List.of());
            }

            @Override
            public Flux<ChatResponse> stream(Prompt prompt) {
                AssistantMessage toolCalls = AssistantMessage.builder()
                        .toolCalls(List.of(
                                new AssistantMessage.ToolCall("call-1", "function", "getWeather", "{}"),
                                new AssistantMessage.ToolCall("call-2", "function", "showDialog", "{}")))
                        .build();
                return Flux.just(new ChatResponse(List.of(new Generation(toolCalls))));
            }
        };
        // showDialog is a client-side tool from the run input.
        Tool clientTool = new Tool("showDialog", "Show a dialog",
                new ToolParameters(Map.of(), List.of()));
        RunAgentInput input = new RunAgentInput("t1", "r1",
                List.of(new UserMessage("m1", "hi")), List.of(clientTool));
        SpringAiAgent agent = SpringAiAgent.builder(ChatClient.create(model))
                .messageIdGenerator(sequentialIds())
                .tools(List.of(weather))
                .build();

        List<Event> events = collect(agent.run(input));

        // The backend result is emitted, but there is no second (text) turn — the
        // run stops so the front end can run the client tool call.
        assertTrue(events.stream().anyMatch(e -> e.type() == EventType.TOOL_CALL_RESULT));
        assertTrue(events.stream().noneMatch(e -> e.type() == EventType.TEXT_MESSAGE_CONTENT));
        assertEquals(EventType.RUN_FINISHED, events.get(events.size() - 1).type());
    }

    @Test
    void carriesPriorAssistantToolCallsAndToolResultsIntoThePrompt() {
        // A prior turn where the model called a client tool and the front end answered.
        // These must be reconstructed for the model, otherwise it re-issues the same call
        // every turn (the client-tool loop).
        var toolCall = new com.agui.community.core.message.ToolCall(
                "call-1", new com.agui.community.core.message.FunctionCall(
                        "setThemeColor", "{\"themeColor\":\"green\"}"));
        var assistant = new com.agui.community.core.message.AssistantMessage("a1", "", null, List.of(toolCall));
        var toolResult = new com.agui.community.core.message.ToolMessage(
                "tr1", "Changing theme color to green", "call-1");

        AtomicReference<Prompt> captured = new AtomicReference<>();
        RunAgentInput input = new RunAgentInput("t1", "r1",
                List.of(new UserMessage("u1", "Set the theme to green"), assistant, toolResult), List.of());
        SpringAiAgent agent = new SpringAiAgent(ChatClient.create(capturingModel(captured)), () -> "msg-1");

        collect(agent.run(input));

        List<org.springframework.ai.chat.messages.Message> sent = captured.get().getInstructions();
        // The assistant turn keeps its tool call...
        boolean hasToolCall = sent.stream()
                .filter(m -> m instanceof AssistantMessage)
                .map(m -> (AssistantMessage) m)
                .flatMap(m -> m.getToolCalls().stream())
                .anyMatch(call -> "setThemeColor".equals(call.name()));
        assertTrue(hasToolCall, "assistant tool call must be carried into the prompt");
        // ...and the result is a ToolResponseMessage linked by the call id.
        ToolResponseMessage toolResponse = (ToolResponseMessage) sent.stream()
                .filter(m -> m instanceof ToolResponseMessage)
                .findFirst()
                .orElseThrow();
        assertEquals("call-1", toolResponse.getResponses().get(0).id());
    }

    @Test
    void replaysPriorReasoningIntoThePromptAsThinkTags() {
        // Reasoning from a prior turn arrives in history as a ReasoningMessage. It is
        // replayed to the model wrapped in <think>...</think> - the same convention the
        // agent emits reasoning with - so a reasoning turn round-trips symmetrically.
        var reasoning = new com.agui.community.core.message.ReasoningMessage("re1", "weighing the options");

        AtomicReference<Prompt> captured = new AtomicReference<>();
        RunAgentInput input = new RunAgentInput("t1", "r1",
                List.of(new UserMessage("u1", "pick one"), reasoning), List.of());
        SpringAiAgent agent = new SpringAiAgent(ChatClient.create(capturingModel(captured)), () -> "msg-1");

        collect(agent.run(input));

        List<org.springframework.ai.chat.messages.Message> sent = captured.get().getInstructions();
        boolean hasThinkTags = sent.stream()
                .filter(m -> m instanceof AssistantMessage)
                .map(org.springframework.ai.chat.messages.Message::getText)
                .anyMatch(text -> "<think>weighing the options</think>".equals(text));
        assertTrue(hasThinkTags, "prior reasoning must be replayed as a <think> assistant message");
    }

    @Test
    void dropsBlankReasoningFromThePrompt() {
        var reasoning = new com.agui.community.core.message.ReasoningMessage("re1", "   ");

        AtomicReference<Prompt> captured = new AtomicReference<>();
        RunAgentInput input = new RunAgentInput("t1", "r1",
                List.of(new UserMessage("u1", "pick one"), reasoning), List.of());
        SpringAiAgent agent = new SpringAiAgent(ChatClient.create(capturingModel(captured)), () -> "msg-1");

        collect(agent.run(input));

        List<org.springframework.ai.chat.messages.Message> sent = captured.get().getInstructions();
        boolean hasReasoning = sent.stream()
                .filter(m -> m instanceof AssistantMessage)
                .map(org.springframework.ai.chat.messages.Message::getText)
                .anyMatch(text -> text.contains("<think>"));
        assertFalse(hasReasoning, "blank reasoning must not be replayed into the prompt");
    }

    @Test
    void streamsThinkTagReasoningWithRoleAndRoundTripsHistory() {
        // A normal reasoning-model response: <think>planning</think>answer, with the tags
        // split across streaming chunks. The reasoning sub-stream must be surfaced with
        // role "reasoning" (required by the protocol - a client aborts otherwise) and the
        // plain answer must survive as assistant text.
        ChatModel model = streaming(
                chunk("<th"), chunk("ink>plan"), chunk("ning</thi"), chunk("nk>ans"), chunk("wer"));
        SpringAiAgent agent = new SpringAiAgent(ChatClient.create(model), () -> "msg-1");

        List<Event> events = collect(agent.run(INPUT));

        ReasoningMessageStartEvent reasoningStart = (ReasoningMessageStartEvent) events.stream()
                .filter(e -> e.type() == EventType.REASONING_MESSAGE_START)
                .findFirst()
                .orElseThrow();
        assertEquals(Role.REASONING, reasoningStart.role());

        // Reconstruct the conversation history the way a compliant client does: fold the
        // streamed events into messages keyed by their messageId (the Java client is a
        // thin SSE decoder and does not rebuild messages, so this mirrors that step). This
        // is what exposes the id-collision bug: if reasoning and text shared a messageId
        // they would collapse into one "planninganswer" message, losing the answer.
        List<Message> history = reconstructHistory(events);

        var reasoningMsg = history.stream()
                .filter(m -> m instanceof com.agui.community.core.message.ReasoningMessage)
                .findFirst()
                .orElseThrow(() -> new AssertionError("no reasoning message reconstructed: " + history));
        assertEquals("planning", reasoningMsg.content());
        var assistantMsg = history.stream()
                .filter(m -> m instanceof com.agui.community.core.message.AssistantMessage)
                .findFirst()
                .orElseThrow(() -> new AssertionError("no assistant message reconstructed: " + history));
        assertEquals("answer", assistantMsg.content(), "the assistant answer must survive as its own message");
        assertNotEquals(reasoningMsg.id(), assistantMsg.id(), "reasoning and answer must be distinct messages");

        // Second turn: feed the reconstructed history back. It must round-trip (reasoning
        // replayed as <think>...</think>, answer preserved as an assistant message) without
        // aborting the run.
        AtomicReference<Prompt> captured = new AtomicReference<>();
        List<Message> secondMessages = new java.util.ArrayList<>();
        secondMessages.add(new UserMessage("u1", "hi"));
        secondMessages.addAll(history);
        RunAgentInput second = new RunAgentInput("t1", "r2", secondMessages, List.of());
        SpringAiAgent agent2 = new SpringAiAgent(ChatClient.create(capturingModel(captured)), () -> "msg-2");

        List<Event> secondEvents = collect(agent2.run(second));

        assertEquals(EventType.RUN_FINISHED, secondEvents.get(secondEvents.size() - 1).type());
        assertTrue(secondEvents.stream().noneMatch(e -> e.type() == EventType.RUN_ERROR));
        List<String> assistantTexts = captured.get().getInstructions().stream()
                .filter(m -> m instanceof AssistantMessage)
                .map(org.springframework.ai.chat.messages.Message::getText)
                .toList();
        assertTrue(assistantTexts.contains("<think>planning</think>"),
                "reasoning must be replayed into the second-turn prompt: " + assistantTexts);
        assertTrue(assistantTexts.contains("answer"),
                "the assistant answer must be carried into the second-turn prompt: " + assistantTexts);
    }

    /**
     * Minimal, protocol-faithful reconstruction of conversation history from an AG-UI event
     * stream — the step a compliant client (e.g. the TypeScript HttpAgent) performs before
     * sending history back for the next turn. Messages are keyed by {@code messageId}:
     * {@code REASONING_MESSAGE_*} builds a {@link com.agui.community.core.message.ReasoningMessage}
     * and {@code TEXT_MESSAGE_*} an {@link com.agui.community.core.message.AssistantMessage},
     * appended in first-seen order. Deliberately generic (keyed only by id), so a shared id
     * between reasoning and text collapses them into one message.
     */
    private static List<Message> reconstructHistory(List<Event> events) {
        Map<String, StringBuilder> reasoning = new LinkedHashMap<>();
        Map<String, StringBuilder> text = new LinkedHashMap<>();
        Map<String, Boolean> isReasoning = new LinkedHashMap<>();
        for (Event event : events) {
            if (event instanceof ReasoningMessageStartEvent e) {
                reasoning.computeIfAbsent(e.messageId(), id -> new StringBuilder());
                isReasoning.putIfAbsent(e.messageId(), true);
            } else if (event instanceof ReasoningMessageContentEvent e) {
                reasoning.computeIfAbsent(e.messageId(), id -> new StringBuilder()).append(e.delta());
                isReasoning.putIfAbsent(e.messageId(), true);
            } else if (event instanceof TextMessageStartEvent e) {
                text.computeIfAbsent(e.messageId(), id -> new StringBuilder());
                isReasoning.putIfAbsent(e.messageId(), false);
            } else if (event instanceof TextMessageContentEvent e) {
                text.computeIfAbsent(e.messageId(), id -> new StringBuilder()).append(e.delta());
                isReasoning.putIfAbsent(e.messageId(), false);
            }
        }
        List<Message> messages = new java.util.ArrayList<>();
        for (Map.Entry<String, Boolean> entry : isReasoning.entrySet()) {
            String id = entry.getKey();
            if (entry.getValue()) {
                messages.add(new com.agui.community.core.message.ReasoningMessage(
                        id, reasoning.getOrDefault(id, new StringBuilder()).toString()));
            } else {
                messages.add(new com.agui.community.core.message.AssistantMessage(
                        id, text.getOrDefault(id, new StringBuilder()).toString()));
            }
        }
        return messages;
    }

    @Test
    void executesChatClientDefaultToolsWhenTheAdapterDrivesTheLoop() {
        // Backend tool registered directly on the ChatClient via defaultTools(...), the
        // documented Spring AI configuration - not through SpringAiAgent.Builder.tools().
        // Adding a front-end tool makes the adapter take over the tool loop and suppress
        // the ChatClient's own execution; it must still run the ChatClient's backend tool
        // rather than leaking it to the front end.
        ToolCallback weather = backendTool("getWeather", "{\"temperature\":21}");
        ChatModel model = new ChatModel() {
            @Override
            public ChatResponse call(Prompt prompt) {
                return new ChatResponse(List.of());
            }

            @Override
            public Flux<ChatResponse> stream(Prompt prompt) {
                boolean afterToolResult = prompt.getInstructions().stream()
                        .anyMatch(m -> m instanceof ToolResponseMessage);
                if (afterToolResult) {
                    return Flux.just(chunk("It is 21 degrees in Paris."));
                }
                return Flux.just(toolChunk("call-1", "getWeather", "{\"location\":\"Paris\"}"));
            }
        };
        ChatClient chatClient = ChatClient.builder(model).defaultTools(weather).build();
        // A front-end tool triggers the adapter's execution-suppression branch.
        Tool clientTool = new Tool("showDialog", "Show a dialog",
                new ToolParameters(Map.of(), List.of()));
        RunAgentInput input = new RunAgentInput("t1", "r1",
                List.of(new UserMessage("m1", "weather in Paris?")), List.of(clientTool));
        SpringAiAgent agent = SpringAiAgent.builder(chatClient).messageIdGenerator(sequentialIds()).build();

        List<Event> events = collect(agent.run(input));

        // The ChatClient's backend tool executed and its result was emitted (not left for
        // the front end), and the model continued to a text answer.
        ToolCallResultEvent result = (ToolCallResultEvent) events.stream()
                .filter(e -> e.type() == EventType.TOOL_CALL_RESULT)
                .findFirst()
                .orElseThrow();
        assertEquals("call-1", result.toolCallId());
        assertTrue(result.content().contains("21"), result.content());
        assertTrue(events.stream().anyMatch(e -> e.type() == EventType.TEXT_MESSAGE_CONTENT));
    }

    @Test
    void executesChatClientDefaultToolsWhenSharedStateDrivesTheLoop() {
        // Enabling shared state also makes the adapter take over the tool loop (the
        // update_state tool is advertised), so the ChatClient's backend tools must still
        // be executed even with no front-end tools present.
        ToolCallback weather = backendTool("getWeather", "{\"temperature\":21}");
        ChatModel model = new ChatModel() {
            @Override
            public ChatResponse call(Prompt prompt) {
                return new ChatResponse(List.of());
            }

            @Override
            public Flux<ChatResponse> stream(Prompt prompt) {
                boolean afterToolResult = prompt.getInstructions().stream()
                        .anyMatch(m -> m instanceof ToolResponseMessage);
                if (afterToolResult) {
                    return Flux.just(chunk("done"));
                }
                return Flux.just(toolChunk("call-1", "getWeather", "{}"));
            }
        };
        ChatClient chatClient = ChatClient.builder(model).defaultTools(weather).build();
        RunAgentInput input = new RunAgentInput("t1", "r1", Map.of("count", 1),
                List.of(new UserMessage("m1", "hi")), List.of(), List.of(), null);
        SpringAiAgent agent = SpringAiAgent.builder(chatClient)
                .messageIdGenerator(sequentialIds())
                .shareState(true)
                .build();

        List<Event> events = collect(agent.run(input));

        ToolCallResultEvent result = (ToolCallResultEvent) events.stream()
                .filter(e -> e.type() == EventType.TOOL_CALL_RESULT)
                .findFirst()
                .orElseThrow();
        assertEquals("call-1", result.toolCallId());
        assertTrue(result.content().contains("21"), result.content());
    }

    @Test
    void doesNotEmitMessagesSnapshotByDefault() {
        SpringAiAgent agent = new SpringAiAgent(ChatClient.create(streaming(chunk("hi"))), () -> "m1");

        List<Event> events = collect(agent.run(INPUT));

        assertTrue(events.stream().noneMatch(e -> e.type() == EventType.MESSAGES_SNAPSHOT));
    }

    @Test
    void emitsMessagesSnapshotOfTheProducedConversationWhenEnabled() {
        SpringAiAgent agent = SpringAiAgent.builder(
                        ChatClient.create(streaming(chunk("Hello "), chunk("world"))))
                .messageIdGenerator(() -> "assist-1")
                .emitMessagesSnapshot(true)
                .build();
        RunAgentInput input = new RunAgentInput("t1", "r1",
                List.of(new UserMessage("u1", "hi")), List.of());

        List<Event> events = collect(agent.run(input));

        // The snapshot is emitted once, just before RUN_FINISHED.
        List<EventType> types = events.stream().map(Event::type).toList();
        assertEquals(1, types.stream().filter(t -> t == EventType.MESSAGES_SNAPSHOT).count());
        assertTrue(types.indexOf(EventType.MESSAGES_SNAPSHOT) < types.indexOf(EventType.RUN_FINISHED),
                types.toString());

        MessagesSnapshotEvent snapshot = (MessagesSnapshotEvent) events.stream()
                .filter(e -> e.type() == EventType.MESSAGES_SNAPSHOT)
                .findFirst()
                .orElseThrow();
        List<Message> messages = snapshot.messages();
        // The run input's user message, then the assistant message produced this run.
        assertEquals(2, messages.size());
        assertInstanceOf(UserMessage.class, messages.get(0));
        com.agui.community.core.message.AssistantMessage assistant =
                (com.agui.community.core.message.AssistantMessage) messages.get(1);
        assertEquals("assist-1", assistant.id());
        assertEquals("Hello world", assistant.content());
    }

    @Test
    void messagesSnapshotIncludesToolCallsAndResults() {
        ToolCallback weather = backendTool("getWeather", "{\"temperature\":21}");
        ChatModel model = new ChatModel() {
            @Override
            public ChatResponse call(Prompt prompt) {
                return new ChatResponse(List.of());
            }

            @Override
            public Flux<ChatResponse> stream(Prompt prompt) {
                boolean afterToolResult = prompt.getInstructions().stream()
                        .anyMatch(m -> m instanceof ToolResponseMessage);
                if (afterToolResult) {
                    return Flux.just(chunk("It is 21 degrees in Paris."));
                }
                return Flux.just(toolChunk("call-1", "getWeather", "{\"location\":\"Paris\"}"));
            }
        };
        SpringAiAgent agent = SpringAiAgent.builder(ChatClient.create(model))
                .messageIdGenerator(sequentialIds())
                .tools(List.of(weather))
                .emitMessagesSnapshot(true)
                .build();

        List<Event> events = collect(agent.run(INPUT));

        MessagesSnapshotEvent snapshot = (MessagesSnapshotEvent) events.stream()
                .filter(e -> e.type() == EventType.MESSAGES_SNAPSHOT)
                .findFirst()
                .orElseThrow();
        List<Message> messages = snapshot.messages();

        // An assistant message carrying the getWeather tool call...
        boolean hasToolCall = messages.stream()
                .filter(m -> m instanceof com.agui.community.core.message.AssistantMessage)
                .map(m -> (com.agui.community.core.message.AssistantMessage) m)
                .anyMatch(a -> Objects.nonNull(a.toolCalls()) && a.toolCalls().stream()
                        .anyMatch(tc -> "getWeather".equals(tc.function().name())));
        assertTrue(hasToolCall, messages.toString());
        // ...the backend tool result as a tool message...
        assertTrue(messages.stream().anyMatch(m -> m instanceof com.agui.community.core.message.ToolMessage),
                messages.toString());
        // ...and the model's final answer as an assistant text message.
        boolean hasFinalText = messages.stream()
                .filter(m -> m instanceof com.agui.community.core.message.AssistantMessage)
                .map(m -> ((com.agui.community.core.message.AssistantMessage) m).content())
                .anyMatch(c -> Objects.nonNull(c) && c.contains("21 degrees"));
        assertTrue(hasFinalText, messages.toString());
    }

    @Test
    void rejectsAnUnansweredInterruptCallInAConsecutiveAssistantMessage() {
        // One assistant turn can be persisted as consecutive assistant messages (text,
        // then a tool-call message). The scan walks the whole history, so a call in the
        // earlier message of the trailing turn is still seen.
        Tool approval = new Tool("request_approval", "Ask the human to approve",
                new ToolParameters(Map.of("approved", Map.of("type", "boolean")), List.of("approved")));
        AtomicInteger modelCalls = new AtomicInteger();
        ChatModel model = new ChatModel() {
            @Override
            public ChatResponse call(Prompt prompt) {
                modelCalls.incrementAndGet();
                return new ChatResponse(List.of());
            }

            @Override
            public Flux<ChatResponse> stream(Prompt prompt) {
                modelCalls.incrementAndGet();
                return Flux.just(chunk("ok"));
            }
        };
        RunAgentInput input = new RunAgentInput("t1", "r1", null,
                List.of(new UserMessage("u1", "refund"),
                        new com.agui.community.core.message.AssistantMessage("a1", "Let me check."),
                        assistantToolCallMessage("a2", "c1", "request_approval", "{}")),
                List.of(), List.of(), null, List.of());
        SpringAiAgent agent = SpringAiAgent.builder(ChatClient.create(model))
                .messageIdGenerator(sequentialIds())
                .interruptTools(List.of(approval))
                .build();

        List<Event> events = collect(agent.run(input));

        assertEquals(1, events.size(), events.toString());
        RunErrorEvent error = assertInstanceOf(RunErrorEvent.class, events.get(0));
        assertTrue(error.message().contains("c1"), error.message());
        assertEquals(0, modelCalls.get());
    }

    @Test
    void aSingleResumeEntryDoesNotAnswerTwoCallsThatReuseAnId() {
        // Two distinct interrupt calls with the same id are two calls. One resume entry
        // answers one of them; the other stays open and the run is rejected.
        Tool approval = new Tool("request_approval", "Ask the human to approve",
                new ToolParameters(Map.of("approved", Map.of("type", "boolean")), List.of("approved")));
        AtomicInteger modelCalls = new AtomicInteger();
        ChatModel model = new ChatModel() {
            @Override
            public ChatResponse call(Prompt prompt) {
                modelCalls.incrementAndGet();
                return new ChatResponse(List.of());
            }

            @Override
            public Flux<ChatResponse> stream(Prompt prompt) {
                modelCalls.incrementAndGet();
                return Flux.just(chunk("ok"));
            }
        };
        var assistant = new com.agui.community.core.message.AssistantMessage("a1", "", null,
                List.of(
                        new com.agui.community.core.message.ToolCall("call_0",
                                new com.agui.community.core.message.FunctionCall("request_approval", "{}")),
                        new com.agui.community.core.message.ToolCall("call_0",
                                new com.agui.community.core.message.FunctionCall("request_approval", "{}"))));
        RunAgentInput input = new RunAgentInput("t1", "r1", null,
                List.of(new UserMessage("u1", "refund"), assistant), List.of(), List.of(), null,
                List.of(new Resume("call_0", ResumeStatus.RESOLVED, Map.of("approved", true))));
        SpringAiAgent agent = SpringAiAgent.builder(ChatClient.create(model))
                .messageIdGenerator(sequentialIds())
                .interruptTools(List.of(approval))
                .build();

        List<Event> events = collect(agent.run(input));

        assertEquals(1, events.size(), events.toString());
        RunErrorEvent error = assertInstanceOf(RunErrorEvent.class, events.get(0));
        assertTrue(error.message().contains("call_0"), error.message());
        assertEquals(0, modelCalls.get());
    }

    @Test
    void resubscribingDoesNotAccumulateMessagesInTheSnapshot() {
        // The produced-message list is per subscription, so a second subscription must not
        // see resume-result messages the first one appended.
        Tool approval = new Tool("request_approval", "Ask the human to approve",
                new ToolParameters(Map.of("approved", Map.of("type", "boolean")), List.of("approved")));
        AtomicReference<Prompt> captured = new AtomicReference<>();
        RunAgentInput input = new RunAgentInput("t1", "r1", null,
                List.of(new UserMessage("u1", "refund"),
                        assistantToolCallMessage("a1", "c1", "request_approval", "{}")),
                List.of(), List.of(), null,
                List.of(new Resume("c1", ResumeStatus.RESOLVED, Map.of("approved", true))));
        SpringAiAgent agent = SpringAiAgent.builder(ChatClient.create(capturingModel(captured)))
                .messageIdGenerator(sequentialIds())
                .interruptTools(List.of(approval))
                .emitMessagesSnapshot(true)
                .build();
        var publisher = agent.run(input);

        List<Event> first = collect(publisher);
        List<Event> second = collect(publisher);

        MessagesSnapshotEvent firstSnapshot = (MessagesSnapshotEvent) first.stream()
                .filter(e -> e.type() == EventType.MESSAGES_SNAPSHOT)
                .findFirst()
                .orElseThrow();
        MessagesSnapshotEvent secondSnapshot = (MessagesSnapshotEvent) second.stream()
                .filter(e -> e.type() == EventType.MESSAGES_SNAPSHOT)
                .findFirst()
                .orElseThrow();
        // Message ids are generated per subscription, so compare the produced shape
        // rather than the exact messages: a doubled list would show up as a size mismatch.
        assertEquals(4, firstSnapshot.messages().size(), firstSnapshot.messages().toString());
        assertEquals(firstSnapshot.messages().size(), secondSnapshot.messages().size(),
                secondSnapshot.messages().toString());
    }

    @Test
    void aResultForALaterNonInterruptCallDoesNotClearAnInterruptThatReusesTheId() {
        // An unanswered request_approval with id call_0, then an ordinary get_weather call
        // with the same id and a result meant for it. The result must not clear the
        // approval, which is still open.
        Tool approval = new Tool("request_approval", "Ask the human to approve",
                new ToolParameters(Map.of("approved", Map.of("type", "boolean")), List.of("approved")));
        AtomicInteger modelCalls = new AtomicInteger();
        ChatModel model = new ChatModel() {
            @Override
            public ChatResponse call(Prompt prompt) {
                modelCalls.incrementAndGet();
                return new ChatResponse(List.of());
            }

            @Override
            public Flux<ChatResponse> stream(Prompt prompt) {
                modelCalls.incrementAndGet();
                return Flux.just(chunk("ok"));
            }
        };
        RunAgentInput input = new RunAgentInput("t1", "r1", null,
                List.of(new UserMessage("u1", "refund"),
                        assistantToolCallMessage("a1", "call_0", "request_approval", "{}"),
                        assistantToolCallMessage("a2", "call_0", "get_weather", "{\"city\":\"Paris\"}"),
                        new com.agui.community.core.message.ToolMessage("tr1", "sunny", "call_0")),
                List.of(), List.of(), null, List.of());
        SpringAiAgent agent = SpringAiAgent.builder(ChatClient.create(model))
                .messageIdGenerator(sequentialIds())
                .interruptTools(List.of(approval))
                .build();

        List<Event> events = collect(agent.run(input));

        assertEquals(1, events.size(), events.toString());
        RunErrorEvent error = assertInstanceOf(RunErrorEvent.class, events.get(0));
        assertTrue(error.message().contains("call_0"), error.message());
        assertEquals(0, modelCalls.get());
    }

    @Test
    void doesNotDuplicateAResumeAnswerAlreadyRecordedInHistory() {
        // A retry may carry the answer both in history (as a tool message) and in resume.
        // The model prompt must contain a single response for the call, not two.
        Tool approval = new Tool("request_approval", "Ask the human to approve",
                new ToolParameters(Map.of("approved", Map.of("type", "boolean")), List.of("approved")));
        AtomicReference<Prompt> captured = new AtomicReference<>();
        RunAgentInput input = new RunAgentInput("t1", "r1", null,
                List.of(new UserMessage("u1", "refund"),
                        assistantToolCallMessage("a1", "c1", "request_approval", "{}"),
                        new com.agui.community.core.message.ToolMessage(
                                "tr1", "{\"approved\":true}", "c1")),
                List.of(), List.of(), null,
                List.of(new Resume("c1", ResumeStatus.RESOLVED, Map.of("approved", true))));
        SpringAiAgent agent = SpringAiAgent.builder(ChatClient.create(capturingModel(captured)))
                .messageIdGenerator(() -> "msg-1")
                .interruptTools(List.of(approval))
                .build();

        collect(agent.run(input));

        long responsesForC1 = captured.get().getInstructions().stream()
                .filter(ToolResponseMessage.class::isInstance)
                .map(ToolResponseMessage.class::cast)
                .flatMap(message -> message.getResponses().stream())
                .filter(response -> "c1".equals(response.id()))
                .count();
        assertEquals(1, responsesForC1, "the answer must reach the prompt once");
    }

    private static Supplier<String> sequentialIds() {
        AtomicInteger counter = new AtomicInteger();
        return () -> "m" + counter.incrementAndGet();
    }

    private static com.agui.community.core.message.AssistantMessage assistantToolCallMessage(
            String messageId, String toolCallId, String toolName, String arguments) {
        return new com.agui.community.core.message.AssistantMessage(messageId, "", null,
                List.of(new com.agui.community.core.message.ToolCall(toolCallId,
                        new com.agui.community.core.message.FunctionCall(toolName, arguments))));
    }

    private static ToolCallback backendTool(String name, String result) {
        return new ToolCallback() {
            @Override
            public ToolDefinition getToolDefinition() {
                return ToolDefinition.builder()
                        .name(name)
                        .description("test backend tool")
                        .inputSchema("{\"type\":\"object\",\"properties\":{}}")
                        .build();
            }

            @Override
            public String call(String toolInput) {
                return result;
            }

            @Override
            public String call(String toolInput, ToolContext toolContext) {
                return result;
            }
        };
    }

    private static ChatModel capturingModel(AtomicReference<Prompt> captured) {
        return new ChatModel() {
            @Override
            public ChatResponse call(Prompt prompt) {
                return new ChatResponse(List.of());
            }

            @Override
            public Flux<ChatResponse> stream(Prompt prompt) {
                captured.set(prompt);
                return Flux.just(chunk("ok"));
            }
        };
    }

    private static List<Event> collect(java.util.concurrent.Flow.Publisher<Event> publisher) {
        return JdkFlowAdapter.flowPublisherToFlux(publisher).collectList().block();
    }

    private static ChatResponse chunk(String text) {
        return new ChatResponse(List.of(new Generation(new AssistantMessage(text))));
    }

    private static ChatModel streaming(ChatResponse... chunks) {
        return new ChatModel() {
            @Override
            public ChatResponse call(Prompt prompt) {
                return chunks.length > 0 ? chunks[chunks.length - 1] : new ChatResponse(List.of());
            }

            @Override
            public Flux<ChatResponse> stream(Prompt prompt) {
                return Flux.fromArray(chunks);
            }
        };
    }
}
