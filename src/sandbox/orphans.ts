/**
 * Cleaning up what a dead Factory left mounted.
 *
 * A `fuse-overlayfs` view is a host mount served by a daemonised process; when
 * the Factory is killed with SIGKILL the mount stays up until something
 * unmounts it. On the next start (before any Session runs) the Factory sweeps
 * its data directory:
 *
 * - every mount at or below `<home>` is unmounted and stray fuse-overlayfs
 *   processes for it are stopped;
 * - every Sandbox store's throw-away Review views and `tmp` scratch are
 *   removed;
 * - for a Session the Factory is NOT about to resume (a finished, failed or
 *   aborted Session, or an unknown directory), Overlay upper directories are
 *   removed too and Checkpoints that were never integrated are dropped;
 * - for a Session the Factory IS resuming, Overlay upper directories and
 *   their records are kept, so `openOverlay` brings the worker's work back;
 * - a Session's **Cache path** overlays (ticket 08) are throw-away: every
 *   Agent's cache upper, work and view directories go, whether the Session is
 *   resumed or not, and a Session that is not resumed loses its shared caches
 *   too.
 */
import fs from "node:fs";
import path from "node:path";

import { removeTree, unmountView, unmountViewsUnder } from "./fuse.ts";
import { sandboxStoreRoot, storeFilePath } from "./store.ts";

/** What one cleanup did. */
export interface OrphanCleanupSummary {
  unmounted: string[];
  /** Sandbox stores visited. */
  stores: number;
  viewsRemoved: number;
  overlaysRemoved: number;
  layersRemoved: number;
  /** Cache path overlay directories removed (per-Agent and shared). */
  cachesRemoved: number;
}

interface RawState {
  stack?: string[];
  layers?: Record<string, unknown>;
  overlays?: Record<string, unknown>;
  [key: string]: unknown;
}

function writeState(file: string, state: RawState): void {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  const fd = fs.openSync(tmp, "w", 0o600);
  try {
    fs.writeSync(fd, JSON.stringify(state, null, 2));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

/**
 * Clean one Sandbox store root. `keepOverlays` keeps Overlay upper directories
 * for resume; `keepPaths` names host directories that must survive untouched
 * (ticket 24: the mounts of a Container that still runs a background Job — its
 * view is neither unmounted nor removed).
 */
export function cleanupSandboxStore(
  root: string,
  options: { keepOverlays: boolean; log?: (line: string) => void; keepPaths?: ReadonlySet<string> },
): OrphanCleanupSummary {
  const keepPaths = options.keepPaths ?? new Set<string>();
  const summary: OrphanCleanupSummary = {
    unmounted: unmountViewsUnder(root, options.log, keepPaths),
    stores: 1,
    viewsRemoved: 0,
    overlaysRemoved: 0,
    layersRemoved: 0,
    cachesRemoved: 0,
  };
  const viewsDir = path.join(root, "views");
  if (fs.existsSync(viewsDir)) {
    for (const name of fs.readdirSync(viewsDir)) {
      const dir = path.join(viewsDir, name);
      if (keepPaths.has(path.join(dir, "view"))) continue;
      summary.viewsRemoved += 1;
      removeTree(dir);
    }
    if (safeCount(viewsDir) === 0) removeTree(viewsDir);
  }
  removeTree(path.join(root, "tmp"));

  if (!options.keepOverlays && fs.existsSync(storeFilePath(root))) {
    const overlaysDir = path.join(root, "overlays");
    if (fs.existsSync(overlaysDir)) {
      summary.overlaysRemoved = safeCount(overlaysDir);
      removeTree(overlaysDir);
    }
    try {
      const state = JSON.parse(fs.readFileSync(storeFilePath(root), "utf8")) as RawState;
      if (state.overlays !== undefined) state.overlays = {};
      else state.overlays = {};
      const stack = new Set<string>(Array.isArray(state.stack) ? state.stack : []);
      const layersDir = path.join(root, "layers");
      let layerDirs: string[] = [];
      try {
        layerDirs = fs.readdirSync(layersDir);
      } catch {
        layerDirs = [];
      }
      for (const id of layerDirs) {
        if (stack.has(id)) continue;
        removeTree(path.join(layersDir, id));
        delete state.layers?.[id];
        summary.layersRemoved += 1;
      }
      writeState(storeFilePath(root), state);
    } catch (error) {
      options.log?.(`could not clean the Sandbox metadata of ${root}: ${String(error)}`);
    }
  }
  return summary;
}

/**
 * Remove what a dead Factory left of one Session's Cache path overlays: every
 * Agent's cache directory always (a cache belongs to the Agent that wrote it,
 * never to a later run), and the Session's shared caches unless the Session is
 * about to be resumed.
 */
export function cleanupSessionCaches(
  home: string,
  sessionId: string,
  options: { keepShared: boolean; log?: (line: string) => void; keepPaths?: ReadonlySet<string> },
): number {
  const root = path.join(path.resolve(home), "sessions", sessionId, "caches");
  if (!fs.existsSync(root)) return 0;
  const keepPaths = options.keepPaths ?? new Set<string>();
  const agents = path.join(root, "agents");
  let removed = 0;
  if (fs.existsSync(agents)) {
    for (const slot of fs.readdirSync(agents)) {
      for (const name of fs.readdirSync(path.join(agents, slot))) {
        const dir = path.join(agents, slot, name);
        const view = path.join(dir, "view");
        // A Cache path view of a Container that still runs a Job stays
        // mounted, with its upper and work directories (ticket 24).
        if (keepPaths.has(view)) continue;
        try {
          unmountView(view);
        } catch (error) {
          options.log?.(`could not unmount a Cache path view: ${String(error)}`);
        }
        removed += 1;
        removeTree(dir);
      }
    }
    if (safeCount(agents) === 0) removeTree(agents);
  }
  if (!options.keepShared) {
    // A Cache path view kept for a running Job (ticket 24) keeps the Session's
    // cache directory it lives in: removing it would pull the view out from
    // under that Job's Container.
    const keptUnderRoot = [...keepPaths].some((kept) => kept.startsWith(`${root}${path.sep}`));
    if (!keptUnderRoot) {
      try {
        removed += fs.readdirSync(path.join(root, "shared")).length;
      } catch {
        // no shared cache directory
      }
      removeTree(root);
    }
  }
  return removed;
}

function safeCount(dir: string): number {
  try {
    return fs.readdirSync(dir).length;
  } catch {
    return 0;
  }
}

/**
 * Sweep the whole data directory at Factory start: unmount every orphaned
 * view, clean every Sandbox store, keep Overlay uppers of Sessions in `keep`
 * (the ones about to be resumed).
 */
export function cleanupOrphanViews(
  home: string,
  keep: ReadonlySet<string> = new Set(),
  log?: (line: string) => void,
  keepPaths: ReadonlySet<string> = new Set(),
): OrphanCleanupSummary {
  const resolved = path.resolve(home);
  const total: OrphanCleanupSummary = {
    unmounted: unmountViewsUnder(resolved, log, keepPaths),
    stores: 0,
    viewsRemoved: 0,
    overlaysRemoved: 0,
    layersRemoved: 0,
    cachesRemoved: 0,
  };
  const sessionsDir = path.join(resolved, "sessions");
  let sessions: string[] = [];
  try {
    sessions = fs.readdirSync(sessionsDir);
  } catch {
    return total;
  }
  for (const sessionId of sessions.sort()) {
    total.cachesRemoved += cleanupSessionCaches(resolved, sessionId, {
      keepShared: keep.has(sessionId),
      ...(log === undefined ? {} : { log }),
      keepPaths,
    });
    const root = sandboxStoreRoot(resolved, sessionId);
    if (!fs.existsSync(root)) continue;
    const sessionDir = path.join(sessionsDir, sessionId);
    if (!fs.existsSync(storeFilePath(root)) && safeCount(sessionDir) === 1) {
      // A launch that died while its source was copied: `store.json` and
      // everything else of a Session are written after that.
      removeTree(sessionDir);
      log?.(`removed ${sessionDir}: its launch never finished`);
      continue;
    }
    const summary = cleanupSandboxStore(root, {
      keepOverlays: keep.has(sessionId),
      keepPaths,
      ...(log === undefined ? {} : { log }),
    });
    total.stores += summary.stores;
    total.viewsRemoved += summary.viewsRemoved;
    total.overlaysRemoved += summary.overlaysRemoved;
    total.layersRemoved += summary.layersRemoved;
    // Avoid counting the same unmount twice (the sweep above already took them).
    for (const point of summary.unmounted) {
      if (!total.unmounted.includes(point)) total.unmounted.push(point);
    }
  }
  return total;
}
