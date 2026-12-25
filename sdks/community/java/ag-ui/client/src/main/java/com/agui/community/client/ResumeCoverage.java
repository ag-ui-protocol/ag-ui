package com.agui.community.client;

import com.agui.community.core.interrupt.InterruptOutcome;
import com.agui.community.core.interrupt.Resume;
import java.util.LinkedHashSet;
import java.util.List;

/** Checks interrupt IDs before the application sends a continuation to {@link HttpAgent}. */
public final class ResumeCoverage {
    private ResumeCoverage() {}

    /**
     * Requires exactly one resolved or explicitly cancelled entry per interrupt.
     * The application decides expiry and validates answer payloads.
     *
     * @param previous the latest interrupted outcome on this thread
     * @param resume entries on the next input, or null when omitted
     * @throws IllegalArgumentException for unknown, repeated or missing interrupt IDs
     */
    public static void require(InterruptOutcome previous, List<Resume> resume) {
        var missing = new LinkedHashSet<String>();
        previous.interrupts().forEach(interrupt -> missing.add(interrupt.id()));
        if (resume != null) {
            for (Resume entry : resume) {
                if (!missing.remove(entry.interruptId())) {
                    throw new IllegalArgumentException("Unknown or repeated interrupt ID " + entry.interruptId());
                }
            }
        }
        if (!missing.isEmpty()) {
            throw new IllegalArgumentException("Missing resume entries for interrupts " + missing);
        }
    }
}
