import { useCallback, useEffect, useState, type JSX } from "react";

import { fetchSession, giveFinalApproval, type Session } from "../api.ts";
import { statusLabel, timeLabel } from "../format.ts";

const POLL_MS = 2000;

interface Props {
  token: string;
  sessionId: string;
  /** Open one Agent's transcript page. */
  onOpenTranscript: (sessionId: string, slot: string) => void;
  /** Go back to the factory overview. */
  onBack: () => void;
}

/** One Session: what was asked, its status, its Agents, and the Final approval button. */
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

  const approve = useCallback(() => {
    setBusy(true);
    giveFinalApproval(token, sessionId)
      .then((result) => {
        setSession(result);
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
                </span>
              </dd>
              <dt>Session</dt>
              <dd>{session.id}</dd>
              <dt>Workflow</dt>
              <dd>{session.workflow}</dd>
              <dt>Model</dt>
              <dd>{session.model}</dd>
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
            {session.status === "awaiting_final_approval" ? (
              <p>
                <button type="button" data-testid="give-final-approval" disabled={busy} onClick={approve}>
                  Give Final approval
                </button>
              </p>
            ) : null}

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
                    {agent.role} · {agent.status} · updated {timeLabel(agent.updatedAt)}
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
