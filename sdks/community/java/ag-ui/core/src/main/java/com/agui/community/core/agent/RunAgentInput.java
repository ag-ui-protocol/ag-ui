package com.agui.community.core.agent;

import com.agui.community.core.interrupt.Resume;
import com.agui.community.core.message.Message;
import com.agui.community.core.tool.Tool;
import java.util.List;
import java.util.Objects;

/**
 * The input payload an AG-UI agent receives for a single run. It bundles the
 * conversation so far together with the tools, context and state available to
 * the agent.
 *
 * @param threadId       the conversation thread id (required)
 * @param runId          the agent run id (required)
 * @param state          the current agent state as a free-form JSON value, or
 *                       {@code null} (optional)
 * @param messages       the conversation messages; never {@code null}
 *                       (copied to an unmodifiable list)
 * @param tools          the tools available to the agent; optional
 *                       (copied to an unmodifiable list)
 * @param context        additional context entries; optional
 *                       (copied to an unmodifiable list)
 * @param forwardedProps free-form properties forwarded to the agent, or
 *                       {@code null} (optional)
 * @param resume         responses to interrupts raised by the previous run,
 *                       resuming a human-in-the-loop pause; optional
 *                       (copied to an unmodifiable list)
 * @param protocolVersion client protocol version, if declared
 * @param parentRunId prior run for a branch, if present
 * @see <a href="https://docs.ag-ui.com/concepts/agents">AG-UI Agents</a>
 * @see <a href="https://docs.ag-ui.com/concepts/interrupts">AG-UI Interrupts</a>
 */
public record RunAgentInput(String threadId, String runId, Object state, List<Message> messages,
                            List<Tool> tools, List<Context> context, Object forwardedProps,
                            List<Resume> resume,
                            String protocolVersion, String parentRunId) {

    /** Retains the previous constructor for callers omitting version and parent run. */
    public RunAgentInput(String threadId, String runId, Object state, List<Message> messages,
                         List<Tool> tools, List<Context> context, Object forwardedProps,
                         List<Resume> resume) {
        this(threadId, runId, state, messages,
                tools == null ? List.of() : tools, context == null ? List.of() : context,
                forwardedProps, resume == null ? List.of() : resume, null, null);
    }

    public RunAgentInput {
        Objects.requireNonNull(threadId, "threadId must not be null");
        Objects.requireNonNull(runId, "runId must not be null");
        messages = Objects.isNull(messages) ? List.of() : List.copyOf(messages);
        tools = tools == null ? null : List.copyOf(tools);
        context = context == null ? null : List.copyOf(context);
        resume = resume == null ? null : List.copyOf(resume);
    }

    /**
     * Creates a run input without any human-in-the-loop {@code resume} entries.
     *
     * @param threadId       the conversation thread id
     * @param runId          the agent run id
     * @param state          the current agent state, or {@code null}
     * @param messages       the conversation messages
     * @param tools          the tools available to the agent
     * @param context        additional context entries
     * @param forwardedProps forwarded properties, or {@code null}
     */
    public RunAgentInput(String threadId, String runId, Object state, List<Message> messages,
                         List<Tool> tools, List<Context> context, Object forwardedProps) {
        this(threadId, runId, state, messages, tools, context, forwardedProps, List.of());
    }

    /**
     * Creates a run input with the conversation messages and tools but no state,
     * context or forwarded properties.
     *
     * @param threadId the conversation thread id
     * @param runId    the agent run id
     * @param messages the conversation messages
     * @param tools    the tools available to the agent
     */
    public RunAgentInput(String threadId, String runId, List<Message> messages, List<Tool> tools) {
        this(threadId, runId, null, messages, tools, List.of(), null, List.of());
    }
}
