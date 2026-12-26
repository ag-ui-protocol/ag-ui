"use client";
import React, { useState, useEffect } from "react";
import { useTheme } from "next-themes";

export interface Step {
  description: string;
  status: "disabled" | "enabled" | "executing";
}

// Shared UI Components
export const StepContainer = ({ theme, children }: { theme?: string; children: React.ReactNode }) => (
  <div data-testid="select-steps" className="flex">
    <div
      className={`relative rounded-xl w-[600px] p-6 shadow-lg backdrop-blur-sm ${
        theme === "dark"
          ? "bg-gradient-to-br from-slate-900 via-slate-800 to-slate-900 text-white border border-slate-700/50 shadow-2xl"
          : "bg-gradient-to-br from-white via-gray-50 to-white text-gray-800 border border-gray-200/80"
      }`}
    >
      {children}
    </div>
  </div>
);

export const StepHeader = ({
  theme,
  enabledCount,
  totalCount,
  status,
  showStatus = false,
}: {
  theme?: string;
  enabledCount: number;
  totalCount: number;
  status?: string;
  showStatus?: boolean;
}) => (
  <div className="mb-5">
    <div className="flex items-center justify-between mb-3">
      <h2 className="text-xl font-bold bg-gradient-to-r from-blue-600 to-purple-600 bg-clip-text text-transparent">
        Select Steps
      </h2>
      <div className="flex items-center gap-3">
        <div className={`text-sm ${theme === "dark" ? "text-slate-400" : "text-gray-500"}`}>
          {enabledCount}/{totalCount} Selected
        </div>
        {showStatus && (
          <div
            className={`text-xs px-2 py-1 rounded-full font-medium ${
              status === "executing"
                ? theme === "dark"
                  ? "bg-blue-900/30 text-blue-300 border border-blue-500/30"
                  : "bg-blue-50 text-blue-600 border border-blue-200"
                : theme === "dark"
                  ? "bg-slate-700 text-slate-300"
                  : "bg-gray-100 text-gray-600"
            }`}
          >
            {status === "executing" ? "Ready" : "Waiting"}
          </div>
        )}
      </div>
    </div>

    <div
      className={`relative h-2 rounded-full overflow-hidden ${theme === "dark" ? "bg-slate-700" : "bg-gray-200"}`}
    >
      <div
        className="absolute top-0 left-0 h-full bg-gradient-to-r from-blue-500 to-purple-500 rounded-full transition-all duration-500 ease-out"
        style={{ width: `${totalCount > 0 ? (enabledCount / totalCount) * 100 : 0}%` }}
      />
    </div>
  </div>
);

export const StepItem = ({
  step,
  theme,
  status,
  onToggle,
  disabled = false,
  undetermined = false,
}: {
  step: { description: string; status: string };
  theme?: string;
  status?: string;
  onToggle: () => void;
  disabled?: boolean;
  // A restored row the recorded result can't place: neither ticked nor struck through.
  undetermined?: boolean;
}) => (
  <div
    className={`flex items-center p-3 rounded-lg transition-all duration-300 ${
      step.status === "enabled"
        ? theme === "dark"
          ? "bg-gradient-to-r from-blue-900/20 to-purple-900/10 border border-blue-500/30"
          : "bg-gradient-to-r from-blue-50 to-purple-50 border border-blue-200/60"
        : theme === "dark"
          ? "bg-slate-800/30 border border-slate-600/30"
          : "bg-gray-50/50 border border-gray-200/40"
    }`}
  >
    <label data-testid="step-item" className="flex items-center cursor-pointer w-full">
      <div className="relative">
        <input
          type="checkbox"
          checked={step.status === "enabled"}
          onChange={onToggle}
          className="sr-only"
          disabled={disabled}
        />
        <div
          className={`w-5 h-5 rounded border-2 flex items-center justify-center transition-all duration-200 ${
            step.status === "enabled"
              ? "bg-gradient-to-br from-blue-500 to-purple-600 border-blue-500"
              : theme === "dark"
                ? "border-slate-400 bg-slate-700"
                : "border-gray-300 bg-white"
          } ${disabled ? "opacity-60" : ""}`}
        >
          {step.status === "enabled" && (
            <svg
              className="w-3 h-3 text-white"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={3}
                d="M5 13l4 4L19 7"
              />
            </svg>
          )}
        </div>
      </div>
      <span
        data-testid="step-text"
        className={`ml-3 font-medium transition-all duration-300 ${
          step.status !== "enabled" && status != "inProgress" && !undetermined
            ? `line-through ${theme === "dark" ? "text-slate-500" : "text-gray-400"}`
            : theme === "dark"
              ? "text-white"
              : "text-gray-800"
        } ${disabled ? "opacity-60" : ""}`}
      >
        {step.description}
      </span>
    </label>
  </div>
);

export const ActionButton = ({
  variant,
  theme,
  disabled,
  onClick,
  children,
}: {
  variant: "primary" | "secondary" | "success" | "danger";
  theme?: string;
  disabled?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) => {
  const baseClasses = "px-6 py-3 rounded-lg font-semibold transition-all duration-200";
  const enabledClasses = "hover:scale-105 shadow-md hover:shadow-lg";
  const disabledClasses = "opacity-50 cursor-not-allowed";

  const variantClasses = {
    primary:
      "bg-gradient-to-r from-purple-500 to-purple-700 hover:from-purple-600 hover:to-purple-800 text-white shadow-lg hover:shadow-xl",
    secondary:
      theme === "dark"
        ? "bg-slate-700 hover:bg-slate-600 text-white border border-slate-600 hover:border-slate-500"
        : "bg-gray-100 hover:bg-gray-200 text-gray-800 border border-gray-300 hover:border-gray-400",
    success:
      "bg-gradient-to-r from-green-500 to-emerald-600 hover:from-green-600 hover:to-emerald-700 text-white shadow-lg hover:shadow-xl",
    danger:
      "bg-gradient-to-r from-red-500 to-red-600 hover:from-red-600 hover:to-red-700 text-white shadow-lg hover:shadow-xl",
  };

  return (
    <button
      className={`${baseClasses} ${disabled ? disabledClasses : enabledClasses} ${
        disabled && variant === "secondary"
          ? "bg-gray-200 text-gray-500"
          : disabled && variant === "success"
            ? "bg-gray-400"
            : variantClasses[variant]
      }`}
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </button>
  );
};

export const DecorativeElements = ({
  theme,
  variant = "default",
}: {
  theme?: string;
  variant?: "default" | "success" | "danger";
}) => (
  <>
    <div
      className={`absolute top-3 right-3 w-16 h-16 rounded-full blur-xl ${
        variant === "success"
          ? theme === "dark"
            ? "bg-gradient-to-br from-green-500/10 to-emerald-500/10"
            : "bg-gradient-to-br from-green-200/30 to-emerald-200/30"
          : variant === "danger"
            ? theme === "dark"
              ? "bg-gradient-to-br from-red-500/10 to-pink-500/10"
              : "bg-gradient-to-br from-red-200/30 to-pink-200/30"
            : theme === "dark"
              ? "bg-gradient-to-br from-blue-500/10 to-purple-500/10"
              : "bg-gradient-to-br from-blue-200/30 to-purple-200/30"
      }`}
    />
    <div
      className={`absolute bottom-3 left-3 w-12 h-12 rounded-full blur-xl ${
        variant === "default"
          ? theme === "dark"
            ? "bg-gradient-to-br from-purple-500/10 to-pink-500/10"
            : "bg-gradient-to-br from-purple-200/30 to-pink-200/30"
          : "opacity-50"
      }`}
    />
  </>
);

export interface StepsFeedbackProps {
  args: { steps?: Step[] };
  respond?: (result: unknown) => Promise<void>;
  status: string;
  // The tool result once the call is complete: the JSON the card's own respond() sent.
  result?: string;
}

// The decision recorded in a completed call's tool result (the descriptions of the confirmed
// steps, in order), or null when there is none to read or it isn't one this card wrote.
function recordedDecision(result?: string): { accepted: boolean; steps: string[] } | null {
  try {
    const value = result ? JSON.parse(result) : null;
    if (!value || typeof value.accepted !== "boolean") return null;
    if (!value.accepted) return { accepted: false, steps: [] };
    const steps: unknown = value.steps;
    if (!Array.isArray(steps) || !steps.every((step) => typeof step?.description === "string")) return null;
    return { accepted: true, steps: steps.map((step: Step) => step.description) };
  } catch {
    return null;
  }
}

type Placement = "on" | "off" | "undetermined";

// Places the confirmed steps on the rows. The result names them by description, in order, with no
// row index, so with repeated descriptions more than one placement can fit. A row is "on" or "off"
// only when every placement agrees. Null when the steps don't fit the rows in order.
function placeConfirmed(rows: string[], confirmed: string[]): Placement[] | null {
  const earliest: number[] = [];
  for (let i = 0, j = 0; j < confirmed.length; i++) {
    if (i === rows.length) return null;
    if (rows[i] === confirmed[j]) earliest[j++] = i;
  }
  const latest: number[] = [];
  for (let i = rows.length - 1, j = confirmed.length - 1; j >= 0; i--) {
    if (rows[i] === confirmed[j]) latest[j--] = i;
  }
  return rows.map((description, i) => {
    if (earliest.some((e, j) => e === i && latest[j] === i)) return "on";
    const possible = earliest.some((e, j) => e <= i && i <= latest[j] && confirmed[j] === description);
    return possible ? "undetermined" : "off";
  });
}

// "1 of steps 1 and 2 (“Review”) was approved; the record doesn’t say which.", one per description.
function undeterminedNotes(rows: string[], confirmed: string[], placement: Placement[]): string[] {
  const descriptions = [...new Set(rows.filter((_, i) => placement[i] === "undetermined"))];
  return descriptions.map((description) => {
    const numbers = rows.flatMap((d, i) => (d === description && placement[i] === "undetermined" ? [i + 1] : []));
    const known = rows.filter((d, i) => d === description && placement[i] === "on").length;
    const approved = confirmed.filter((d) => d === description).length - known;
    const list = `${numbers.slice(0, -1).join(", ")} and ${numbers[numbers.length - 1]}`;
    return `${approved} of steps ${list} (“${description}”) ${approved === 1 ? "was" : "were"} approved; the record doesn’t say which.`;
  });
}

export const StepsFeedback = ({ args, respond, status, result }: StepsFeedbackProps) => {
  const { theme } = useTheme();
  const [localSteps, setLocalSteps] = useState<Step[]>([]);
  const [accepted, setAccepted] = useState<boolean | null>(null);

  // NOTE (PNI-272): kept as an effect. Snapshotting during render would
  // populate `localSteps` before the first commit, which is a behaviour change.
  useEffect(() => {
    if (status === "executing" && localSteps.length === 0 && Array.isArray(args?.steps) && args.steps.length > 0) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setLocalSteps(args.steps);
    }
  }, [status, args?.steps, localSteps]);

  if (!Array.isArray(args?.steps) || args.steps.length === 0) {
    return <></>;
  }

  // Mounted fresh for a completed call, the local state is empty: read the decision from the result.
  const rows = args.steps.map((step) => step.description);
  const read = status === "complete" ? recordedDecision(result) : null;
  const fitted = read?.accepted ? placeConfirmed(rows, read.steps) : null;
  const recorded = read && (!read.accepted || fitted) ? read : null;
  const shownAccepted = accepted ?? recorded?.accepted ?? null;
  // Rows come from the result only when there is no local state, as on a fresh mount.
  const placement = localSteps.length === 0 ? fitted : null;
  const steps =
    localSteps.length > 0
      ? localSteps
      : placement
        ? args.steps.map((step, i) => ({ ...step, status: placement[i] === "on" ? "enabled" : "disabled" }) as Step)
        : args.steps;
  const enabledCount = placement && read ? read.steps.length : steps.filter((step: Step) => step.status === "enabled").length;
  const notes = placement && read ? undeterminedNotes(rows, read.steps, placement) : [];

  const handleStepToggle = (index: number) => {
    setLocalSteps((prevSteps) =>
      prevSteps.map((step, i) =>
        i === index
          ? { ...step, status: step.status === "enabled" ? "disabled" : "enabled" }
          : step,
      ),
    );
  };

  const handleReject = () => {
    if (respond) {
      setAccepted(false);
      respond({ accepted: false });
    }
  };

  const handleConfirm = () => {
    if (respond) {
      const confirmedSteps = localSteps.filter((step) => step.status === "enabled");
      setAccepted(true);
      respond({ accepted: true, steps: confirmedSteps });
    }
  };

  return (
    <StepContainer theme={theme}>
      <StepHeader
        theme={theme}
        enabledCount={enabledCount}
        totalCount={steps.length}
        status={status}
        showStatus={true}
      />

      <div className="space-y-3 mb-6">
        {steps.map((step: Step, index: number) => (
          <StepItem
            key={index}
            step={step}
            theme={theme}
            status={status}
            onToggle={() => handleStepToggle(index)}
            disabled={status !== "executing"}
            undetermined={placement?.[index] === "undetermined"}
          />
        ))}
      </div>

      {notes.map((note) => (
        <p key={note} className={`text-sm mb-4 ${theme === "dark" ? "text-slate-400" : "text-gray-500"}`}>
          {note}
        </p>
      ))}

      {/* Action Buttons - Different logic from InterruptHumanInTheLoop */}
      {shownAccepted === null && (
        <div className="flex justify-center gap-4">
          <ActionButton
            variant="secondary"
            theme={theme}
            disabled={status !== "executing"}
            onClick={handleReject}
          >
            <span className="mr-2">✗</span>
            Reject
          </ActionButton>
          <ActionButton
            variant="success"
            theme={theme}
            disabled={status !== "executing"}
            onClick={handleConfirm}
          >
            <span className="mr-2">✓</span>
            Confirm
            <span
              className={`ml-2 px-2 py-1 rounded-full text-xs font-bold ${
                theme === "dark" ? "bg-green-800/50" : "bg-green-600/20"
              }`}
            >
              {enabledCount}
            </span>
          </ActionButton>
        </div>
      )}

      {/* Result State - Unique to StepsFeedback */}
      {shownAccepted !== null && (
        <div className="flex justify-center">
          <div
            className={`px-6 py-3 rounded-lg font-semibold flex items-center gap-2 ${
              shownAccepted
                ? theme === "dark"
                  ? "bg-green-900/30 text-green-300 border border-green-500/30"
                  : "bg-green-50 text-green-700 border border-green-200"
                : theme === "dark"
                  ? "bg-red-900/30 text-red-300 border border-red-500/30"
                  : "bg-red-50 text-red-700 border border-red-200"
            }`}
          >
            <span className="text-lg">{shownAccepted ? "✓" : "✗"}</span>
            {shownAccepted ? "Accepted" : "Rejected"}
          </div>
        </div>
      )}

      <DecorativeElements
        theme={theme}
        variant={shownAccepted === true ? "success" : shownAccepted === false ? "danger" : "default"}
      />
    </StepContainer>
  );
};
