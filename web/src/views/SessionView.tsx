import { useCallback, useEffect, useState, type JSX } from "react";

import {
  abortSession,
  fetchSession,
  fetchSessionExport,
  giveFinalApproval,
  pauseSession,
  resumeSession,
  type Session,
} from "../api.ts";
import { isTerminalStatus, statusLabel, timeLabel } from "../format.ts";

const POLL_MS = 2000;

interface Props {
  token: string;
  sessionId: string;
  /** Open one Agent's transcript page. */
  onOpenTranscript: (sessionId: string, slot: string) => void;
  /** Go back to the factory overview. */
  onBack: () => void;
}

/**
 * One Session: what was asked, its status, its Agents, and its controls — pause,
 * resume, abort, and Final approval while the Session waits for it.
 */
export function SessionView({ token, sessionId, onOpenTranscript, onBack }: Props): JSX.Element {
  const [session, setSession] = useState<Session | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(
    (signal: AbortSignal) => {
      fetchSession(token, sessionId, signal)
        .then((result) => {
          setSession(result);
          setError(null);
        })
        .catch((cause: unknown) => {
          if (signal.aborted) return;
          setError(cause instanceof Error ? cause.message : String(cause));
        });
    },
    [sessionId, token],
  );

  useEffect(() => {
    const controller = new AbortController();
    refresh(controller.signal);
    const timer = window.setInterval(() => {
      refresh(controller.signal);
    }, POLL_MS);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [refresh]);

  const apply = useCallback(
    (action: (token: string, id: string) => Promise<Session>) => {
      setBusy(true);
      action(token, sessionId)
        .then((result) => {
          setSession(result);
          setError(null);
        })
        .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
        .finally(() => setBusy(false));
    },
    [sessionId, token],
  );

  const approve = useCallback(() => apply(giveFinalApproval), [apply]);

  /** Download the Sandbox as a tar archive: the file is fetched with the token and saved by the browser. */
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
        setError(null);
      })
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setBusy(false));
  }, [sessionId, token]);

  return (
    <div className="stack">
      <section className="panel">
        <button type="button" className="link" onClick={onBack}>
          ← All Sessions
        </button>
        {error !== null ? (
          <p className="error" role="alert">
            {error}
          </p>
        ) : null}
        {session === null ? (
          <p className="status">Loading…</p>
        ) : (
          <>
            <h2 className="session-title">{session.prompt}</h2>
            <dl className="facts">
              <dt>Status</dt>
              <dd>
                <span className={`badge status-${session.status}`} data-testid="session-status">
                  {statusLabel(session.status)}
                </span>{" "}
                {session.paused ? (
                  <span className="badge status-paused" data-testid="session-paused">
                    paused
                  </span>
                ) : null}
              </dd>
              <dt>Session</dt>
              <dd>{session.id}</dd>
              <dt>Workflow</dt>
              <dd>{session.workflow}</dd>
              <dt>Model</dt>
              <dd>{session.model}</dd>
              <dt>Secrets granted</dt>
              <dd data-testid="session-secrets">
                {session.secrets.length === 0 ? (
                  <span className="muted">none</span>
                ) : (
                  session.secrets.map((name) => (
                    <code key={name} className="secret-name" data-testid="session-secret" data-secret-name={name}>
                      {name}
                    </code>
                  ))
                )}
              </dd>
              <dt>Launched</dt>
              <dd>{session.createdAt}</dd>
              <dt>Final approval</dt>
              <dd>{session.autoApproveFinal ? "auto-approved by the launch flag" : "given by the Operator"}</dd>
            </dl>
            {session.error !== null ? (
              <p className="error" role="alert">
                {session.error}
              </p>
            ) : null}
            <div className="session-actions">
              {!isTerminalStatus(session.status) && !session.paused ? (
                <button
                  type="button"
                  data-testid="pause-session"
                  disabled={busy}
                  onClick={() => apply(pauseSession)}
                >
                  Pause
                </button>
              ) : null}
              {!isTerminalStatus(session.status) && session.paused ? (
                <button
                  type="button"
                  data-testid="resume-session"
                  disabled={busy}
                  onClick={() => apply(resumeSession)}
                >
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
                <button type="button" data-testid="give-final-approval" disabled={busy} onClick={approve}>
                  Give Final approval
                </button>
              ) : null}
              <button type="button" data-testid="export-session" disabled={busy} onClick={exportSandbox}>
                Export Sandbox
              </button>
            </div>

            <h3>Agents</h3>
            <ul className="agent-list">
              {session.agents.map((agent) => (
                <li key={agent.id}>
                  <button
                    type="button"
                    className="link"
                    data-testid={`agent-link-${agent.slot}`}
                    onClick={() => onOpenTranscript(session.id, agent.slot)}
                  >
                    {agent.slot}
                  </button>
                  <span className="muted">
                    {agent.role} ·{" "}
                    <span className={`badge status-${agent.status}`} data-testid={`agent-status-${agent.slot}`}>
                      {agent.status}
                    </span>{" "}
                    · updated {timeLabel(agent.updatedAt)}
                  </span>
                </li>
              ))}
            </ul>
          </>
        )}
      </section>
    </div>
  );
}
