"use client";

import { useRef, useState } from "react";
import {
  CopilotChatConfigurationProvider,
  useConfigureSuggestions,
  useInterrupt,
} from "@copilotkit/react-core/v2";
import { DojoCopilotChat } from "./byteplus-chat";

function ApprovalDecision({
  message,
  input,
  decide,
  onError,
}: {
  message: string;
  input: unknown;
  decide(payload: { allow: boolean; denyMessage?: string }): Promise<unknown>;
  onError(): void;
}) {
  const submitted = useRef(false);
  const [decision, setDecision] = useState<boolean | null>(null);
  const send = async (allow: boolean) => {
    if (submitted.current) return;
    submitted.current = true;
    setDecision(allow);
    try {
      await decide(
        allow
          ? { allow: true }
          : { allow: false, denyMessage: "Denied explicitly by the user." },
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
          disabled={decision !== null}
          onClick={() => {
            void send(true);
          }}
        >
          Allow once
        </button>
        <button
          type="button"
          disabled={decision !== null}
          onClick={() => {
            void send(false);
          }}
        >
          Deny
        </button>
      </div>
      {decision !== null && (
        <p>
          {decision ? "Allow decision submitted" : "Deny decision submitted"}
        </p>
      )}
    </section>
  );
}

function ApprovalChat() {
  const [submissionError, setSubmissionError] = useState(false);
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
      {submissionError && (
        <p role="alert">
          Decision submission failed. Reconnect to check the pending approval
          before retrying.
        </p>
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
