package com.agui.community.client;

import com.agui.community.core.event.Event;
import com.agui.community.core.event.RunFinishedEvent;
import com.agui.community.core.event.RunStartedEvent;
import com.agui.community.core.event.ToolCallResultEvent;
import com.agui.community.core.event.ToolCallStartEvent;
import com.agui.community.core.interrupt.CancelledOutcome;
import com.agui.community.core.interrupt.SuccessOutcome;
import com.agui.community.core.message.AssistantMessage;
import com.agui.community.core.message.Message;
import com.agui.community.core.message.ToolMessage;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;

/** Frontend tools that the application must answer before continuing a thread. */
public final class PendingToolCalls {
    private PendingToolCalls() {}

    /**
     * Uses a nonempty success declaration or derives unanswered calls from the latest
     * run. An interrupted run can also have pending calls. A cancelled run waits for none.
     *
     * @param events expanded events delivered by {@link HttpAgent}, in order through RUN_FINISHED
     * @return unanswered call IDs in call order
     * @throws IllegalArgumentException if the stream does not end with RUN_FINISHED
     */
    public static List<String> from(Iterable<? extends Event> events) {
        var started = new LinkedHashSet<String>();
        var answered = new HashSet<String>();
        Event last = null;
        for (Event event : events) {
            last = event;
            if (event instanceof RunStartedEvent) {
                started.clear();
                answered.clear();
            } else if (event instanceof ToolCallStartEvent call) {
                started.add(call.toolCallId());
            } else if (event instanceof ToolCallResultEvent result) {
                answered.add(result.toolCallId());
            }
        }
        if (!(last instanceof RunFinishedEvent finished)) {
            throw new IllegalArgumentException("Expected events through RUN_FINISHED");
        }
        if (finished.outcome() instanceof CancelledOutcome) return List.of();
        if (finished.outcome() instanceof SuccessOutcome success
                && success.pendingToolCallIds() != null && !success.pendingToolCallIds().isEmpty()) {
            return success.pendingToolCallIds();
        }
        started.removeAll(answered);
        return List.copyOf(started);
    }

    /**
     * Checks the next input's conversation history. Failures and declines count as answers.
     *
     * @param pending IDs returned by {@link #from}
     * @param messages messages to be sent on the next run
     * @throws IllegalArgumentException if a pending call lacks a corresponding tool message
     */
    public static void requireAnswered(List<String> pending, List<? extends Message> messages) {
        var answered = new HashSet<String>();
        for (Message message : messages) {
            if (message instanceof ToolMessage tool) {
                answered.add(tool.toolCallId());
            } else if (message instanceof AssistantMessage assistant && assistant.toolCalls() != null) {
                // An earlier turn may have used the same call ID.
                assistant.toolCalls().forEach(call -> answered.remove(call.id()));
            }
        }
        var missing = new LinkedHashSet<>(pending);
        missing.removeAll(answered);
        if (!missing.isEmpty()) {
            throw new IllegalArgumentException("Missing tool messages for pending calls " + missing);
        }
    }
}
