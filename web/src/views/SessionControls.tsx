import { useCallback, useState, type JSX } from "react";

import {
  abortSession,
  fetchSessionExport,
  giveFinalApproval,
  pauseSession,
  resumeSession,
  type Session,
} from "../api.ts";
import { isTerminalStatus, statusLabel } from "../format.ts";

interface Props {
  token: string;
  session: Session;
  /** Called with the Session the API answered after an action. */
  onChange: (session: Session) => void;
  /** Report a failed action (an alert) or clear it (null). */
  onError: (message: string | null) => void;
  /** Extra class for layout, if the page wants one. */
  className?: string;
}

/**
 * The Session-level header shared by the Session page and an Agent's
 * transcript page (ticket 11): its status and pause badges, its granted
 * Secret names (never values), and the Operator's controls — pause, resume,
 * abort, Final approval and the Sandbox export.
 *
 * Every control answers with the updated `Session` and the live WebSocket
 * event for it follows; the caller applies the answer at once so the page does
 * not wait for the event.
 */
export function SessionControls({ token, session, onChange, onError, className }: Props): JSX.Element {
  const [busy, setBusy] = useState(false);
  const sessionId = session.id;

  const apply = useCallback(
    (action: (token: string, id: string) => Promise<Session>) => {
      setBusy(true);
      action(token, sessionId)
        .then((result) => {
          onChange(result);
          onError(null);
        })
        .catch((cause: unknown) => onError(cause instanceof Error ? cause.message : String(cause)))
        .finally(() => setBusy(false));
    },
    [onChange, onError, sessionId, token],
  );

  /** Download the Sandbox as a tar archive: fetched with the token and saved by the browser. */
  const exportSandbox = useCallback(() => {
    setBusy(true);
    fetchSessionExport(token, sessionId)
      .then(({ blob, filename }) => {
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = filename;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
        onError(null);
      })
      .catch((cause: unknown) => onError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setBusy(false));
  }, [onError, sessionId, token]);

  return (
    <div className={className === undefined ? "session-controls" : `session-controls ${className}`}>
      <div className="session-state">
        <span className={`badge status-${session.status}`} data-testid="session-status">
          {statusLabel(session.status)}
        </span>{" "}
        {session.paused ? (
          <span
            className="badge status-paused"
            data-testid="session-paused"
            data-reason={session.pauseReason ?? ""}
          >
            {session.pauseReason === "disk_guard"
              ? "paused by the disk guard"
              : session.pauseReason === "token_budget"
                ? "paused by the token budget"
                : session.pauseReason === "review_limit"
                  ? "paused by the review-rejection limit"
                  : session.pauseReason === "provider_unavailable"
                    ? "paused: Provider unavailable"
                    : session.pauseReason === "agent_stuck"
                      ? "paused: Agent stuck"
                      : "paused"}
          </span>
        ) : null}
        <span className="muted session-id">{session.id}</span>
      </div>
      <div className="session-grants" data-testid="session-secrets">
        <span className="muted">Secrets granted:</span>{" "}
        {session.secrets.length === 0 ? (
          <span className="muted">none</span>
        ) : (
          session.secrets.map((name) => (
            <code key={name} className="secret-name" data-testid="session-secret" data-secret-name={name}>
              {name}
            </code>
          ))
        )}
      </div>
      <div className="session-grants" data-testid="session-recipients">
        <span className="muted">Notification recipients:</span>{" "}
        {session.recipients.length === 0 ? (
          <span className="muted" data-testid="session-recipients-none">
            none — no Operator address is configured
          </span>
        ) : (
          session.recipients.map((address) => (
            <code key={address} className="secret-name" data-testid="session-recipient">
              {address}
            </code>
          ))
        )}
      </div>
      <div className="session-actions">
        {!isTerminalStatus(session.status) && !session.paused ? (
          <button type="button" data-testid="pause-session" disabled={busy} onClick={() => apply(pauseSession)}>
            Pause
          </button>
        ) : null}
        {!isTerminalStatus(session.status) && session.paused ? (
          <button type="button" data-testid="resume-session" disabled={busy} onClick={() => apply(resumeSession)}>
            Resume
          </button>
        ) : null}
        {!isTerminalStatus(session.status) ? (
          <button
            type="button"
            className="danger"
            data-testid="abort-session"
            disabled={busy}
            onClick={() => apply(abortSession)}
          >
            Abort
          </button>
        ) : null}
        {session.status === "awaiting_final_approval" ? (
          <button
            type="button"
            data-testid="give-final-approval"
            disabled={busy}
            onClick={() => apply(giveFinalApproval)}
          >
            Give Final approval
          </button>
        ) : null}
        <button type="button" data-testid="export-session" disabled={busy} onClick={exportSandbox}>
          Export Sandbox
        </button>
      </div>
    </div>
  );
}
