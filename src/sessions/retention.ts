/**
 * What happens to a Session's data: disk use and the disk guard, archive, delete, purge.
 */
import fs from "node:fs";
import path from "node:path";
import type { FactoryEventSink } from "../daemon/events.ts";
import type { FactoryStore, SessionRow } from "../daemon/store.ts";
import { FactoryError, conflict, errorMessage, notFound } from "../errors.ts";
import { sessionTitleOf } from "../notifications/content.ts";
import type { RaiseNotificationInput } from "../notifications/service.ts";
import { measureDir } from "../sandbox/format.ts";
import { removeTree, unmountViewsUnder } from "../sandbox/fuse.ts";
import { type SandboxStore, openSandbox, sandboxStoreRoot, storeFilePath } from "../sandbox/store.ts";
import { SandboxError } from "../sandbox/types.ts";
import type {
  GitHazardReport,
  Notification,
  PurgeResponse,
  Session,
  SessionStorage,
  StorageReport,
  Tombstone,
} from "../schema.ts";
import { SettingsService } from "../settings.ts";
import { sessionSkillsDir } from "../skills/service.ts";
import { DiskGuard, type FreeSpaceProbe } from "../storage/disk.ts";
import { StorageService } from "../storage/service.ts";
import { sessionCachesRoot } from "./caches.ts";
import { isTerminalStatus, toTombstone } from "./records.ts";
import type { RunningSession } from "./running.ts";

/** The hazard scan of one store, turning its errors into the API's answers. */
export function scanHazardsOf(store: SandboxStore): GitHazardReport {
  try {
    return store.scanGitHazards();
  } catch (error) {
    if (error instanceof SandboxError) {
      if (error.code === "git_unavailable") throw new FactoryError(503, "git_unavailable", error.message);
      throw new FactoryError(500, "internal_error", `the Sandbox could not be scanned: ${error.message}`);
    }
    throw error;
  }
}

/** "12.3 GB", "512 MB", "0 B": bytes for a log line or a notice message. */
export function formatBytesForLog(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "kB", "MB", "GB", "TB", "PB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return unit === 0 ? `${value} B` : `${value.toFixed(1)} ${units[unit] as string}`;
}

/** What SessionRetention asks of the Factory. */
export interface SessionRetentionHost {
  getSession(id: string): Session;
  requireSession(id: string): SessionRow;
  notify(input: RaiseNotificationInput): Notification | null;
}

/** What SessionRetention works with: the Factory's own parts. */
export interface SessionRetentionDeps {
  home: string;
  store: FactoryStore;
  log: (line: string) => void;
  running: Map<string, RunningSession>;
  settings: SettingsService;
  events: FactoryEventSink | undefined;
  freeSpace: FreeSpaceProbe;
  diskGuard: DiskGuard;
  storage: StorageService;
}

/** Keeps, archives and removes the data of a Factory's Sessions (ticket 14). */
export class SessionRetention {
  readonly #home: string;
  readonly #store: FactoryStore;
  readonly #log: (line: string) => void;
  readonly #running: Map<string, RunningSession>;
  readonly #settings: SettingsService;
  readonly #events: FactoryEventSink | undefined;
  readonly #freeSpace: FreeSpaceProbe;
  readonly #diskGuard: DiskGuard;
  readonly #storage: StorageService;
  readonly #host: SessionRetentionHost;

  constructor(deps: SessionRetentionDeps, host: SessionRetentionHost) {
    this.#home = deps.home;
    this.#store = deps.store;
    this.#log = deps.log;
    this.#running = deps.running;
    this.#settings = deps.settings;
    this.#events = deps.events;
    this.#freeSpace = deps.freeSpace;
    this.#diskGuard = deps.diskGuard;
    this.#storage = deps.storage;
    this.#host = host;
  }

  /** `GET /api/sessions/{id}/storage`: what one Session uses on disk. */
  async sessionStorage(sessionId: string): Promise<SessionStorage> {
    const row = this.#store.getSession(sessionId);
    if (row === null) throw notFound(`no Session ${sessionId}`);
    return await this.#storage.sessionStorage(row);
  }

  /** `GET /api/storage`: free space, the guard, the data directory and every Session with its Layers. */
  async storageReport(): Promise<StorageReport> {
    let freeBytes = this.#diskGuard.freeBytes ?? 0;
    let totalBytes = this.#diskGuard.totalBytes ?? 0;
    try {
      freeBytes = this.#freeSpace.freeBytes();
      totalBytes = this.#freeSpace.totalBytes();
    } catch (error) {
      this.#log(`storage: free space could not be read: ${errorMessage(error)}`);
    }
    return await this.#storage.report({
      freeBytes,
      totalBytes,
      guard: {
        active: this.#diskGuard.active,
        activatedAt: this.#diskGuard.activatedAt,
        thresholdBytes: this.#settings.diskGuardFreeBytes(),
      },
    });
  }

  /**
   * The disk guard became active: free space crossed below the threshold.
   * Every Session that is not finished is paused — a Session that is already
   * paused keeps its pause, an `awaiting_final_approval` one is paused too, a
   * completed, failed or aborted one is left alone — and the owner is
   * notified. New launches are refused while the guard is active.
   */
  pauseAllForDiskGuard(): void {
    const paused: string[] = [];
    let alreadyPaused = 0;
    let finished = 0;
    for (const row of this.#store.listSessions()) {
      if (isTerminalStatus(row.status)) {
        finished += 1;
        continue;
      }
      // A live run's gate is closed too: a Session whose row says paused but
      // whose run was not yet told must not make another model request.
      this.#running.get(row.id)?.gate.pause();
      if (row.paused) {
        alreadyPaused += 1;
        continue;
      }
      // The reason is recorded so the pause makes the Session **blocked**: the
      // needs-you inbox lists it until the Operator resumes it (ticket 15).
      this.#store.setSessionPaused(row.id, true, "disk_guard");
      paused.push(row.id);
    }
    this.#log(
      `disk guard: paused ${paused.length} Session(s)${alreadyPaused === 0 ? "" : ` (${alreadyPaused} were paused already)`}` +
        `${finished === 0 ? "" : `; ${finished} finished Session(s) untouched`}` +
        `${paused.length === 0 ? "" : `: ${paused.join(", ")}`}`,
    );
    const freeBytes = this.#diskGuard.freeBytes ?? 0;
    const thresholdBytes = this.#diskGuard.thresholdBytes;
    // The guard's own notice: the Owner only, one per crossing (the dedupe key
    // is the crossing's activation time, so a repeated check inside one
    // crossing can never raise a second one).
    const crossing = this.#diskGuard.activatedAt ?? new Date().toISOString();
    this.#host.notify({
      kind: "disk_guard",
      dedupeKey: `disk_guard:${crossing}`,
      sessionId: null,
      message:
        `The Factory's data filesystem has ${formatBytesForLog(freeBytes)} free, below the threshold of ` +
        `${formatBytesForLog(thresholdBytes)}. Every Session that was not finished was paused and new launches ` +
        "are refused until free space recovers. Nothing resumes on its own: free some space, then resume the " +
        "Sessions you want to continue.",
      freeBytes,
      thresholdBytes,
    });
    // Every Session the guard just paused is **blocked**. The disk guard
    // notifies the Owner only (SPEC, Notifications), so these go to the Owner's
    // address and never to a Session's recipients: the pause is the Factory's
    // disk, not the Session's work.
    for (const sessionId of paused) {
      const row = this.#store.getSession(sessionId);
      if (row === null) continue;
      this.#host.notify({
        kind: "session_blocked",
        dedupeKey: `session_blocked:${sessionId}:disk_guard:${crossing}`,
        sessionId,
        ownerOnly: true,
        reason: "disk_guard",
      });
    }
  }

  /** `GET /api/tombstones`: every Tombstone, most recently deleted first. */
  tombstones(): Tombstone[] {
    return this.#store.listTombstones().map(toTombstone);
  }

  /**
   * `GET /api/sessions/{id}/hazards`: the git hazard scan of every repository
   * in a Session's Sandbox — uncommitted changes, commits not pushed to any
   * remote, local-only branches and stashes, per repository. It is a
   * **warning** the Dashboard shows before an archive or a delete; neither
   * action is blocked by a hazard.
   *
   * The scan runs host `git` against a throw-away read-only view mounted over
   * the Sandbox's current Layer stack (the store's `scanGitHazards`), so
   * nothing a scan does reaches the Sandbox: no Layer, Checkpoint or index file
   * changes. A running Session's worker Overlay is not part of the stack, so
   * hazards that exist only in the worker's unsubmitted work are not seen — a
   * finished Session's work is in its Layers. An archived Session has no Layers
   * to scan and reports nothing; a Session with no Sandbox either.
   */
  sessionHazards(sessionId: string): GitHazardReport {
    const row = this.#host.requireSession(sessionId);
    const live = this.#running.get(sessionId)?.store ?? null;
    if (live !== null) return scanHazardsOf(live);
    const root = sandboxStoreRoot(this.#home, sessionId);
    if (!fs.existsSync(storeFilePath(root))) return { repos: [], hasHazards: false };
    if (row.archived) return { repos: [], hasHazards: false };
    const store = openSandbox({ root }, { log: this.#log, garbageCollect: false });
    try {
      return scanHazardsOf(store);
    } finally {
      store.close();
    }
  }

  /**
   * `POST /api/sessions/{id}/archive`: reclaim a finished Session's disk space
   * and keep its record. Removes the Sandbox's Layers, Overlays, views, Notes,
   * exports and scratch, the Session's Cache path directories, its Agents'
   * scratch and its `/skills` view; keeps the transcripts, Plans, reports and
   * statistics (the Session row, its usage records and its transcript files),
   * so `GET /api/sessions/{id}` and its transcript stay readable and the
   * Session shows as archived (`archived: true`).
   *
   * A Session that is not finished cannot be archived (`409 invalid_state`):
   * abort it first. Archiving is idempotent — an archived Session comes back
   * unchanged, with the `archivedAt` it had. An archived Session is read-only:
   * pause, resume, abort, Final approval, a human message and an export are all
   * `409 invalid_state`.
   */
  archiveSession(sessionId: string): Session {
    const row = this.#host.requireSession(sessionId);
    if (row.archived) return this.#host.getSession(sessionId);
    this.#requireRetirable(row, "archived");
    this.#dropSandbox(sessionId);
    this.#store.setSessionArchived(sessionId, true);
    this.#log(`session ${sessionId}: archived (Layers, caches and scratch removed; transcripts, Plans and statistics kept)`);
    return this.#host.getSession(sessionId);
  }

  /**
   * `POST /api/sessions/{id}/delete`: like an archive, but the transcripts and
   * Plans go too, and a **Tombstone** keeps the Session's identity and its
   * numbers — title, Project (ticket 30), dates, usage and cost, outcome and
   * the pull request links its Agents were bound to (tickets 30 and 31).
   *
   * Deletes the Session's whole directory, removes its Session row (its Agents
   * and human messages go with it) and stores the Tombstone. **Usage records
   * are kept**: `GET /api/usage` totals do not move, and the deleted Session
   * still appears in usage history, marked as tombstoned. Deleting is
   * idempotent: the same call again returns the Tombstone the first one stored.
   * A Session that is not finished cannot be deleted (`409 invalid_state`).
   */
  deleteSession(sessionId: string): Tombstone {
    const existing = this.#store.getTombstone(sessionId);
    const row = this.#store.getSession(sessionId);
    if (existing !== null) {
      // A delete whose Session row a crash left behind: finish the job.
      if (row !== null) {
        if (!isTerminalStatus(row.status)) this.#requireRetirable(row, "deleted");
        this.#removeSessionDir(sessionId);
        this.#store.deleteSession(sessionId);
      }
      this.#store.deleteNotificationsForSession(sessionId);
      return toTombstone(existing);
    }
    if (row === null) throw notFound(`no Session ${sessionId}`);
    this.#requireRetirable(row, "deleted");
    this.#removeSessionDir(sessionId);
    const stored = this.#store.putTombstone({
      sessionId: row.id,
      workflow: row.workflow,
      model: row.model,
      title: sessionTitleOf(row.prompt),
      // The Project the Session was launched in (ticket 30); null outside any.
      project: row.project,
      createdAt: row.createdAt,
      finishedAt: row.finishedAt,
      archivedAt: row.archivedAt,
      deletedAt: new Date().toISOString(),
      outcomeStatus: row.status,
      outcomeError: row.error,
      usage: this.#store.usageTotalsForSession(row.id),
      // The pull requests the Session's Agents were bound to (ticket 31): the
      // Tombstone keeps them after the Bindings themselves cascade away with
      // the Session row.
      prLinks: this.#store
        .listBindings({ sessionId: row.id })
        .filter((binding) => binding.kind === "pr")
        .map((binding) => binding.url),
    });
    this.#store.deleteSession(row.id);
    // A delete takes the Session's notifications with it (ticket 15): no
    // record of it stays in the inbox or in GET /api/notifications. Owner
    // notices have no Session and stay.
    const notificationsRemoved = this.#store.deleteNotificationsForSession(row.id);
    this.#log(
      `session ${sessionId}: deleted (files, transcripts and Plans removed; a Tombstone keeps title, dates, ` +
        `outcome and usage; the usage records stay; ${notificationsRemoved} notification(s) removed)`,
    );
    this.#sessionRemoved(sessionId);
    return toTombstone(stored);
  }

  /**
   * `POST /api/sessions/{id}/purge`: remove **everything** the Session left —
   * its directory (transcripts and Plans included), its Session row, its
   * Tombstone if it was deleted and its usage records, so its totals leave
   * `GET /api/usage` for good. It is the one action that undoes usage history,
   * and it cannot be undone: there is nothing left to archive, delete, export
   * or look up afterwards, and a second purge is `404 not_found`.
   *
   * Purge also finishes a **delete**: the id of a deleted Session can be purged
   * to drop its Tombstone and its usage records. A Session that is not
   * finished cannot be purged (`409 invalid_state`): abort it first.
   */
  purgeSession(sessionId: string): PurgeResponse {
    const row = this.#store.getSession(sessionId);
    if (row !== null) this.#requireRetirable(row, "purged");
    const tombstone = this.#store.getTombstone(sessionId);
    const dir = path.join(this.#home, "sessions", sessionId);
    const hadDir = fs.existsSync(dir);
    const usageRecords = this.#store.countUsageForSession(sessionId);
    const notificationRows = this.#store.listNotifications({ sessionId }).length;
    if (row === null && tombstone === null && usageRecords === 0 && !hadDir && notificationRows === 0) {
      throw notFound(`no Session ${sessionId}`);
    }
    const removed: string[] = [];
    const bytesFreed = hadDir ? this.#removeSessionDir(sessionId) : 0;
    if (hadDir) removed.push("files");
    if (tombstone !== null) {
      this.#store.deleteTombstone(sessionId);
      removed.push("tombstone");
    }
    if (row !== null) {
      this.#store.deleteSession(sessionId);
      removed.push("session");
    }
    const usageRecordsRemoved = this.#store.deleteUsageForSession(sessionId);
    if (usageRecordsRemoved > 0) removed.push("usageRecords");
    // A purge takes the Session's notifications too (ticket 15) — including
    // any a delete left behind (a purge of a deleted Session).
    const notificationsRemoved = this.#store.deleteNotificationsForSession(sessionId);
    if (notificationsRemoved > 0) removed.push("notifications");
    this.#log(
      `session ${sessionId}: purged (removed ${removed.join(", ") || "nothing"}; ` +
        `${usageRecordsRemoved} usage record(s) deleted, so its totals leave the usage history)`,
    );
    if (row !== null) this.#sessionRemoved(sessionId);
    return { sessionId, removed, usageRecordsRemoved, bytesFreed };
  }

  /** Archive, delete and purge take a Session that is over: a live one is a `409`. */
  #requireRetirable(row: SessionRow, what: string): void {
    if (!isTerminalStatus(row.status) || this.#running.has(row.id)) {
      throw conflict(
        "invalid_state",
        `the Session ${row.id} is ${row.status}, so it cannot be ${what}: a Session can be archived, deleted or ` +
          "purged only once it is over (completed, failed or aborted). Abort it first",
      );
    }
  }

  /** Publish that a Session's record is gone (`session.removed`, ticket 14). */
  #sessionRemoved(sessionId: string): void {
    try {
      this.#events?.sessionRemoved(sessionId);
    } catch (error) {
      this.#log(`session ${sessionId}: the removal event could not be published: ${errorMessage(error)}`);
    }
  }

  /**
   * Take a Session's Sandbox away (an archive): archive the store — its Layers,
   * Overlays, views, Notes, exports and scratch go — and remove everything else
   * that is neither a transcript nor a Plan: the Session's Cache path
   * directories, its Agents' scratch spaces and its `/skills` view. A Session
   * with no store (one that never got to run) is fine; nothing here throws.
   */
  #dropSandbox(sessionId: string): void {
    this.#storage.forget(sessionId);
    const root = sandboxStoreRoot(this.#home, sessionId);
    try {
      if (fs.existsSync(storeFilePath(root))) {
        const live = this.#running.get(sessionId)?.store ?? null;
        const store = live ?? openSandbox({ root }, { log: this.#log, garbageCollect: false });
        try {
          store.archive();
        } finally {
          if (live === null) store.close();
        }
      }
    } catch (error) {
      this.#log(`session ${sessionId}: could not archive its Sandbox store: ${errorMessage(error)}`);
    }
    for (const dir of [sessionCachesRoot(this.#home, sessionId), sessionSkillsDir(this.#home, sessionId)]) {
      this.#removeDir(dir);
    }
    const agentsDir = path.join(this.#home, "sessions", sessionId, "agents");
    let slots: string[] = [];
    try {
      slots = fs.readdirSync(agentsDir);
    } catch {
      slots = [];
    }
    for (const slot of slots) this.#removeDir(path.join(agentsDir, slot, "scratch"));
  }

  /** Remove a Session's whole directory and report the bytes it freed. */
  #removeSessionDir(sessionId: string): number {
    this.#storage.forget(sessionId);
    const dir = path.join(this.#home, "sessions", sessionId);
    let bytes = 0;
    try {
      bytes = measureDir(dir).bytes;
    } catch {
      bytes = 0;
    }
    this.#removeDir(dir);
    return bytes;
  }

  /** Remove one directory of a Session, unmounting any view a crash left mounted inside it. */
  #removeDir(dir: string): void {
    try {
      unmountViewsUnder(dir, this.#log);
    } catch (error) {
      this.#log(`could not unmount a view under ${dir}: ${errorMessage(error)}`);
    }
    try {
      removeTree(dir);
    } catch (error) {
      this.#log(`could not remove ${dir}: ${errorMessage(error)}`);
    }
  }
}
