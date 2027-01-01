package com.agui.community.client;

import static org.junit.jupiter.api.Assertions.*;

import com.agui.community.core.event.Event;
import com.agui.community.core.event.RunFinishedEvent;
import com.agui.community.core.event.RunStartedEvent;
import com.agui.community.core.event.ToolCallEndEvent;
import com.agui.community.core.event.ToolCallResultEvent;
import com.agui.community.core.event.ToolCallStartEvent;
import com.agui.community.core.interrupt.CancelledOutcome;
import com.agui.community.core.interrupt.Interrupt;
import com.agui.community.core.interrupt.InterruptOutcome;
import com.agui.community.core.interrupt.Resume;
import com.agui.community.core.interrupt.ResumeStatus;
import com.agui.community.core.interrupt.RunOutcome;
import com.agui.community.core.interrupt.SuccessOutcome;
import com.agui.community.core.message.AssistantMessage;
import com.agui.community.core.message.FunctionCall;
import com.agui.community.core.message.ToolCall;
import com.agui.community.core.message.ToolMessage;
import com.agui.community.core.message.UserMessage;
import java.util.List;
import org.junit.jupiter.api.Test;

class ContinuationTest {
    // 1.0 basic/patterns/interrupt-resume, Resuming: answer or explicitly abandon each ID.
    private final InterruptOutcome previous = new InterruptOutcome(List.of(
            new Interrupt("a", "approval", "Continue?"), new Interrupt("b", "review", "Ready?")));
    private final Resume answer = new Resume("a", ResumeStatus.RESOLVED, true);

    @Test
    void coversEveryInterruptInAnyOrder() {
        ResumeCoverage.require(previous, List.of(new Resume("b", ResumeStatus.RESOLVED, false), answer));
    }

    @Test
    void explicitCancellationCoversAnInterrupt() {
        ResumeCoverage.require(previous, List.of(answer, new Resume("b", ResumeStatus.CANCELLED, null)));
    }

    @Test
    void omittedEntryAndAbsentListFailBeforeSending() {
        var missing = assertThrows(IllegalArgumentException.class,
                () -> ResumeCoverage.require(previous, List.of(answer)));
        assertTrue(missing.getMessage().contains("b"));
        assertThrows(IllegalArgumentException.class, () -> ResumeCoverage.require(previous, null));
    }

    @Test
    void rejectsUnknownAndDuplicateInterrupts() {
        var unknown = assertThrows(IllegalArgumentException.class, () -> ResumeCoverage.require(previous,
                List.of(answer, new Resume("unknown", ResumeStatus.CANCELLED, null))));
        assertTrue(unknown.getMessage().contains("unknown"));
        assertThrows(IllegalArgumentException.class, () -> ResumeCoverage.require(previous,
                List.of(answer, answer, new Resume("b", ResumeStatus.RESOLVED, true))));
    }

    // 1.0 events/tool-calls, Frontend tools: only a nonempty list replaces stream derivation.
    private static RunFinishedEvent finish(RunOutcome outcome) {
        return new RunFinishedEvent("t", "r", outcome, null, null, null);
    }

    @Test
    void usesDeclaredPendingIdsInOrder() {
        var ids = List.of("z", "a");
        assertEquals(ids, PendingToolCalls.from(List.of(finish(new SuccessOutcome(ids)))));
    }

    @Test
    void derivesCallsOnAbsentEmptyAndInterruptedOutcomes() {
        for (var end : List.of(finish(null), finish(new SuccessOutcome()),
                finish(new SuccessOutcome(List.of())), finish(previous))) {
            List<Event> events = List.of(new RunStartedEvent("t", "r"),
                    new ToolCallStartEvent("z", "first"), new ToolCallEndEvent("z"),
                    new ToolCallStartEvent("b", "backend"), new ToolCallEndEvent("b"),
                    new ToolCallResultEvent("result", "b", "ok"),
                    new ToolCallStartEvent("a", "last"), new ToolCallEndEvent("a"), end);
            assertEquals(List.of("z", "a"), PendingToolCalls.from(events));
        }
    }

    @Test
    void onlyLatestFinishedRunCounts() {
        assertEquals(List.of(), PendingToolCalls.from(List.of(
                new RunStartedEvent("t", "old"), new ToolCallStartEvent("old", "f"),
                new ToolCallEndEvent("old"), new RunFinishedEvent("t", "old"),
                new RunStartedEvent("t", "r"), finish(null))));
        assertThrows(IllegalArgumentException.class, () -> PendingToolCalls.from(List.of(
                finish(null), new RunStartedEvent("t", "next"))));
    }

    @Test
    void cancelledRunWaitsForNothing() {
        // 1.0 events/lifecycle, Cancelled runs.
        assertEquals(List.of(), PendingToolCalls.from(List.of(new ToolCallStartEvent("a", "f"),
                new ToolCallEndEvent("a"), finish(new CancelledOutcome()))));
    }

    @Test
    void requiresAToolMessagePerCallIncludingDeclines() {
        var ids = List.of("a", "b");
        var result = new ToolMessage("first", "ok", "a");
        var error = assertThrows(IllegalArgumentException.class,
                () -> PendingToolCalls.requireAnswered(ids, List.of(result, new UserMessage("b", "skip"))));
        assertTrue(error.getMessage().contains("b"));
        PendingToolCalls.requireAnswered(ids, List.of(result, new ToolMessage("second", "", "b", "declined")));
    }

    @Test
    void earlierResultCannotAnswerAReusedId() {
        var old = new ToolMessage("first", "old", "a");
        var current = new AssistantMessage("next", null, null, List.of(new ToolCall("a", new FunctionCall("f", "{}"))));
        assertThrows(IllegalArgumentException.class,
                () -> PendingToolCalls.requireAnswered(List.of("a"), List.of(old, current)));
        PendingToolCalls.requireAnswered(List.of("a"), List.of(old, current, new ToolMessage("second", "ok", "a")));
    }
}
