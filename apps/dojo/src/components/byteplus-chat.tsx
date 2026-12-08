"use client";

import { useEffect, useRef, useState } from "react";
import {
  CopilotChat,
  CopilotSidebar,
  useAgent,
  type CopilotChatProps,
  type CopilotSidebarProps,
} from "@copilotkit/react-core/v2";
import {
  observeBytePlusRun,
  requestBytePlusStop,
  type BytePlusStopScope,
} from "@/lib/byteplus-stop";

function StopBoundary(
  props: { agentId: string } & (
    | { mode: "chat"; chat: CopilotChatProps }
    | { mode: "sidebar"; sidebar: CopilotSidebarProps }
  ),
) {
  const { agentId } = props;
  const { agent } = useAgent({ agentId });
  const run = useRef<BytePlusStopScope | undefined>(undefined);
  const pending = useRef<Promise<void> | undefined>(undefined);
  const [status, setStatus] = useState<"requested" | "failed" | null>(null);

  useEffect(() => {
    run.current = observeBytePlusRun(agent).current;
    pending.current = undefined;
    const subscription = agent.subscribe({
      onRunStartedEvent: ({ event }) => {
        run.current = { threadId: event.threadId, runId: event.runId };
        pending.current = undefined;
        setStatus(null);
      },
      onRunFinalized: ({ input }) => {
        if (run.current?.runId !== input.runId) return;
        run.current = undefined;
        pending.current = undefined;
        setStatus(null);
      },
    });
    return () => {
      run.current = undefined;
      subscription.unsubscribe();
    };
  }, [agent]);

  const stop = () => {
    const scope = run.current;
    if (pending.current) return;
    if (!scope) {
      setStatus("failed");
      return;
    }
    const submission = requestBytePlusStop(agentId, scope)
      .then(() => {
        if (run.current === scope) setStatus("requested");
      })
      .catch(() => {
        if (run.current === scope) setStatus("failed");
      })
      .finally(() => {
        if (pending.current === submission) pending.current = undefined;
      });
    pending.current = submission;
  };

  return (
    <>
      {status && (
        <div role={status === "failed" ? "alert" : "status"}>
          {status === "failed"
            ? "Stop submission failed or its response was lost. Cancellation is not confirmed; the stream remains attached."
            : "Cancellation requested. Waiting for native acknowledgement."}
          {status === "failed" && (
            <button type="button" onClick={stop}>
              Retry Stop
            </button>
          )}
        </div>
      )}
      {props.mode === "chat" ? (
        <CopilotChat {...props.chat} onStop={stop} />
      ) : (
        <CopilotSidebar {...props.sidebar} onStop={stop} />
      )}
    </>
  );
}

/** Other integrations retain CopilotKit's existing Stop behavior. */
export function DojoCopilotChat({
  integrationId,
  ...props
}: CopilotChatProps & { integrationId: string; agentId: string }) {
  if (integrationId !== "byteplus-managed-agents-typescript")
    return <CopilotChat {...props} />;
  return <StopBoundary agentId={props.agentId} mode="chat" chat={props} />;
}

export function DojoCopilotSidebar({
  integrationId,
  ...props
}: CopilotSidebarProps & { integrationId: string; agentId: string }) {
  if (integrationId !== "byteplus-managed-agents-typescript")
    return <CopilotSidebar {...props} />;
  return (
    <StopBoundary agentId={props.agentId} mode="sidebar" sidebar={props} />
  );
}
