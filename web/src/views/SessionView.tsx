import { useCallback, useEffect, useRef, useState, type JSX } from "react";

import {
  errorText,
  fetchSession,
  fetchStorage,
  type Session,
  type SessionLimits,
  type SessionStorage,
} from "../api.ts";
import { costLabel, formatTokens, requestsLabel, tokenBreakdown, tokensLabel } from "../cost.ts";
import { useLiveRecord, useSideReads } from "../hooks.ts";
import { Problems } from "../forms/fields.tsx";
import { useEventView, type EventClient, type ResyncInfo } from "../events.ts";
import { formatBytes, isTerminalStatus, reviewSummary, skipsSessionPage, timeLabel } from "../format.ts";
import { BudgetForm } from "./BudgetForm.tsx";
import { IssueSetView } from "./IssueSetView.tsx";
import { PlanView } from "./PlanView.tsx";
import { SessionControls } from "./SessionControls.tsx";
import { SessionOutcome } from "./SessionOutcome.tsx";
import { SessionQuestions } from "./SessionQuestions.tsx";
import { SessionRetention } from "./SessionRetention.tsx";
import { SubagentTree } from "./SubagentTree.tsx";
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
  /** Notices (a delete, a purge) that the page cannot show for a Session that is gone. */
  onNotice?: (message: string) => void;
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
/** The four tree limits in the order the Session page lists them (ticket 22). */
const LIMIT_ROWS: ReadonlyArray<{ key: keyof SessionLimits; label: string }> = [
  { key: "maxDepth", label: "Max Subagent depth" },
  { key: "maxConcurrentActiveAgents", label: "Max concurrent active Agents" },
  { key: "maxTotalSpawned", label: "Max Subagents spawned in total" },
  { key: "maxReviewRejections", label: "Max review rejections per run" },
];

/** A limit as the page shows it: the number, or `unlimited`. */
function limitLabel(value: number | null): string {
  return value === null ? "unlimited" : formatTokens(value);
}

/** The `data-value` of a limit: the number, or `unlimited`. */
function limitValue(value: number | null): string {
  return value === null ? "unlimited" : String(value);
}

export function SessionView({ token, sessionId, events, onOpenTranscript, onBack, onNotice }: Props): JSX.Element {
  const record = useLiveRecord<Session>();
  const { value: session, answer, clear } = record;
  const [error, setError] = useState<string | null>(null);
  const { problems: readProblems, read } = useSideReads();
  /** What this Session and each of its Layers uses on disk (ticket 14), from `GET /api/storage`. */
  const [storage, setStorage] = useState<SessionStorage | null>(null);
  const storageTimer = useRef<number | null>(null);

  const refresh = useCallback(
    (signal?: AbortSignal) => {
      answer(fetchSession(token, sessionId, signal))
        .then(() => setError(null))
        .catch((cause: unknown) => {
          if (signal?.aborted === true) return;
          setError(errorText(cause));
        });
    },
    [answer, sessionId, token],
  );

  const refreshStorage = useCallback(
    (signal?: AbortSignal) => {
      read(
        "The disk usage",
        fetchStorage(token, signal),
        (report) => setStorage(report.sessions.find((entry) => entry.sessionId === sessionId) ?? null),
        signal,
      );
    },
    [read, sessionId, token],
  );

  /** Fetch the Session's disk breakdown again, at most once per 200 ms. */
  const scheduleStorageRefresh = useCallback(() => {
    if (storageTimer.current !== null) return;
    storageTimer.current = window.setTimeout(() => {
      storageTimer.current = null;
      refreshStorage();
    }, 200);
  }, [refreshStorage]);

  // The Session record comes from REST on open and after a resync; everything
  // else arrives as `session` events for the subscribed view. The disk
  // breakdown is measured by the daemon, so it is fetched with the record and
  // refetched when the Session changes.
  useEffect(() => {
    const controller = new AbortController();
    clear();
    setError(null);
    setStorage(null);
    refresh(controller.signal);
    refreshStorage(controller.signal);
    return () => {
      controller.abort();
      if (storageTimer.current !== null) window.clearTimeout(storageTimer.current);
      storageTimer.current = null;
    };
  }, [clear, refresh, refreshStorage]);

  useEventView(
    events,
    { kind: "session", sessionId },
    (event) => {
      if (event.kind === "session.removed") {
        // The Session was deleted or purged (ticket 14): its record is gone.
        if (event.sessionId === sessionId) onNotice?.("This Session was deleted or purged; its record is gone.");
        return;
      }
      if (event.kind !== "session" || event.session.id !== sessionId) return;
      // Measuring disk use walks the Session's directory, and a running Session
      // sends an event per model request: measure again only on a state change.
      const moved =
        session === null ||
        session.status !== event.session.status ||
        session.paused !== event.session.paused ||
        session.archived !== event.session.archived;
      record.event(event.session);
      setError(null);
      if (moved) scheduleStorageRefresh();
    },
    (info: ResyncInfo) => {
      refresh();
      if (info.reason !== "subscribed") scheduleStorageRefresh();
    },
  );

  const issue = session === null ? null : session.issue;

  return (
    <div className="stack">
      <section className="panel">
        <button type="button" className="link" data-testid="back-to-overview" onClick={onBack}>
          ← Factory
        </button>
        <Problems of={readProblems} />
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
            {session.archived ? (
              <p className="muted" data-testid="session-archived-note">
                This Session is archived{session.archivedAt === null ? "" : ` (${session.archivedAt})`}: its Layers,
                caches and scratch are gone, and its record is read-only. Its transcripts, Plans, reports and
                statistics stay.
              </p>
            ) : (
              <SessionControls
                token={token}
                session={session}
                onAnswer={answer}
                onError={(message) => setError(message)}
              />
            )}
            <SessionOutcome token={token} session={session} onAnswer={answer} />
            <SessionQuestions session={session} onOpenTranscript={onOpenTranscript} />
            <dl className="facts">
              <dt>Workflow</dt>
              <dd>{session.workflow}</dd>
              <dt>Model</dt>
              <dd>{session.model}</dd>
              <dt>Environment</dt>
              <dd>{session.environment}</dd>
              <dt>Project</dt>
              <dd data-testid="session-project">{session.project ?? "—"}</dd>
              <dt>Git identity</dt>
              <dd data-testid="session-identity">{session.identity ?? "—"}</dd>
              {issue === null ? null : (
                <>
                  <dt>GitHub issue</dt>
                  <dd>
                    <a href={issue.url} target="_blank" rel="noreferrer" data-testid="session-issue">
                      {issue.owner}/{issue.repo}#{issue.number}
                    </a>
                  </dd>
                </>
              )}
              <dt>Launched</dt>
              <dd>{timeLabel(session.createdAt)}</dd>
              <dt>Final approval</dt>
              <dd>{session.autoApproveFinal ? "auto-approved by the launch flag" : "given by the Operator"}</dd>
            </dl>

            {session.approach === null ? null : (
              <section data-testid="session-approach">
                <h3>How the worker goes about it</h3>
                <dl className="facts">
                  <dt>The task</dt>
                  <dd className="question-text">{session.approach.understanding}</dd>
                  <dt>Approach</dt>
                  <dd className="question-text">{session.approach.approach}</dd>
                  <dt>Checked by</dt>
                  <dd className="question-text">{session.approach.verification}</dd>
                </dl>
              </section>
            )}

            <h3>Slots</h3>
            <section className="slots" data-testid="session-slots" data-count={session.bindings.length}>
              <p className="muted">
                Each Slot&apos;s resolved binding, including how it compacts its context (tickets 26–27): the
                strategy, its compaction model and the strategy&apos;s effective options.
              </p>
              <ul className="slot-list">
                {session.bindings.map((binding) => (
                  <li key={binding.slot} data-testid="session-slot" data-slot={binding.slot}>
                    <span className="slot-name" data-testid="session-slot-name">
                      {binding.slot}
                    </span>{" "}
                    <span className="muted" data-testid="session-slot-definition">
                      {binding.definition}
                    </span>{" "}
                    <span
                      className="badge"
                      data-testid="session-slot-compaction"
                      data-strategy={binding.compaction.strategy}
                      data-model={binding.compaction.model ?? ""}
                    >
                      {binding.compaction.strategy}
                      {binding.compaction.model === null ? "" : ` (${binding.compaction.model})`}
                    </span>
                    {Object.keys(binding.compaction.options).length === 0 ? null : (
                      <span className="muted" data-testid="session-slot-compaction-options">
                        {Object.entries(binding.compaction.options)
                          .sort(([left], [right]) => left.localeCompare(right))
                          .map(([name, value]) => `${name} ${value}`)
                          .join(", ")}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </section>

            <h3>Limits and budget</h3>
            <section className="limits" data-testid="session-limits">
              <ul className="limit-list">
                {LIMIT_ROWS.map((row) => (
                  <li key={row.key} data-testid="session-limit" data-limit={row.key} data-value={limitValue(session.limits[row.key])}>
                    <span className="muted">{row.label}:</span>{" "}
                    <span data-testid="session-limit-value">{limitLabel(session.limits[row.key])}</span>
                  </li>
                ))}
              </ul>
              <p>
                <span className="muted">Token budget:</span>{" "}
                <span
                  data-testid="session-token-budget"
                  data-budget={session.tokenBudget === null ? "" : String(session.tokenBudget)}
                >
                  {session.tokenBudget === null ? "none (unlimited)" : `${formatTokens(session.tokenBudget)} tokens`}
                </span>{" "}
                <span className="muted">·</span>{" "}
                <span className="muted" data-testid="session-tokens-used">
                  {formatTokens(session.usage.tokens.total)} tokens used so far
                </span>
              </p>
              {session.archived || isTerminalStatus(session.status) || session.pauseReason === "token_budget" ? null : (
                <BudgetForm token={token} sessionId={sessionId} onAnswer={answer} />
              )}
            </section>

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

            <h3>Disk</h3>
            <section className="storage" data-testid="session-storage">
              <p>
                <span data-testid="session-storage-total">
                  {storage === null ? "…" : formatBytes(storage.totalBytes)}
                </span>{" "}
                <span className="muted">
                  in {session.id}: Layers, Overlays, Notes, transcripts, caches and scratch
                </span>
              </p>
              {storage === null ? null : storage.layers.length === 0 ? (
                <p className="muted" data-testid="session-storage-no-layers">
                  No Layers: this Sandbox is archived or has no store yet.
                </p>
              ) : (
                <table className="usage-table" data-testid="session-layers">
                  <thead>
                    <tr>
                      <th scope="col">Layer</th>
                      <th scope="col">Kind</th>
                      <th scope="col">Size</th>
                      <th scope="col">Entries</th>
                      <th scope="col">In the stack</th>
                    </tr>
                  </thead>
                  <tbody>
                    {storage.layers.map((layer) => (
                      <tr key={layer.id} data-testid="layer-usage" data-layer-id={layer.id} data-kind={layer.kind}>
                        <th scope="row">
                          <code>{layer.id}</code>
                        </th>
                        <td data-testid="layer-kind">{layer.kind}</td>
                        <td data-testid="layer-bytes" data-bytes={String(layer.bytes)}>
                          {formatBytes(layer.bytes)}
                        </td>
                        <td data-testid="layer-entries">{layer.entries}</td>
                        <td data-testid="layer-in-stack">{layer.inStack ? "in the stack" : "not integrated"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              {storage === null ? null : (
                <p className="muted" data-testid="session-storage-categories">
                  {storage.categories
                    .filter((category) => category.bytes > 0)
                    .map((category) => `${category.name} ${formatBytes(category.bytes)}`)
                    .join(" · ") || "nothing on disk"}
                </p>
              )}
            </section>

            <h3>Task tree</h3>
            <TaskTree session={session} onOpenTranscript={onOpenTranscript} />

            <h3>Subagents</h3>
            <SubagentTree session={session} onOpenTranscript={onOpenTranscript} />

            <h3>Plan</h3>
            <section className="plans" data-testid="plans">
              {session.plan === null ? (
                <p className="muted" data-testid="plans-empty">
                  No Plan for this Session. A planned Workflow submits a Plan here for the reviewer to approve.
                </p>
              ) : (
                <PlanView plan={session.plan} />
              )}
            </section>

            <h3>Issue set</h3>
            <section className="plans" data-testid="issue-sets">
              {session.issueSet === null ? (
                <p className="muted" data-testid="issue-sets-empty">
                  No issue set for this Session. A planner Session turns its goal into GitHub issues here, for the
                  reviewer to approve before anything is created.
                </p>
              ) : (
                <IssueSetView issueSet={session.issueSet} />
              )}
            </section>

            <h3>Reviews</h3>
            <section className="reviews" data-testid="reviews">
              <p data-testid="review-summary">{reviewSummary(session)}</p>
              <p className="muted">
                Review rounds and feedback are the reviewer Agent&apos;s conversation; this page never loads
                transcript content, so open the reviewer&apos;s transcript from the task tree.
              </p>
            </section>

            <h3>Retention</h3>
            <SessionRetention
              token={token}
              session={session}
              onArchived={(next) => {
                record.event(next);
                scheduleStorageRefresh();
              }}
              onRemoved={(action, tombstone) => {
                // Leave the page first, then say what happened: the shell clears
                // a message when the route changes.
                onBack();
                onNotice?.(
                  action === "delete" && tombstone !== null
                    ? `Deleted ${tombstone.title}: a Tombstone keeps its title, dates, outcome and usage, and its usage records stay.`
                    : "Purged: everything the Session left is gone, usage records included.",
                );
              }}
              onError={(message) => setError(message)}
            />
          </>
        )}
      </section>
    </div>
  );
}
