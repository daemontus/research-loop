import { useCallback, useEffect, useRef, useState, type JSX } from "react";

import {
  fetchSession,
  fetchStorage,
  setTokenBudget,
  type Session,
  type SessionLimits,
  type SessionStorage,
  type StorageReport,
} from "../api.ts";
import { costLabel, formatTokens, requestsLabel, tokenBreakdown, tokensLabel } from "../cost.ts";
import { useEventView, type EventClient, type ResyncInfo } from "../events.ts";
import { formatBytes, isTerminalStatus, reviewSummary, skipsSessionPage, timeLabel } from "../format.ts";
import { IssueSetView } from "./IssueSetView.tsx";
import { PlanView } from "./PlanView.tsx";
import { SessionControls } from "./SessionControls.tsx";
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

/**
 * Why the Session is blocked, in the page's words (ticket 22). The notification
 * that went out carries the exact numbers; the record itself holds the reason
 * and the usage totals, so the page states those.
 */
function blockedNote(session: Session): string {
  switch (session.pauseReason) {
    case "token_budget":
      return (
        `Blocked: the Session reached its token budget — ${formatTokens(session.usage.tokens.total)} tokens used` +
        `${session.tokenBudget === null ? "" : ` of ${formatTokens(session.tokenBudget)}`}. ` +
        "Raise the budget below to let it carry on, or abort it."
      );
    case "review_limit":
      return (
        "Blocked: the reviewer rejected the work as often as this Session's maxReviewRejections limit allows, " +
        "so the Factory paused it instead of looping again. Resume it to let the work go on, or abort it."
      );
    case "disk_guard":
      return "Blocked: the disk guard paused it because free disk space fell below the threshold. Resume it once there is space again.";
    case "provider_unavailable":
      return (
        `Blocked: a model request failed${session.pauseDetail === null ? "" : ` (${session.pauseDetail})`}. Check the ` +
        "Provider's key, credit and model, then resume: the Agent repeats the request and no work is lost."
      );
    case "agent_stuck":
      return (
        `Blocked: ${session.pauseDetail ?? "an Agent stopped making progress"}. Read its transcript, send it a ` +
        "message if it needs help, then resume."
      );
    default:
      return "Blocked: the Factory paused this Session.";
  }
}

export function SessionView({ token, sessionId, events, onOpenTranscript, onBack, onNotice }: Props): JSX.Element {
  const [session, setSession] = useState<Session | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The token budget the Operator is typing to raise (ticket 22); empty means no budget at all. */
  const [budgetDraft, setBudgetDraft] = useState("");
  const [budgetBusy, setBudgetBusy] = useState(false);
  /**
   * How many `session` events this page has applied. A REST answer that was
   * asked for before an event arrived is older than the event: applying it
   * would put the page back a step (`setTokenBudget` and a resumed run's
   * events race exactly so).
   */
  const sessionEvents = useRef(0);
  /** What this Session and each of its Layers uses on disk (ticket 14), from `GET /api/storage`. */
  const [storage, setStorage] = useState<SessionStorage | null>(null);
  const storageTimer = useRef<number | null>(null);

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

  /** Fetch the Session's disk breakdown again, at most once per 200 ms. */
  const scheduleStorageRefresh = useCallback(() => {
    if (storageTimer.current !== null) return;
    storageTimer.current = window.setTimeout(() => {
      storageTimer.current = null;
      fetchStorage(token)
        .then((report: StorageReport) => {
          setStorage(report.sessions.find((entry) => entry.sessionId === sessionId) ?? null);
        })
        .catch(() => {
          // Disk numbers that cannot be read leave the last ones in place.
        });
    }, 200);
  }, [sessionId, token]);

  // The Session record comes from REST on open and after a resync; everything
  // else arrives as `session` events for the subscribed view. The disk
  // breakdown is measured by the daemon, so it is fetched with the record and
  // refetched when the Session changes.
  useEffect(() => {
    const controller = new AbortController();
    setSession(null);
    setError(null);
    setStorage(null);
    refresh(controller.signal);
    fetchStorage(token, controller.signal)
      .then((report) => {
        if (controller.signal.aborted) return;
        setStorage(report.sessions.find((entry) => entry.sessionId === sessionId) ?? null);
      })
      .catch(() => {
        // The page works without the disk breakdown.
      });
    return () => {
      controller.abort();
      if (storageTimer.current !== null) window.clearTimeout(storageTimer.current);
      storageTimer.current = null;
    };
  }, [refresh, sessionId, token]);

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
      sessionEvents.current += 1;
      setSession(event.session);
      setError(null);
      scheduleStorageRefresh();
    },
    (_info: ResyncInfo) => {
      refresh();
      scheduleStorageRefresh();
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
                onChange={(next) => setSession(next)}
                onError={(message) => setError(message)}
              />
            )}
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
              <dt>Launched</dt>
              <dd>{timeLabel(session.createdAt)}</dd>
              <dt>Final approval</dt>
              <dd>{session.autoApproveFinal ? "auto-approved by the launch flag" : "given by the Operator"}</dd>
            </dl>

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
            {session.error !== null ? (
              <p className="error" role="alert">
                {session.error}
              </p>
            ) : null}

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
              {session.paused && session.pauseReason !== null && session.pauseReason !== "operator" ? (
                <p className="warning" role="note" data-testid="session-blocked-reason" data-reason={session.pauseReason}>
                  {blockedNote(session)}
                </p>
              ) : null}
              {!session.archived && !isTerminalStatus(session.status) ? (
                <form
                  className="raise-budget"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const trimmedBudget = budgetDraft.trim();
                    let next: number | null = null;
                    if (trimmedBudget !== "") {
                      const parsed = Number(trimmedBudget);
                      if (!Number.isInteger(parsed) || parsed < 1) {
                        setError("The token budget must be a whole number of at least 1 token, or empty for none.");
                        return;
                      }
                      next = parsed;
                    }
                    setBudgetBusy(true);
                    const eventsBefore = sessionEvents.current;
                    setTokenBudget(token, sessionId, next)
                      .then((updated) => {
                        // A `session` event that arrived while the request was
                        // in flight is newer than this answer: the page keeps it.
                        if (sessionEvents.current === eventsBefore) setSession(updated);
                        setError(null);
                        setBudgetDraft("");
                      })
                      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
                      .finally(() => setBudgetBusy(false));
                  }}
                >
                  <label htmlFor="raise-budget-input">Raise the token budget</label>
                  <input
                    id="raise-budget-input"
                    data-testid="raise-budget-input"
                    name="tokenBudget"
                    type="number"
                    min={1}
                    placeholder="empty = no budget"
                    value={budgetDraft}
                    onChange={(event) => setBudgetDraft(event.target.value)}
                  />
                  <button type="submit" data-testid="raise-budget" disabled={budgetBusy}>
                    {budgetBusy ? "Saving…" : "Set budget"}
                  </button>
                  <p className="muted">
                    Raising the budget above the tokens the Session has used clears a token-budget block and the
                    Session carries on. Empty removes the budget altogether.
                  </p>
                </form>
              ) : null}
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
                setSession(next);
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
