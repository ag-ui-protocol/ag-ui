"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  CopilotChat,
  CopilotSidebar,
  useAgent,
  type CopilotChatProps,
  type CopilotSidebarProps,
} from "@copilotkit/react-core/v2";
import { observeBytePlusRun, requestBytePlusStop } from "@/lib/byteplus-stop";

function StopBoundary(
  props: { agentId: string } & (
    | { mode: "chat"; chat: CopilotChatProps }
    | { mode: "sidebar"; sidebar: CopilotSidebarProps }
  ),
) {
  const { agentId } = props;
  const { agent } = useAgent({ agentId });
  const observed = observeBytePlusRun(agent);
  const { current: run, disconnected } = useSyncExternalStore(
    observed.subscribe,
    observed.getSnapshot,
    observed.getSnapshot,
  );
  const pending = useRef<Promise<void> | undefined>(undefined);
  const [status, setStatus] = useState<"requested" | "failed" | null>(null);

  useEffect(() => {
    pending.current = undefined;
    const subscription = agent.subscribe({
      onRunStartedEvent: () => {
        pending.current = undefined;
        setStatus(null);
      },
      onRunFinishedEvent: () => {
        if (observed.current) return;
        pending.current = undefined;
        setStatus(null);
      },
    });
    return () => subscription.unsubscribe();
  }, [agent, observed]);

  const stop = () => {
    const scope = observed.current;
    if (pending.current) return;
    if (!scope) {
      setStatus("failed");
      return;
    }
    const submission = requestBytePlusStop(agentId, scope)
      .then(() => {
        if (observed.current === scope) setStatus("requested");
      })
      .catch(() => {
        if (observed.current === scope) setStatus("failed");
      })
      .finally(() => {
        if (pending.current === submission) pending.current = undefined;
      });
    pending.current = submission;
  };

  return (
    <>
      {run && disconnected && (
        <div role="status">
          The run stream is disconnected. Native completion is not confirmed.
          <button type="button" onClick={stop}>
            Stop disconnected run
          </button>
        </div>
      )}
      {run && status && (
        <div role={status === "failed" ? "alert" : "status"}>
          {status === "failed"
            ? "Stop submission failed or its response was lost. Cancellation is not confirmed."
            : "Cancellation requested. Native acknowledgement is not yet confirmed."}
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
