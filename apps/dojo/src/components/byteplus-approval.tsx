"use client";

import { useState, useSyncExternalStore } from "react";
import type { AbstractAgent } from "@ag-ui/client";
import {
  CopilotChatConfigurationProvider,
  useAgent,
  useCopilotKit,
  useConfigureSuggestions,
  useInterrupt,
  type CopilotKitCore,
} from "@copilotkit/react-core/v2";
import {
  observeBytePlusApproval,
  requestBytePlusApproval,
  reconnectBytePlusApproval,
} from "@/lib/byteplus-approval";
import { DojoCopilotChat } from "./byteplus-chat";

function ApprovalDecision({
  message,
  input,
  decide,
  onError,
  agent,
  copilotkit,
  interruptId,
}: {
  message: string;
  input: unknown;
  decide(payload: { allow: boolean; denyMessage?: string }): Promise<unknown>;
  onError(): void;
  agent: AbstractAgent;
  copilotkit: CopilotKitCore;
  interruptId: string;
}) {
  const observer = observeBytePlusApproval(agent);
  useSyncExternalStore(
    observer.subscribe,
    observer.getSnapshot,
    observer.getSnapshot,
  );
  const [decision, setDecision] = useState<boolean | null>(null);
  const status = observer.decision(interruptId);
  const send = async (allow: boolean) => {
    if (observer.decision(interruptId)) return;
    setDecision(allow);
    try {
      await requestBytePlusApproval(agent, copilotkit, interruptId, () =>
        decide(
          allow
            ? { allow: true }
            : { allow: false, denyMessage: "Denied explicitly by the user." },
        ),
      );
    } catch {
      onError();
    }
  };
  return (
    <section data-testid="byteplus-approval" className="rounded-xl border p-5">
      <h2 className="font-semibold">Native tool approval</h2>
      <p>{message}</p>
      <pre className="my-3 max-h-64 overflow-auto whitespace-pre-wrap">
        {JSON.stringify(input, null, 2)}
      </pre>
      <p className="text-sm">
        Nothing is approved automatically. Denial resumes the agent without
        executing this command.
      </p>
      <div className="mt-4 flex gap-3">
        <button
          type="button"
          disabled={status !== undefined || decision !== null}
          onClick={() => {
            void send(true);
          }}
        >
          Allow once
        </button>
        <button
          type="button"
          disabled={status !== undefined || decision !== null}
          onClick={() => {
            void send(false);
          }}
        >
          Deny
        </button>
      </div>
      {status && (
        <p role={status === "failed" ? "alert" : "status"}>
          {status === "failed"
            ? "Decision submission failed or its response was lost. Native acceptance is unknown."
            : "Decision attempted. Native acceptance is not confirmed by local metadata."}{" "}
          This decision will not be sent again from a retained approval.
        </p>
      )}
    </section>
  );
}

function ApprovalChat() {
  const { agent } = useAgent({ agentId: "human_in_the_loop" });
  const { copilotkit } = useCopilotKit();
  const observer = observeBytePlusApproval(agent);
  const snapshot = useSyncExternalStore(
    observer.subscribe,
    observer.getSnapshot,
    observer.getSnapshot,
  );
  const [submissionError, setSubmissionError] = useState(false);
  const failed =
    submissionError ||
    [...snapshot.decisions.entries()].some(
      ([key, status]) =>
        status === "failed" && JSON.parse(key)[0] === agent.threadId,
    );
  useConfigureSuggestions({
    suggestions: [
      {
        title: "Request a harmless command",
        message:
          "Request bash to run exactly: printf AGUI_APPROVAL_PROBE. Ask for permission first. If denied, stop and report denial.",
      },
    ],
    available: "always",
  });
  useInterrupt({
    agentId: "human_in_the_loop",
    renderInChat: true,
    render: ({ interrupts, resolve }) => (
      <div className="space-y-3">
        {interrupts.map((interrupt) => {
          const details = interrupt.metadata?.byteplus as
            | { input?: unknown }
            | undefined;
          return (
            <ApprovalDecision
              key={interrupt.id}
              agent={agent}
              copilotkit={copilotkit}
              interruptId={interrupt.id}
              message={
                typeof interrupt.message === "string"
                  ? interrupt.message
                  : "Allow this native tool call?"
              }
              input={details?.input}
              decide={(payload) => resolve(payload, interrupt.id)}
              onError={() => setSubmissionError(true)}
            />
          );
        })}
      </div>
    ),
  });
  return (
    <>
      {(failed || snapshot.recovery !== "idle") && (
        <section
          role={failed || snapshot.recovery === "failed" ? "alert" : "status"}
        >
          <p>
            Decision submission failed or remains unconfirmed. Do not retry
            allow or deny from retained metadata. Reconnection only replays
            runtime history; it cannot confirm native acceptance.
          </p>
          <button
            type="button"
            disabled={snapshot.recovery === "reconnecting"}
            onClick={() => {
              void reconnectBytePlusApproval(agent, copilotkit);
            }}
          >
            Reconnect to runtime history
          </button>
          {snapshot.recovery === "replayed" && (
            <p>
              Runtime history reconnected. The attempted decision was not
              resent.
            </p>
          )}
          {snapshot.recovery === "failed" && (
            <p>Reconnection failed. Native status remains unknown.</p>
          )}
          <p>
            Check the native session status before recovering in a new
            conversation.
          </p>
        </section>
      )}
      <DojoCopilotChat
        integrationId="byteplus-managed-agents-typescript"
        agentId="human_in_the_loop"
        className="h-full max-w-6xl mx-auto"
      />
    </>
  );
}

/** Native approvals use standard interrupt/resume, not a frontend approval tool. */
export function BytePlusApproval() {
  return (
    <CopilotChatConfigurationProvider agentId="human_in_the_loop">
      <ApprovalChat />
    </CopilotChatConfigurationProvider>
  );
}
