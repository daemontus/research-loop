import { useCallback, useEffect, useState, type JSX } from "react";

import { fetchSession, type Session } from "../api.ts";
import { costLabel, requestsLabel, tokenBreakdown, tokensLabel } from "../cost.ts";
import { useEventView, type EventClient, type ResyncInfo } from "../events.ts";
import { reviewSummary, skipsSessionPage, timeLabel } from "../format.ts";
import { SessionControls } from "./SessionControls.tsx";
import { TaskTree } from "./TaskTree.tsx";

interface Props {
  token: string;
  sessionId: string;
  /** The page's one WebSocket client; this page subscribes to the `session` view. */
  events: EventClient | null;
  /** Open one Agent's transcript page. */
  onOpenTranscript: (sessionId: string, slot: string) => void;
  /** Go back to the factory overview. */
  onBack: () => void;
}

/**
 * The Session page (level 2 of the Dashboard hierarchy, ticket 11): the task
 * tree, Plans, statuses and reviews — and **no transcript content**. It loads
 * the Session record from REST, then follows the `session` view of the page's
 * one WebSocket. Transcripts are one click away on each Agent's own page.
 *
 * One-shot Sessions skip this page in the Launcher and the overview (they open
 * the transcript directly); the page still renders for a direct link and for
 * the Workflows of tickets 19 and 20 that extend `TaskTree` and the Plans and
 * Reviews sections.
 *
 * The usage section (ticket 13) shows what the Session's model requests used
 * and are estimated to have cost, in total and per Agent. It is part of the
 * Session record, so it moves live with the `session` events and needs no
 * other request.
 */
export function SessionView({ token, sessionId, events, onOpenTranscript, onBack }: Props): JSX.Element {
  const [session, setSession] = useState<Session | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(
    (signal?: AbortSignal) => {
      fetchSession(token, sessionId, signal)
        .then((result) => {
          setSession(result);
          setError(null);
        })
        .catch((cause: unknown) => {
          if (signal?.aborted === true) return;
          setError(cause instanceof Error ? cause.message : String(cause));
        });
    },
    [sessionId, token],
  );

  // The Session record comes from REST on open and after a resync; everything
  // else arrives as `session` events for the subscribed view.
  useEffect(() => {
    const controller = new AbortController();
    setSession(null);
    setError(null);
    refresh(controller.signal);
    return () => controller.abort();
  }, [refresh]);

  useEventView(
    events,
    { kind: "session", sessionId },
    (event) => {
      if (event.kind !== "session" || event.session.id !== sessionId) return;
      setSession(event.session);
      setError(null);
    },
    (_info: ResyncInfo) => {
      refresh();
    },
  );

  return (
    <div className="stack">
      <section className="panel">
        <button type="button" className="link" data-testid="back-to-overview" onClick={onBack}>
          ← Factory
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
            {skipsSessionPage(session.workflow) ? (
              <p className="muted" data-testid="session-page-skipped-note">
                A {session.workflow} Session opens straight to its Agent&apos;s transcript; this is its Session page.
              </p>
            ) : null}
            <SessionControls
              token={token}
              session={session}
              onChange={(next) => setSession(next)}
              onError={(message) => setError(message)}
            />
            <dl className="facts">
              <dt>Workflow</dt>
              <dd>{session.workflow}</dd>
              <dt>Model</dt>
              <dd>{session.model}</dd>
              <dt>Environment</dt>
              <dd>{session.environment}</dd>
              <dt>Launched</dt>
              <dd>{timeLabel(session.createdAt)}</dd>
              <dt>Final approval</dt>
              <dd>{session.autoApproveFinal ? "auto-approved by the launch flag" : "given by the Operator"}</dd>
            </dl>
            {session.error !== null ? (
              <p className="error" role="alert">
                {session.error}
              </p>
            ) : null}

            <h3>Usage and cost</h3>
            <section className="usage" data-testid="session-usage">
              <p>
                <span data-testid="session-usage-cost">{costLabel(session.usage).text}</span>{" "}
                <span className="muted" data-testid="session-usage-tokens">
                  {tokensLabel(session.usage)}
                </span>{" "}
                <span className="muted">· {requestsLabel(session.usage)}</span>
                {costLabel(session.usage).note === null ? null : (
                  <>
                    {" "}
                    <span className="muted" data-testid="session-usage-cost-note">
                      ({costLabel(session.usage).note})
                    </span>
                  </>
                )}
              </p>
              {session.usage.requests === 0 ? null : (
                <p className="muted" data-testid="session-usage-breakdown">
                  {tokenBreakdown(session.usage.tokens)}
                </p>
              )}
              <ul className="usage-agents">
                {session.agents.map((agent) => {
                  const label = costLabel(agent.usage);
                  return (
                    <li key={agent.id} data-testid="agent-usage" data-slot={agent.slot}>
                      <code>{agent.slot}</code>{" "}
                      <span data-testid="agent-usage-cost">{label.text}</span>{" "}
                      <span className="muted" data-testid="agent-usage-tokens">
                        {tokensLabel(agent.usage)} · {requestsLabel(agent.usage)}
                      </span>
                      {label.note === null ? null : <span className="muted"> ({label.note})</span>}
                    </li>
                  );
                })}
              </ul>
              <p className="muted">
                An estimate: each request&apos;s token counts times the price of its model at the time it was made.
                Edit a model&apos;s price on the Providers page and later requests use it; the totals already recorded
                keep the price they had.
              </p>
            </section>

            <h3>Task tree</h3>
            <TaskTree session={session} onOpenTranscript={onOpenTranscript} />

            <h3>Plans</h3>
            <section className="plans" data-testid="plans">
              <p className="muted" data-testid="plans-empty">
                No Plan for this Session. A planned Workflow submits a Plan here for the reviewer to approve.
              </p>
            </section>

            <h3>Reviews</h3>
            <section className="reviews" data-testid="reviews">
              <p data-testid="review-summary">{reviewSummary(session)}</p>
              <p className="muted">
                Review rounds and feedback are the reviewer Agent&apos;s conversation; this page never loads
                transcript content, so open the reviewer&apos;s transcript from the task tree.
              </p>
            </section>
          </>
        )}
      </section>
    </div>
  );
}
