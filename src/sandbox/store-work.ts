/**
 * The heavy parts of the Sandbox store: walking, copying and hashing whole
 * trees. Each one is a plain function of paths and plain data — no store state
 * — so the store can run it either in place or on a worker thread
 * (`offload.ts`). Arguments and results must survive `structuredClone`: no
 * functions, no class instances.
 */
import fs from "node:fs";
import path from "node:path";

import { errorMessage } from "../errors.ts";
import {
  copyDeltaTree,
  copyLayerPaths,
  copyMergedView,
  detectChanges,
  isDerivedPath,
  lookupLower,
  manifestOf,
  pathsOverlap,
  type CopiedDelta,
  type DerivedPaths,
  type LowerLayer,
} from "./format.ts";
import { mountView, removeTree, unmountView } from "./fuse.ts";
import { ignoreRulesOfLayers } from "./gitignore.ts";
import { copyIgnoredForReview, ignoredPaths } from "./ignored.ts";
import { applySandboxSource } from "./sources.ts";
import type { Change, SandboxSource } from "./types.ts";

export type Manifest = ReturnType<typeof manifestOf>;

/** Whether an Integration leaves a changed path out. */
export type ExcludePath = (path: string, isDirectory: boolean) => boolean;

/** The exclusions of an Integration as data, so they can cross a thread. */
export interface ExclusionRules {
  /** Cache paths. */
  derived: DerivedPaths;
  /** The stack, top first, whose `.gitignore` files apply; null for none. */
  ignoreFrom: LowerLayer[] | null;
}

/** One Layer as the Conflict check sees it. */
export interface ChangedLayer {
  tree: string;
  changes: readonly Change[];
}

export interface IntegrationPlanInput {
  checkpoint: ChangedLayer;
  /** The Layers added above the Checkpoint's base; null when the base is no longer a prefix of the stack. */
  above: readonly ChangedLayer[] | null;
}

export type IntegrationPlan =
  | { kind: "conflict"; paths: string[] }
  /** Nothing is excluded: the Checkpoint goes on the stack as it is. */
  | { kind: "whole" }
  /** Only `kept` goes into a new Layer (possibly nothing at all). */
  | { kind: "filtered"; kept: Change[]; dropped: number };

/** Decide what an Integration does, without changing anything. */
export function planIntegration(input: IntegrationPlanInput, exclude: ExcludePath): IntegrationPlan {
  const { checkpoint, above } = input;
  // A `.gitignore` rule ending in `/` needs to know whether a path is a directory in its own Layer.
  const isDirIn = (tree: string, rel: string): boolean => {
    try {
      return fs.lstatSync(path.join(tree, ...rel.split("/"))).isDirectory();
    } catch {
      return false;
    }
  };
  const directories = new Set(
    checkpoint.changes.filter((change) => isDirIn(checkpoint.tree, change.path)).map((change) => change.path),
  );
  const kept = checkpoint.changes.filter((change) => !exclude(change.path, directories.has(change.path)));
  if (above === null) return { kind: "conflict", paths: kept.map((change) => change.path).sort() };

  const others = above.flatMap((layer) =>
    layer.changes.filter((change) => !exclude(change.path, isDirIn(layer.tree, change.path))),
  );
  const conflicts = new Set<string>();
  for (const change of kept) {
    for (const other of others) {
      if (pathsOverlap(change.path, other.path)) {
        conflicts.add(change.path);
        conflicts.add(other.path);
      }
    }
  }
  if (conflicts.size > 0) return { kind: "conflict", paths: [...conflicts].sort() };
  if (kept.length === checkpoint.changes.length) return { kind: "whole" };

  const keptPaths = new Set(kept.map((change) => change.path));
  const dropped = checkpoint.changes.filter((change) => !keptPaths.has(change.path));
  const holdsKept = ancestorsOf(kept);
  const holdsDropped = ancestorsOf(dropped);
  return {
    kind: "filtered",
    dropped: dropped.length,
    // A directory that exists only to hold excluded files is dropped with them.
    kept: kept.filter(
      (change) => !(directories.has(change.path) && holdsDropped.has(change.path) && !holdsKept.has(change.path)),
    ),
  };
}

/** Every directory above one of the changed paths. */
function ancestorsOf(changes: readonly Change[]): Set<string> {
  const found = new Set<string>();
  for (const change of changes) {
    for (let slash = change.path.lastIndexOf("/"); slash > 0; slash = change.path.lastIndexOf("/", slash - 1)) {
      const parent = change.path.slice(0, slash);
      if (found.has(parent)) break;
      found.add(parent);
    }
  }
  return found;
}

/** What the store can run on a worker thread, by name. */
export const STORE_WORK = {
  /** Fill the base Layer from a host path, an archive or nothing (a clone runs its own process). */
  fillBase(source: SandboxSource, tree: string, importRoots: readonly string[]): { manifest: Manifest; log: string[] } {
    const log: string[] = [];
    applySandboxSource(source, tree, { importRoots, log: (line) => log.push(line) });
    return { manifest: manifestOf(tree), log };
  },

  manifest(tree: string): Manifest {
    return manifestOf(tree);
  },

  /**
   * Copy an Overlay's delta into a clean Layer tree, without its git-ignored
   * output: `ignored` lists that, and `ignoredTree` gets a copy for Review views.
   */
  freeze(
    upper: string,
    tree: string,
    ignoredTree: string,
    lowers: readonly LowerLayer[],
    layerId: string,
    derived: DerivedPaths,
  ): { changes: Change[]; copied: CopiedDelta; manifest: Manifest; ignored: string[]; notes: string[] } {
    const notes: string[] = [];
    let ignored: string[] = [];
    try {
      ignored = ignoredPaths(upper, lowers, derived);
    } catch (error) {
      notes.push(`could not read the .gitignore rules, so ignored files are part of it: ${errorMessage(error)}`);
    }
    const carried = new Set(ignored);
    const changes = detectChanges(upper, lowers, derived, carried);
    const copied = copyDeltaTree(upper, tree, lowers, layerId, derived, carried);
    if (ignored.length > 0) {
      let missing: string | null;
      try {
        missing = copyIgnoredForReview(upper, ignoredTree, ignored);
      } catch (error) {
        missing = errorMessage(error);
      }
      if (missing !== null) {
        removeTree(ignoredTree);
        notes.push(`its Review views will not show the git-ignored output: ${missing}`);
      }
    }
    return { changes, copied, manifest: manifestOf(tree), ignored, notes };
  },

  planIntegration(
    input: IntegrationPlanInput,
    rules: ExclusionRules,
  ): { plan: IntegrationPlan; ruleError: string | null } {
    let ignored: ExcludePath = () => false;
    let ruleError: string | null = null;
    if (rules.ignoreFrom !== null && input.checkpoint.changes.length > 0) {
      try {
        const matcher = ignoreRulesOfLayers(rules.ignoreFrom);
        ignored = (rel, isDirectory) => matcher.isIgnored(rel, isDirectory);
      } catch (error) {
        ruleError = errorMessage(error);
      }
    }
    // An ignored file that the Sandbox already holds (a committed `Cargo.lock`)
    // is tracked all the same: a change to it is a change like any other. Not so
    // inside an ignored directory: a `target/` that came with a copied source.
    const below = rules.ignoreFrom?.slice(1) ?? [];
    const tracked = (rel: string, isDirectory: boolean): boolean => {
      const parent = path.posix.dirname(rel);
      return !isDirectory && (parent === "." || !ignored(parent, true)) && lookupLower(below, rel) !== null;
    };
    const plan = planIntegration(
      input,
      (rel, isDirectory) =>
        isDerivedPath(rel, rules.derived) || (ignored(rel, isDirectory) && !tracked(rel, isDirectory)),
    );
    return { plan, ruleError };
  },

  /** Copy the kept paths of a Checkpoint into a new Layer tree; `touch` gives the files the current mtime. */
  filterLayer(
    source: string,
    tree: string,
    paths: readonly string[],
    layerId: string,
    touch: boolean,
  ): { opaqueDirs: string[]; manifest: Manifest } {
    const copied = copyLayerPaths(source, tree, paths, layerId);
    if (touch) {
      const now = new Date();
      for (const rel of paths) {
        const file = path.join(tree, rel);
        if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() === true) fs.utimesSync(file, now, now);
      }
    }
    return { opaqueDirs: copied.opaqueDirs, manifest: manifestOf(tree) };
  },

  /** Write the combined content of a stack (bottom first) into one clean tree. */
  flatten(
    trees: readonly string[],
    tmpDir: string,
    tree: string,
    derived: DerivedPaths,
  ): { entries: number; changes: Change[]; manifest: Manifest } {
    const view = path.join(tmpDir, "view");
    let entries: number;
    mountView(trees, path.join(tmpDir, "upper"), path.join(tmpDir, "work"), view);
    try {
      entries = copyMergedView(view, tree, derived).entries;
    } finally {
      unmountView(view);
    }
    return { entries, changes: detectChanges(tree, [], derived), manifest: manifestOf(tree) };
  },

  /** Copy what a stack of directories (bottom first) shows into one plain tree. */
  mergeTrees(trees: readonly string[], tmpDir: string, tree: string): void {
    const view = path.join(tmpDir, "view");
    try {
      mountView(trees, path.join(tmpDir, "upper"), path.join(tmpDir, "work"), view);
      try {
        copyMergedView(view, tree);
      } finally {
        unmountView(view);
      }
    } finally {
      removeTree(tmpDir);
    }
  },

  remove(dirs: readonly string[]): void {
    for (const dir of dirs) removeTree(dir);
  },
};

export type StoreWork = typeof STORE_WORK;
