import { useCallback, useState, type JSX } from "react";

import {
  archiveSession,
  deleteSession,
  fetchSessionHazards,
  purgeSession,
  type GitHazardReport,
  type Session,
  type Tombstone,
} from "../api.ts";
import { isTerminalStatus } from "../format.ts";

interface Props {
  token: string;
  session: Session;
  /** Called with the archived Session the API answered. */
  onArchived: (session: Session) => void;
  /** Called after a delete or a purge: the Session's record is gone. */
  onRemoved: (action: "delete" | "purge", tombstone: Tombstone | null) => void;
  /** Report a failed action (an alert) or clear it (null). */
  onError: (message: string | null) => void;
}

type Action = "archive" | "delete" | "purge";

const LABELS: Record<Action, string> = {
  archive: "Archive",
  delete: "Delete",
  purge: "Purge",
};

/**
 * The retention actions of one Session (ticket 14): **archive** removes its
 * Layers, caches and scratch and keeps the transcripts, Plans, reports and
 * statistics; **delete** also removes the transcripts and Plans and keeps a
 * Tombstone; **purge** removes everything, usage records included, and cannot
 * be undone.
 *
 * Every action asks first. Before the confirmation appears the page runs the
 * **git hazard scan** (`GET /api/sessions/{id}/hazards`) — uncommitted changes,
 * commits no remote has, local-only branches and stashes, in every repository
 * of the Sandbox — and shows what it found as a **warning**. The Operator may
 * go ahead anyway: a hazard is a warning, never a block.
 */
export function SessionRetention({ token, session, onArchived, onRemoved, onError }: Props): JSX.Element {
  const [pending, setPending] = useState<Action | null>(null);
  const [hazards, setHazards] = useState<GitHazardReport | null>(null);
  const [busy, setBusy] = useState(false);
  const sessionId = session.id;
  const over = isTerminalStatus(session.status) && !session.archived;

  /** Ask one action: scan for hazards first, then show the confirmation. */
  const ask = useCallback(
    (action: Action) => {
      setPending(action);
      setHazards(null);
      onError(null);
      fetchSessionHazards(token, sessionId)
        .then((report) => setHazards(report))
        .catch((cause: unknown) => {
          // A Sandbox that cannot be scanned does not block the action; the
          // confirmation says the scan failed rather than claiming it is clean.
          setHazards(null);
          onError(cause instanceof Error ? cause.message : String(cause));
        });
    },
    [onError, sessionId, token],
  );

  const confirm = useCallback(() => {
    if (pending === null) return;
    const action: Action = pending;
    setBusy(true);
    onError(null);
    const run =
      action === "archive"
        ? archiveSession(token, sessionId).then((next) => {
            onArchived(next);
          })
        : action === "delete"
          ? deleteSession(token, sessionId).then((tombstone) => {
              onRemoved("delete", tombstone);
            })
          : purgeSession(token, sessionId).then(() => {
              onRemoved("purge", null);
            });
    run
      .catch((cause: unknown) => onError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => {
        setBusy(false);
        setPending(null);
        setHazards(null);
      });
  }, [onArchived, onError, onRemoved, pending, sessionId, token]);

  const cancel = useCallback(() => {
    setPending(null);
    setHazards(null);
  }, []);

  return (
    <section className="retention" data-testid="session-retention">
      <p className="muted">
        Archive removes the Sandbox&apos;s Layers, caches and scratch and keeps the transcripts, Plans, reports and
        statistics. Delete also removes the transcripts and Plans and keeps a Tombstone with the title, dates, outcome
        and usage. Purge removes everything, usage records included, and cannot be undone.
      </p>
      <div className="retention-actions">
        {session.archived ? null : (
          <button
            type="button"
            data-testid="archive-session"
            disabled={!over || busy}
            title={over ? undefined : "A Session can be archived only once it is over (completed, failed or aborted)."}
            onClick={() => ask("archive")}
          >
            Archive
          </button>
        )}
        <button
          type="button"
          data-testid="delete-session"
          disabled={!over || busy}
          title={over ? undefined : "A Session can be deleted only once it is over (completed, failed or aborted)."}
          onClick={() => ask("delete")}
        >
          Delete
        </button>
        <button
          type="button"
          data-testid="purge-session"
          disabled={!over || busy}
          title={over ? undefined : "A Session can be purged only once it is over (completed, failed or aborted)."}
          onClick={() => ask("purge")}
        >
          Purge
        </button>
      </div>

      {pending === null ? null : (
        <div className="retention-confirm" data-testid="retention-confirm" data-action={pending}>
          <p>
            <strong>{LABELS[pending]} this Session?</strong>{" "}
            {pending === "archive"
              ? "Its Layers, caches and scratch go; its transcripts, Plans and statistics stay."
              : pending === "delete"
                ? "Its files, transcripts and Plans go; a Tombstone keeps its title, dates, outcome and usage, and its usage records stay."
                : "Everything goes: its files, transcripts, Plans, Tombstone and usage records. This cannot be undone."}
          </p>
          <div data-testid="hazard-warning">
            {hazards === null ? (
              <p className="muted" data-testid="hazard-scan-pending">
                Scanning the Sandbox for git hazards…
              </p>
            ) : hazards.hasHazards ? (
              <>
                <p className="warning" data-testid="hazard-scan-summary">
                  <strong>Git hazards found.</strong> The Sandbox holds work that is not in a remote: archiving or
                  deleting it will lose it. The action is not blocked — go ahead only if you mean to.
                </p>
                <ul className="hazard-list">
                  {hazards.repos
                    .filter((repo) => repo.hasHazards)
                    .map((repo) => (
                      <li key={repo.path === "" ? "." : repo.path} data-testid="hazard-repo" data-repo-path={repo.path}>
                        <code>{repo.path === "" ? "(Sandbox root)" : repo.path}</code>
                        {repo.uncommitted.length > 0 ? (
                          <p data-testid="hazard-uncommitted">
                            <strong>Uncommitted changes:</strong> {repo.uncommitted.join(", ")}
                          </p>
                        ) : null}
                        {repo.unpushedCommits.length > 0 ? (
                          <p data-testid="hazard-unpushed">
                            <strong>Commits no remote has:</strong> {repo.unpushedCommits.join(", ")}
                          </p>
                        ) : null}
                        {repo.localOnlyBranches.length > 0 ? (
                          <p data-testid="hazard-branches">
                            <strong>Local-only branches:</strong> {repo.localOnlyBranches.join(", ")}
                          </p>
                        ) : null}
                        {repo.stashes.length > 0 ? (
                          <p data-testid="hazard-stashes">
                            <strong>Stashes:</strong> {repo.stashes.join(", ")}
                          </p>
                        ) : null}
                      </li>
                    ))}
                </ul>
              </>
            ) : (
              <p className="muted" data-testid="hazard-scan-summary">
                No git hazards: every repository in the Sandbox is committed, pushed and stash-free.
              </p>
            )}
          </div>
          <button type="button" data-testid={`confirm-${pending}`} disabled={busy} onClick={confirm}>
            {busy ? "Working…" : `${LABELS[pending]} it`}
          </button>{" "}
          <button type="button" className="link" data-testid="cancel-retention" disabled={busy} onClick={cancel}>
            Cancel
          </button>
        </div>
      )}
    </section>
  );
}
