/**
 * Git-ignored output in an Overlay (`node_modules/`, `target/`): it can be many
 * gigabytes and never reaches the Sandbox, so a Checkpoint does not hold it.
 *
 * Freezing an Overlay finds the paths that are ignored **and** new to the
 * Sandbox; they stay behind and are moved into the Overlay's next upper
 * directory, so the worker keeps its output with nothing copied. An ignored
 * path that exists below the Overlay (a file that is tracked all the same) is
 * a change like any other. For the reviewer, whose view is on the Checkpoint,
 * a copy is put beside it when that is cheap.
 */
import fs from "node:fs";
import path from "node:path";

import {
  copyDirAttributes,
  copyFile,
  copySymlink,
  FUSE_HELPERS,
  hasFuseOpaqueMarker,
  isDerivedPath,
  isWhiteout,
  lookupLower,
  type DerivedPaths,
  type LowerLayer,
} from "./format.ts";
import { moveEntry } from "./fuse.ts";
import { ignoreRulesOfLayers } from "./gitignore.ts";

/** Without shared blocks, more than this is not copied for the reviewer. */
export const REVIEW_COPY_MAX_BYTES = 1024 ** 3;

/**
 * The topmost paths of an upper directory that are ignored and new. `lowers`
 * is top first. The rules are those of the tree as the Overlay shows it.
 */
export function ignoredPaths(upper: string, lowers: readonly LowerLayer[], derived: DerivedPaths): string[] {
  const matcher = ignoreRulesOfLayers([{ id: "upper", tree: upper, opaqueDirs: opaqueDirsOf(upper) }, ...lowers]);
  if (matcher.rules.length === 0) return [];
  const found: string[] = [];

  /** Whether everything in the directory is ignored (and there is something). */
  const walk = (dir: string, prefix: string, hidden: boolean): boolean => {
    let all = true;
    let any = false;
    const names = fs.readdirSync(dir);
    const underOpaque = hidden || (prefix !== "" && hasFuseOpaqueMarker(names));
    for (const name of names) {
      const rel = prefix === "" ? name : `${prefix}/${name}`;
      if (FUSE_HELPERS.has(name) || isDerivedPath(rel, derived)) continue;
      any = true;
      const abs = path.join(dir, name);
      const st = fs.lstatSync(abs);
      if (name === ".git" || isWhiteout(st)) {
        all = false;
        continue;
      }
      const isNew = underOpaque || lookupLower(lowers, rel) === null;
      if (isNew && matcher.isIgnored(rel, st.isDirectory())) {
        found.push(rel);
        continue;
      }
      if (!st.isDirectory()) {
        all = false;
        continue;
      }
      const before = found.length;
      if (walk(abs, rel, underOpaque) && isNew) {
        // A new directory that holds only ignored output goes with it.
        found.length = before;
        found.push(rel);
      } else {
        all = false;
      }
    }
    return any && all;
  };
  walk(upper, "", false);
  return found.sort();
}

/** The directories `fuse-overlayfs` marked opaque in an upper directory. */
function opaqueDirsOf(upper: string): Set<string> {
  const found = new Set<string>();
  const walk = (dir: string, prefix: string): void => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    if (prefix !== "" && hasFuseOpaqueMarker(entries.map((entry) => entry.name))) found.add(prefix);
    for (const entry of entries) {
      if (entry.isDirectory()) walk(path.join(dir, entry.name), prefix === "" ? entry.name : `${prefix}/${entry.name}`);
    }
  };
  walk(upper, "");
  return found;
}

/** Create the parents of `rel` under `to`, with the attributes they have under `from`. */
function copyParents(from: string, to: string, rel: string, made: Map<string, fs.Stats>): void {
  let source = from;
  let target = to;
  for (const part of rel.split("/").slice(0, -1)) {
    source = path.join(source, part);
    target = path.join(target, part);
    if (made.has(target)) continue;
    made.set(target, fs.lstatSync(source));
    fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  }
}

function finishParents(made: Map<string, fs.Stats>): void {
  for (const [dir, st] of [...made].reverse()) copyDirAttributes(dir, st);
}

/**
 * Move the ignored paths from an Overlay's old upper directory into its new
 * one. Running it again after a crash finishes the move: a path that is no
 * longer in `from` has already been moved.
 */
export function moveIgnored(from: string, to: string, paths: readonly string[]): void {
  const made = new Map<string, fs.Stats>();
  for (const rel of paths) {
    const source = path.join(from, rel);
    if (fs.lstatSync(source, { throwIfNoEntry: false }) === undefined) continue;
    copyParents(from, to, rel, made);
    moveEntry(source, path.join(to, rel));
  }
  finishParents(made);
}

/**
 * Copy the ignored paths beside a Checkpoint for its Review views. Returns why
 * there is no copy, or null when there is one. What a view does not need
 * (sockets, whiteouts, overlay markers) is left out.
 */
export function copyIgnoredForReview(upper: string, to: string, paths: readonly string[]): string | null {
  const files: string[] = [];
  let bytes = 0;
  const measure = (abs: string): void => {
    const st = fs.lstatSync(abs);
    if (st.isDirectory()) for (const name of fs.readdirSync(abs)) measure(path.join(abs, name));
    else if (st.isFile()) {
      bytes += st.size;
      if (files.length === 0 && st.size > 0) files.push(abs);
    }
  };
  for (const rel of paths) measure(path.join(upper, rel));
  fs.mkdirSync(to, { recursive: true, mode: 0o700 });
  if (bytes > REVIEW_COPY_MAX_BYTES && !sharesBlocks(files[0] as string, to)) {
    return `${Math.round(bytes / 1024 ** 2)} MiB is too much to copy on a file system without reflinks`;
  }
  const copy = (source: string, target: string): void => {
    const st = fs.lstatSync(source);
    if (st.isDirectory()) {
      fs.mkdirSync(target, { mode: 0o700 });
      for (const name of fs.readdirSync(source)) {
        if (!FUSE_HELPERS.has(name)) copy(path.join(source, name), path.join(target, name));
      }
      copyDirAttributes(target, st);
    } else if (st.isFile()) copyFile(source, target, st);
    else if (st.isSymbolicLink()) copySymlink(source, target, st);
  };
  const made = new Map<string, fs.Stats>();
  for (const rel of paths) {
    copyParents(upper, to, rel, made);
    copy(path.join(upper, rel), path.join(to, rel));
  }
  finishParents(made);
  return null;
}

/** Can a file be copied into `dir` without copying its blocks? */
function sharesBlocks(file: string, dir: string): boolean {
  const probe = path.join(dir, ".reflink-probe");
  try {
    fs.copyFileSync(file, probe, fs.constants.COPYFILE_FICLONE_FORCE);
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(probe, { force: true });
  }
}
