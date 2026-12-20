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
 *   their records are kept, so `openOverlay` brings the worker's work back.
 */
import fs from "node:fs";
import path from "node:path";

import { removeTree, unmountViewsUnder } from "./fuse.ts";
import { sandboxStoreRoot, storeFilePath } from "./store.ts";

/** What one cleanup did. */
export interface OrphanCleanupSummary {
  unmounted: string[];
  /** Sandbox stores visited. */
  stores: number;
  viewsRemoved: number;
  overlaysRemoved: number;
  layersRemoved: number;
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

/** Clean one Sandbox store root. `keepOverlays` keeps Overlay upper directories for resume. */
export function cleanupSandboxStore(
  root: string,
  options: { keepOverlays: boolean; log?: (line: string) => void },
): OrphanCleanupSummary {
  const summary: OrphanCleanupSummary = {
    unmounted: unmountViewsUnder(root, options.log),
    stores: 1,
    viewsRemoved: 0,
    overlaysRemoved: 0,
    layersRemoved: 0,
  };
  const viewsDir = path.join(root, "views");
  if (fs.existsSync(viewsDir)) {
    summary.viewsRemoved = safeCount(viewsDir);
    removeTree(viewsDir);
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
): OrphanCleanupSummary {
  const resolved = path.resolve(home);
  const total: OrphanCleanupSummary = {
    unmounted: unmountViewsUnder(resolved, log),
    stores: 0,
    viewsRemoved: 0,
    overlaysRemoved: 0,
    layersRemoved: 0,
  };
  const sessionsDir = path.join(resolved, "sessions");
  let sessions: string[] = [];
  try {
    sessions = fs.readdirSync(sessionsDir);
  } catch {
    return total;
  }
  for (const sessionId of sessions.sort()) {
    const root = sandboxStoreRoot(resolved, sessionId);
    if (!fs.existsSync(root)) continue;
    const summary = cleanupSandboxStore(root, { keepOverlays: keep.has(sessionId), ...(log === undefined ? {} : { log }) });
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
