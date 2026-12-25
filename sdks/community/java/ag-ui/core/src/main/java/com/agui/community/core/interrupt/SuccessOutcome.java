package com.agui.community.core.interrupt;

import java.util.List;

/**
 * The outcome of a run that completed normally. On the wire this is
 * {@code {"type":"success"}}.
 *
 * @param pendingToolCallIds unanswered frontend call IDs in order. When absent or empty,
 *                           consumers derive pending calls from the stream.
 * @see <a href="https://docs.ag-ui.com/concepts/interrupts">AG-UI Interrupts</a>
 */
public record SuccessOutcome(List<String> pendingToolCallIds) implements RunOutcome {
    public SuccessOutcome {
        if (pendingToolCallIds != null) pendingToolCallIds = List.copyOf(pendingToolCallIds);
    }

    /** No explicit statement about pending frontend tools. */
    public SuccessOutcome() {
        this(null);
    }


    @Override
    public OutcomeType type() {
        return OutcomeType.SUCCESS;
    }
}
