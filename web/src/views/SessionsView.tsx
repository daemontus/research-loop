import { useCallback, useEffect, useRef, type JSX } from "react";

import { pauseAdvice, pauseLabel, pauseWhy } from "../../../src/notifications/pause-text.ts";
import { fetchSessions, fetchStorage, fetchTombstones, type Session, type SessionStorage } from "../api.ts";
import { costLabel, sumUsage, tokensLabel } from "../cost.ts";
import { useEventView, type EventClient } from "../events.ts";
import { activeAgentsLabel, formatBytes, progressLabel, statusLabel, timeLabel } from "../format.ts";
import { Problems } from "../forms/fields.tsx";
import { useResource } from "../hooks.ts";
import { failureLine, isBlocked } from "./SessionOutcome.tsx";

interface Props {
  token: string;
  /** The page's one WebSocket client; the overview subscribes to the `overview` view. */
  events: EventClient | null;
  /**
   * Open one Session: a one-shot Session goes straight to its Agent's
   * transcript (the Session page is skipped), another Workflow to its page.
   */
  onOpen: (session: Session) => void;
}

/** Put a Session that changed into the list, newest first. */
function upsertSession(current: Session[] | null, next: Session): Session[] {
  if (current === null) return [next];
  const index = current.findIndex((session) => session.id === next.id);
  if (index >= 0) {
    const copy = [...current];
    copy[index] = next;
    return copy;
  }
  return [next, ...current];
}

/** Whether a change of a Session may have changed what it uses on disk in a way worth measuring again. */
function movesDisk(previous: Session | undefined, next: Session): boolean {
  return (
    previous === undefined ||
    previous.status !== next.status ||
    previous.paused !== next.paused ||
    previous.archived !== next.archived
  );
}

/**
 * The factory overview: every Session with its status, rough progress, active
 * Agents, its token usage and estimated cost and what it uses on disk (with
 * the free space of the data filesystem beside it and the disk guard's banner
 * when it is active). The Tombstones a delete left are listed below.
 *
 * It updates live from the `overview` view of the page's one WebSocket; there
 * is no polling. Disk use is measured by the daemon, which walks every
 * Session's directory for it, and a running Session sends an event per model
 * request: the report is read again only when a Session appears, changes its
 * state or goes away, and after a resync.
 */
export function SessionsView({ token, events, onOpen }: Props): JSX.Element {
  const sessionList = useResource((signal) => fetchSessions(token, signal), [token]);
  const storageReport = useResource((signal) => fetchStorage(token, signal), [token]);
  const tombstoneList = useResource((signal) => fetchTombstones(token, signal), [token]);
  const sessions = sessionList.data;
  const storage = storageReport.data;
  const tombstones = tombstoneList.data;
  const known = useRef(new Map<string, Session>());
  const storageTimer = useRef<number | null>(null);

  useEffect(() => {
    known.current = new Map((sessions ?? []).map((session) => [session.id, session]));
  }, [sessions]);

  const refreshStorage = useCallback((): void => {
    storageReport.reload();
    tombstoneList.reload();
  }, [storageReport.reload, tombstoneList.reload]);

  /** Read the disk numbers and the Tombstones again, at most once per 200 ms. */
  const scheduleStorageRefresh = useCallback((): void => {
    if (storageTimer.current !== null) return;
    storageTimer.current = window.setTimeout(() => {
      storageTimer.current = null;
      refreshStorage();
    }, 200);
  }, [refreshStorage]);

  useEffect(
    () => () => {
      if (storageTimer.current !== null) window.clearTimeout(storageTimer.current);
      storageTimer.current = null;
    },
    [],
  );

  useEventView(
    events,
    { kind: "overview" },
    (event) => {
      if (event.kind === "session") {
        const previous = known.current.get(event.session.id);
        known.current.set(event.session.id, event.session);
        sessionList.set((current) => upsertSession(current, event.session));
        if (movesDisk(previous, event.session)) scheduleStorageRefresh();
        return;
      }
      if (event.kind === "session.removed") {
        known.current.delete(event.sessionId);
        sessionList.set((current) => current?.filter((item) => item.id !== event.sessionId) ?? null);
        tombstoneList.set((current) => current?.filter((item) => item.sessionId !== event.sessionId) ?? null);
        scheduleStorageRefresh();
      }
    },
    (info) => {
      sessionList.reload();
      if (info.reason !== "subscribed") refreshStorage();
    },
  );

  /** What one Session uses on disk, from the storage report; null until it has loaded. */
  const storageOf = (sessionId: string): SessionStorage | null =>
    storage?.sessions.find((entry) => entry.sessionId === sessionId) ?? null;

  // The cost of the Sessions listed here: each Session's usage totals come
  // with the Session record, so the overview needs no second request.
  const totalUsage = sessions === null ? null : sumUsage(sessions.map((session) => session.usage));

  return (
    <div className="stack">
      <section className="panel">
        <h2>Sessions</h2>
        {storage === null ? null : (
          <p className="muted" data-testid="storage-summary">
            <span data-testid="storage-free">{formatBytes(storage.filesystem.freeBytes)} free</span> of{" "}
            <span data-testid="storage-total">{formatBytes(storage.filesystem.totalBytes)}</span>
            {" · "}
            <span data-testid="storage-factory">{formatBytes(storage.factory.totalBytes)}</span> used by the Factory
            {" · "}
            <span data-testid="storage-threshold">
              disk guard threshold {formatBytes(storage.guard.thresholdBytes)}
            </span>
          </p>
        )}
        {storage !== null && storage.guard.active ? (
          <p className="warning" role="alert" data-testid="disk-guard-banner">
            <strong>The disk guard is active.</strong> Free space ({formatBytes(storage.filesystem.freeBytes)}) is
            below the threshold of {formatBytes(storage.guard.thresholdBytes)}: every Session that was not finished
            was paused and new launches are refused. Free some space; the guard clears itself, and Sessions stay
            paused until you resume them.
          </p>
        ) : null}
        {totalUsage === null || totalUsage.requests === 0 ? null : (
          <p className="muted" data-testid="sessions-usage-total">
            <span data-testid="sessions-total-tokens">{tokensLabel(totalUsage)}</span> in{" "}
            {totalUsage.requests} {totalUsage.requests === 1 ? "request" : "requests"}
            {" · "}
            <span data-testid="sessions-total-cost">{costLabel(totalUsage).text}</span> estimated cost
            {totalUsage.unpricedRequests > 0
              ? ` (${totalUsage.unpricedRequests} unpriced ${
                  totalUsage.unpricedRequests === 1 ? "request" : "requests"
                } not included)`
              : ""}
          </p>
        )}
        <Problems
          of={[
            ["The Sessions", sessionList.error],
            ["The disk use", storageReport.error],
            ["The Tombstones", tombstoneList.error],
          ]}
        />
        {sessions === null ? (
          <p className="status">Loading…</p>
        ) : sessions.length === 0 ? (
          <p className="status" data-testid="sessions-empty">
            No Sessions yet. <a href="#/launch">Launch one.</a>
          </p>
        ) : (
          <ul className="session-list">
            {sessions.map((session) => (
              <li key={session.id} data-testid="session" data-session-id={session.id} className="session-row">
                <div className="session-row-head">
                  <button
                    type="button"
                    className="link"
                    data-testid="open-session"
                    onClick={() => onOpen(session)}
                  >
                    <span className="session-prompt">{session.prompt}</span>
                  </button>
                  <span className={`badge status-${session.status}`} data-testid="session-status">
                    {statusLabel(session.status)}
                  </span>
                  {session.paused ? (
                    <span className="badge status-paused" data-testid="session-paused">
                      {pauseLabel(session.pauseReason)}
                    </span>
                  ) : null}
                  {session.archived ? (
                    <span
                      className="badge status-archived"
                      data-testid="session-archived"
                      title="Archived: its Layers, caches and scratch are gone; transcripts, Plans and statistics stay"
                    >
                      archived
                    </span>
                  ) : null}
                </div>
                {failureLine(session) === null ? null : (
                  <p className="error session-row-error" data-testid="session-row-error">
                    {failureLine(session)}
                  </p>
                )}
                {session.questions.length === 0 ? null : (
                  <p className="warning session-row-error" data-testid="session-row-question">
                    Needs an answer: {session.questions[0]?.question}
                  </p>
                )}
                {isBlocked(session) ? (
                  <p className="warning session-row-error" data-testid="session-row-blocked">
                    Blocked: {pauseWhy(session.pauseReason)}. {pauseAdvice(session.pauseReason)}
                  </p>
                ) : null}
                <dl className="session-row-facts">
                  <dt>Progress</dt>
                  <dd data-testid="session-progress">{progressLabel(session)}</dd>
                  <dt>Active Agents</dt>
                  <dd data-testid="session-active-agents">{activeAgentsLabel(session)}</dd>
                  <dt>Cost</dt>
                  <dd>
                    <span
                      data-testid="session-cost"
                      title="Estimated from the token usage and the model's price"
                    >
                      {costLabel(session.usage).text}
                    </span>{" "}
                    <span className="muted" data-testid="session-tokens">
                      {tokensLabel(session.usage)}
                    </span>
                    {costLabel(session.usage).note === null ? null : (
                      <>
                        {" "}
                        <span className="muted" data-testid="session-cost-note">
                          {costLabel(session.usage).note}
                        </span>
                      </>
                    )}
                  </dd>
                  <dt>Disk</dt>
                  <dd>
                    <span
                      data-testid="session-disk"
                      data-bytes={storageOf(session.id) === null ? "" : String(storageOf(session.id)?.totalBytes ?? 0)}
                      title="What this Session's directory uses on the data filesystem"
                    >
                      {storage === null ? "…" : formatBytes(storageOf(session.id)?.totalBytes ?? 0)}
                    </span>{" "}
                    <span className="muted" data-testid="session-layers-count">
                      {(() => {
                        const layers = storageOf(session.id)?.layers.length ?? 0;
                        return layers === 0 ? "no Layers" : `${layers} Layer${layers === 1 ? "" : "s"}`;
                      })()}
                    </span>
                  </dd>
                  <dt>Launched</dt>
                  <dd className="muted">
                    {session.id} · {session.model} · {timeLabel(session.createdAt)}
                  </dd>
                </dl>
              </li>
            ))}
          </ul>
        )}
      </section>

      {tombstones === null || tombstones.length === 0 ? null : (
        <section className="panel" data-testid="tombstones">
          <h2>Tombstones</h2>
          <p className="muted">
            What a deleted Session left behind: its title, its dates, how it ended and what it used. Its transcripts
            and Plans are gone, and its usage records stay — the Usage page still counts them.
          </p>
          <ul className="tombstone-list">
            {tombstones.map((tombstone) => (
              <li key={tombstone.sessionId} data-testid="tombstone" data-session-id={tombstone.sessionId}>
                <span data-testid="tombstone-title">{tombstone.title}</span>{" "}
                <span className={`badge status-${tombstone.outcome.status}`} data-testid="tombstone-outcome">
                  {statusLabel(tombstone.outcome.status)}
                </span>
                <dl className="session-row-facts">
                  <dt>Deleted</dt>
                  <dd className="muted" data-testid="tombstone-deleted">
                    {tombstone.deletedAt}
                  </dd>
                  <dt>Cost</dt>
                  <dd>
                    <span data-testid="tombstone-cost">{costLabel(tombstone.usage).text}</span>{" "}
                    <span className="muted" data-testid="tombstone-tokens">
                      {tokensLabel(tombstone.usage)}
                    </span>
                  </dd>
                  <dt>Session</dt>
                  <dd className="muted">
                    {tombstone.sessionId} · {tombstone.model}
                    {tombstone.project === null ? "" : ` · ${tombstone.project}`}
                  </dd>
                </dl>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
