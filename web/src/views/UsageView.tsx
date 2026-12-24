import { useCallback, useEffect, useRef, useState, type JSX } from "react";

import {
  errorText,
  fetchTombstones,
  fetchUsage,
  type UsageReport,
  type UsageTotals,
} from "../api.ts";
import { useSideReads } from "../hooks.ts";
import { Problems } from "../forms/fields.tsx";
import { costLabel, requestsLabel, tokenBreakdown, tokensLabel } from "../cost.ts";
import { useEventView, type EventClient } from "../events.ts";

interface Props {
  token: string;
  /** The page's one WebSocket client; this page subscribes to the `overview` view. */
  events: EventClient | null;
}

/** One row of a usage table: its key, its label parts and its totals. */
function UsageRow({
  testId,
  data,
  label,
  usage,
  suffix,
}: {
  testId: string;
  data: Record<string, string>;
  label: JSX.Element | string;
  usage: UsageTotals;
  /** Extra markup after the label (a tombstoned Session's marker, ticket 14). */
  suffix?: JSX.Element;
}): JSX.Element {
  const label_ = costLabel(usage);
  const dataAttributes: Record<string, string> = {};
  for (const [key, value] of Object.entries(data)) dataAttributes[`data-${key}`] = value;
  return (
    <tr data-testid={testId} {...dataAttributes}>
      <th scope="row">
        {label}
        {suffix}
      </th>
      <td data-testid={`${testId}-requests`}>{requestsLabel(usage)}</td>
      <td data-testid={`${testId}-tokens`} title={tokenBreakdown(usage.tokens)}>
        {tokensLabel(usage)}
      </td>
      <td data-testid={`${testId}-cost`}>
        {label_.text}
        {label_.note === null ? null : <span className="muted"> ({label_.note})</span>}
      </td>
    </tr>
  );
}

/**
 * The usage page (ticket 13): what every recorded model request used and is
 * estimated to have cost — in total, per UTC day, per Provider, per Session
 * and per Agent.
 *
 * The report comes from REST once, then the page follows the `overview` view
 * of the page's one WebSocket: a `session` event says a request was recorded
 * or a Session changed, so the report is fetched again (coalesced, at most a
 * few times a second, and again after a reconnect or a dropped burst). There
 * is no polling interval.
 *
 * **Usage history includes Tombstones** (ticket 14): a deleted Session's usage
 * records stay, so its row is still here — marked `tombstoned`, from
 * `GET /api/tombstones` — and a purge, which removes those records, makes the
 * row disappear.
 */
export function UsageView({ token, events }: Props): JSX.Element {
  const [report, setReport] = useState<UsageReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { problems: readProblems, read } = useSideReads();
  /** The Session ids a delete left a Tombstone for (ticket 14). */
  const [tombstoned, setTombstoned] = useState<Set<string>>(new Set());
  const refreshTimer = useRef<number | null>(null);

  const refresh = useCallback(
    (signal?: AbortSignal) => {
      fetchUsage(token, signal)
        .then((result) => {
          setReport(result);
          setError(null);
        })
        .catch((cause: unknown) => {
          if (signal?.aborted === true) return;
          setError(errorText(cause));
        });
    },
    [token],
  );

  const refreshTombstones = useCallback(
    (signal?: AbortSignal) => {
      read(
        "Which Sessions were deleted",
        fetchTombstones(token, signal),
        (list) => setTombstoned(new Set(list.map((tombstone) => tombstone.sessionId))),
        signal,
      );
    },
    [read, token],
  );

  useEffect(() => {
    const controller = new AbortController();
    refresh(controller.signal);
    refreshTombstones(controller.signal);
    return () => {
      controller.abort();
      if (refreshTimer.current !== null) window.clearTimeout(refreshTimer.current);
      refreshTimer.current = null;
    };
  }, [refresh, refreshTombstones]);

  /** Fetch the report again, at most once per 150 ms however many events arrive. */
  const scheduleRefresh = useCallback(() => {
    if (refreshTimer.current !== null) return;
    refreshTimer.current = window.setTimeout(() => {
      refreshTimer.current = null;
      refresh();
      refreshTombstones();
    }, 150);
  }, [refresh, refreshTombstones]);

  useEventView(
    events,
    { kind: "overview" },
    (event) => {
      // Every recorded request publishes its Session, which carries the new
      // usage totals; a change of status can also mean a Session finished. A
      // removed Session was deleted (its records stay) or purged (they go).
      if (event.kind === "session" || event.kind === "session.removed") scheduleRefresh();
    },
    () => {
      refresh();
      refreshTombstones();
    },
  );

  const totalsNote = report === null ? null : costLabel(report.totals);

  return (
    <div className="stack">
      <section className="panel">
        <h2>Usage and cost</h2>
        <Problems of={readProblems} />
        {error !== null ? (
          <p className="error" role="alert" data-testid="usage-error">
            {error}
          </p>
        ) : null}
        {report === null ? (
          <p className="status">Loading…</p>
        ) : report.totals.requests === 0 ? (
          <>
            <p className="status" data-testid="usage-empty">
              No model request has been recorded yet. A Session&apos;s requests appear here as they complete.
            </p>
            <p className="muted">
              A request is estimated from its token counts and the price of its model at the time: the price comes
              from the catalog, or from the Operator on the Providers page. A model with no price is unpriced: its
              tokens are counted here and add no cost.
            </p>
          </>
        ) : (
          <>
            <dl className="facts" data-testid="usage-total">
              <dt>Requests</dt>
              <dd data-testid="usage-total-requests">{requestsLabel(report.totals)}</dd>
              <dt>Tokens</dt>
              <dd data-testid="usage-total-tokens">{tokensLabel(report.totals)}</dd>
              <dt>Token breakdown</dt>
              <dd data-testid="usage-total-breakdown">{tokenBreakdown(report.totals.tokens)}</dd>
              <dt>Estimated cost</dt>
              <dd>
                <span data-testid="usage-total-cost">{totalsNote?.text ?? "—"}</span>
                {totalsNote?.note === null || totalsNote === null ? null : (
                  <>
                    {" "}
                    <span className="muted" data-testid="usage-total-cost-note">
                      ({totalsNote.note})
                    </span>
                  </>
                )}
              </dd>
            </dl>
            <p className="muted">
              An estimate: each request&apos;s tokens times the price of its model when it was made, in micro-USD
              (one millionth of a dollar). A price edited later applies to later requests only — the totals already
              recorded keep their price. Days are UTC days.
            </p>

            <h3>Per UTC day</h3>
            <table className="usage-table" data-testid="usage-by-day">
              <thead>
                <tr>
                  <th scope="col">Day (UTC)</th>
                  <th scope="col">Requests</th>
                  <th scope="col">Tokens</th>
                  <th scope="col">Estimated cost</th>
                </tr>
              </thead>
              <tbody>
                {report.byDay.map((entry) => (
                  <UsageRow
                    key={entry.day}
                    testId="usage-day"
                    data={{ day: entry.day }}
                    label={entry.day}
                    usage={entry}
                  />
                ))}
              </tbody>
            </table>

            <h3>Per Provider</h3>
            <table className="usage-table" data-testid="usage-by-provider">
              <thead>
                <tr>
                  <th scope="col">Provider</th>
                  <th scope="col">Requests</th>
                  <th scope="col">Tokens</th>
                  <th scope="col">Estimated cost</th>
                </tr>
              </thead>
              <tbody>
                {report.byProvider.map((entry) => (
                  <UsageRow
                    key={entry.providerId}
                    testId="usage-provider"
                    data={{ provider: entry.providerId }}
                    label={<code>{entry.providerId}</code>}
                    usage={entry}
                  />
                ))}
              </tbody>
            </table>

            <h3>Per Session</h3>
            <table className="usage-table" data-testid="usage-by-session">
              <thead>
                <tr>
                  <th scope="col">Session</th>
                  <th scope="col">Requests</th>
                  <th scope="col">Tokens</th>
                  <th scope="col">Estimated cost</th>
                </tr>
              </thead>
              <tbody>
                {report.bySession.map((entry) => (
                  <UsageRow
                    key={entry.sessionId}
                    testId="usage-session"
                    data={{ session: entry.sessionId, tombstoned: tombstoned.has(entry.sessionId) ? "true" : "false" }}
                    label={<code>{entry.sessionId}</code>}
                    usage={entry}
                    suffix={
                      tombstoned.has(entry.sessionId) ? (
                        <>
                          {" "}
                          <span
                            className="badge status-tombstone"
                            data-testid="usage-session-tombstone"
                            title="This Session was deleted: usage history keeps its records"
                          >
                            tombstoned
                          </span>
                        </>
                      ) : (
                        <></>
                      )
                    }
                  />
                ))}
              </tbody>
            </table>

            <h3>Per Agent</h3>
            <table className="usage-table" data-testid="usage-by-agent">
              <thead>
                <tr>
                  <th scope="col">Agent</th>
                  <th scope="col">Requests</th>
                  <th scope="col">Tokens</th>
                  <th scope="col">Estimated cost</th>
                </tr>
              </thead>
              <tbody>
                {report.byAgent.map((entry) => (
                  <UsageRow
                    key={`${entry.sessionId}/${entry.agentId}`}
                    testId="usage-agent"
                    data={{ session: entry.sessionId, slot: entry.slot }}
                    label={
                      <>
                        <code>{entry.sessionId}</code> · <code>{entry.slot}</code>
                      </>
                    }
                    usage={entry}
                  />
                ))}
              </tbody>
            </table>
          </>
        )}
      </section>
    </div>
  );
}
