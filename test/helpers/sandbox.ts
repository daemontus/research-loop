/**
 * Helpers for reading a Session's Sandbox store from a test (outside the
 * daemon process): where the worker's Overlay view is mounted while a Session
 * runs, and where the flattened Layer's content lives once it completed.
 *
 * These read the store's documented layout (`docs/v2/sandbox-store.md`); they
 * never mount or modify anything.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { listMounts } from "../../src/sandbox/fuse.ts";

/** The Sandbox store root of one Session under the daemon's data directory. */
export function sandboxRoot(home: string, sessionId: string): string {
  return path.join(home, "sessions", sessionId, "sandbox");
}

/** The host path a worker's Container sees as `/sandbox`: its Overlay view. */
export function workerOverlayView(home: string, sessionId: string): string {
  return path.join(sandboxRoot(home, sessionId), "overlays", "worker", "view");
}

/** The host path a reviewer's Container sees as `/notes`: its persistent Notes. */
export function reviewerNotesDir(home: string, sessionId: string): string {
  return path.join(sandboxRoot(home, sessionId), "notes", "reviewer");
}

interface StoreState {
  stack?: string[];
  layers?: Record<string, { kind?: string }>;
}

/** The `store.json` of a Session's Sandbox. */
export function readStoreState(home: string, sessionId: string): StoreState {
  return JSON.parse(fs.readFileSync(path.join(sandboxRoot(home, sessionId), "store.json"), "utf8")) as StoreState;
}

/** The Layer ids of the current Sandbox stack, bottom -> top. */
export function sandboxStack(home: string, sessionId: string): string[] {
  return readStoreState(home, sessionId).stack ?? [];
}

/**
 * The tree directory of the one flattened Layer a completed Session's
 * Sandbox holds. Fails when the stack is not a single flattened Layer.
 */
export function flattenedTree(home: string, sessionId: string): string {
  const state = readStoreState(home, sessionId);
  const stack = state.stack ?? [];
  assert.equal(stack.length, 1, `a completed Session's Sandbox is one flattened Layer (got ${JSON.stringify(stack)})`);
  const id = stack[0] as string;
  assert.equal(state.layers?.[id]?.kind, "flattened", `Layer ${id} is the flattened Layer`);
  return path.join(sandboxRoot(home, sessionId), "layers", id, "tree");
}

/** Read a file out of a completed Session's flattened Sandbox Layer. */
export function readFlattenedFile(home: string, sessionId: string, relative: string): string {
  return fs.readFileSync(path.join(flattenedTree(home, sessionId), ...relative.split("/")), "utf8");
}

/** True when a file exists in a completed Session's flattened Sandbox Layer. */
export function flattenedHas(home: string, sessionId: string, relative: string): boolean {
  return fs.existsSync(path.join(flattenedTree(home, sessionId), ...relative.split("/")));
}

/** Every path inside a completed Session's flattened Sandbox Layer, relative to its root. */
export function flattenedEntries(home: string, sessionId: string): string[] {
  const root = flattenedTree(home, sessionId);
  const out: string[] = [];
  const visit = (dir: string, prefix: string): void => {
    for (const name of fs.readdirSync(dir).sort()) {
      const relative = prefix === "" ? name : `${prefix}/${name}`;
      out.push(relative);
      const abs = path.join(dir, name);
      if (fs.lstatSync(abs).isDirectory()) visit(abs, relative);
    }
  };
  visit(root, "");
  return out;
}

/** Fuse-overlayfs mounts currently at or under a directory. */
export function fuseMountsUnder(dir: string): string[] {
  const resolved = path.resolve(dir);
  return listMounts()
    .filter(
      (mount) =>
        mount.fstype.startsWith("fuse") &&
        (mount.mountPoint === resolved || mount.mountPoint.startsWith(`${resolved}${path.sep}`)),
    )
    .map((mount) => mount.mountPoint);
}
