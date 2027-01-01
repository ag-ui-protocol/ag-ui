package com.agui.community.core.interrupt;

/** The run was deliberately cancelled, without a failure or a successful result. */
public record CancelledOutcome() implements RunOutcome {
    @Override
    public OutcomeType type() {
        return OutcomeType.CANCELLED;
    }
}
