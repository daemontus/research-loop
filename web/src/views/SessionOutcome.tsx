import type { JSX } from "react";

import { pauseAdvice, pauseWhy } from "../../../src/notifications/pause-text.ts";
import type { Session } from "../api.ts";
import { formatTokens } from "../cost.ts";
import { isTerminalStatus } from "../format.ts";
import { BudgetForm } from "./BudgetForm.tsx";

/** Whether the Factory (not the Operator) paused a Session that is still going. */
export function isBlocked(session: Session): boolean {
  return (
    session.paused &&
    session.pauseReason !== null &&
    session.pauseReason !== "operator" &&
    !isTerminalStatus(session.status)
  );
}

/** The first line of a failed Session's error that says something, for the overview. */
export function failureLine(session: Session): string | null {
  if (session.status !== "failed" || session.error === null) return null;
  return (
    session.error
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line !== "") ?? null
  );
}

/**
 * Why a Session failed or is blocked, and what to do next. It is on every page
 * a Session can open on, since a one-shot Session never shows its Session page.
 */
export function SessionOutcome({
  token,
  session,
  onAnswer,
}: {
  token: string;
  session: Session;
  onAnswer: (request: Promise<Session>) => Promise<void>;
}): JSX.Element | null {
  if (session.status === "failed") {
    return (
      <section className="outcome outcome-failed" role="alert" data-testid="session-error">
        <strong>The Session failed.</strong>
        <pre className="text">{session.error ?? "No error was recorded."}</pre>
        <p className="muted">
          A failed Session does not run again. Its transcripts and its Sandbox are kept: read where it stopped, fix
          the cause, and launch a new Session.
        </p>
      </section>
    );
  }
  if (!isBlocked(session)) return null;
  const overBudget = session.pauseReason === "token_budget";
  return (
    <section className="outcome outcome-blocked">
      <p className="warning" role="note" data-testid="session-blocked-reason" data-reason={session.pauseReason ?? ""}>
        <strong>Blocked:</strong> {pauseWhy(session.pauseReason, session.pauseDetail)}
        {overBudget
          ? ` — ${formatTokens(session.usage.tokens.total)} tokens used` +
            (session.tokenBudget === null ? "" : ` of ${formatTokens(session.tokenBudget)}`)
          : ""}
        . {pauseAdvice(session.pauseReason)}
      </p>
      {overBudget ? <BudgetForm token={token} sessionId={session.id} onAnswer={onAnswer} /> : null}
    </section>
  );
}
