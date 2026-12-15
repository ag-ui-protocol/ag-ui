package com.agui.community.core.event;

import java.util.Map;
import java.util.Objects;

/**
 * Signals that a named step within a run has finished. The {@link #stepName()}
 * must match the corresponding {@link StepStartedEvent}.
 *
 * @param stepName  the name of the step (required)
 * @param timestamp the event creation time in epoch milliseconds, or
 *                  {@code null} (optional)
 * @param rawEvent  the original event this was transformed from, or
 *                  {@code null} (optional)
 * @param subagentRunId the producing subagent invocation, or {@code null} for
 *                       output from the parent agent (optional)
 * @param metadata open application metadata, or null when omitted
 * @see <a href="https://docs.ag-ui.com/concepts/events">AG-UI Events</a>
 */
public record StepFinishedEvent(String stepName, Long timestamp, Object rawEvent,
                                String subagentRunId,
                                Map<String, Object> metadata) implements Event {

    /** Retains the previous constructor for callers omitting metadata. */
    public StepFinishedEvent(String stepName, Long timestamp, Object rawEvent,
                             String subagentRunId) {
        this(stepName, timestamp, rawEvent, subagentRunId, null);
    }

    public StepFinishedEvent {
        Objects.requireNonNull(stepName, "stepName must not be null");
    }

    /** Creates an event without subagent attribution using the original signature. */
    public StepFinishedEvent(String stepName, Long timestamp, Object rawEvent) {
        this(stepName, timestamp, rawEvent, null);
    }

    /**
     * Creates a step-finished event from a step name.
     *
     * @param stepName the name of the step
     */
    public StepFinishedEvent(String stepName) {
        this(stepName, null, null);
    }

    @Override
    public EventType type() {
        return EventType.STEP_FINISHED;
    }
}
