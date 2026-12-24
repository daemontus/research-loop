/**
 * Layer and Overlay format helpers: whiteouts, opaque directories, changed-path
 * detection, Checkpoint freezing and flatten copies.
 *
 * Ticket 01 settled the formats (`docs/v2/prototypes/01-overlay.md`):
 *
 * - A whiteout is a character device with major/minor 0/0 at the deleted path,
 *   in both kernel overlayfs and `fuse-overlayfs`.
 * - A canonical Layer (what the store writes) marks an opaque directory with
 *   the kernel xattr `user.overlay.opaque=y` and holds no helper names.
 * - A `fuse-overlayfs` Overlay upper directory marks an opaque directory with
 *   `user.fuseoverlayfs.opaque=y` plus the hidden `.wh..opq` (char 0/0) and
 *   `.wh..wh..opq` (regular) entries, and marks every directory it creates
 *   opaque. Freezing normalises that to canonical format: the helper entries
 *   are dropped and only a real opaque override (a directory that exists in
 *   the lower stack) gets `user.overlay.opaque=y`.
 *
 * Changed-path detection walks only the delta directory and the lower stack's
 * metadata (Layer change lists are not re-derived), so its cost is
 * proportional to the delta, not to the Sandbox.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { SandboxError, type Change, type LayerInfo } from "./types.ts";
import { applyXattrOps, readXattr, type XattrOp } from "./xattr.ts";

export type { Change, LayerInfo };

/** A lower Layer as changed-path detection needs it: its tree and its opaque dirs. */
export interface LowerLayer {
  id: string;
  tree: string;
  opaqueDirs: ReadonlySet<string>;
}

export type EntryKind = "file" | "dir" | "symlink" | "whiteout" | "other";

/** Is this lstat result a whiteout (a character device 0/0)? */
export function isWhiteout(st: fs.Stats): boolean {
  return st.isCharacterDevice() && Number(st.rdev) === 0;
}

/** The kind of one directory entry, with whiteouts told apart from devices. */
export function entryKind(st: fs.Stats): EntryKind {
  if (st.isDirectory()) return "dir";
  if (st.isFile()) return "file";
  if (st.isSymbolicLink()) return "symlink";
  if (isWhiteout(st)) return "whiteout";
  return "other";
}

/** Does a directory entry list carry a fuse-overlayfs opaque marker? */
export function hasFuseOpaqueMarker(names: readonly string[]): boolean {
  return names.includes(".wh..wh..opq") || names.includes(".wh..opq");
}

/** The names `fuse-overlayfs` uses inside an opaque upper directory. */
export const FUSE_HELPERS: ReadonlySet<string> = new Set([".wh..wh..opq", ".wh..opq"]);

/**
 * Cache paths: relative paths inside the Sandbox that never belong to a Layer.
 * The Environment declares them and the Factory mounts a cache view over each
 * one, so the mount point's directory (Podman creates it inside the Sandbox
 * view) is an artefact of the mount, not a change of the Sandbox: a Cache path
 * and every path below it is skipped, and so is a directory that exists only to
 * hold one (an ancestor with nothing else in it).
 */
export type DerivedPaths = readonly string[];

/** Is `rel` a Cache path, or below one? */
export function isDerivedPath(rel: string, derived: DerivedPaths): boolean {
  return derived.some((path) => rel === path || rel.startsWith(`${path}/`));
}

/** Is `rel` a directory that exists only to hold a Cache path below it? */
export function isDerivedAncestor(rel: string, derived: DerivedPaths): boolean {
  return derived.some((path) => path.startsWith(`${rel}/`));
}

interface LowerLookup {
  isDir: boolean;
  mode: number;
  uid: number;
  gid: number;
}

/**
 * What the combined lower stack says about `rel`: null when nothing is there
 * (including when a topmost Layer holds a whiteout for the path, an ancestor
 * is not a directory, or an opaque directory above hides it).
 */
export function lookupLower(lowers: readonly LowerLayer[], rel: string): LowerLookup | null {
  if (rel === "") return null;
  const parts = rel.split("/");
  let candidates = lowers;
  let prefix = "";
  let found: LowerLookup | null = null;
  for (const part of parts) {
    prefix = prefix === "" ? part : `${prefix}/${part}`;
    let hit: { index: number; st: fs.Stats } | null = null;
    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = candidates[index] as LowerLayer;
      try {
        const st = fs.lstatSync(path.join(candidate.tree, prefix));
        hit = { index, st };
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
    }
    if (hit === null) return null;
    if (isWhiteout(hit.st)) return null;
    const last = prefix === rel;
    if (!last) {
      if (!hit.st.isDirectory()) return null;
      const owner = candidates[hit.index] as LowerLayer;
      if (owner.opaqueDirs.has(prefix)) {
        // An opaque directory hides every Layer below the one that holds it.
        candidates = candidates.slice(0, hit.index + 1);
      }
    }
    found = {
      isDir: hit.st.isDirectory(),
      mode: hit.st.mode & 0o7777,
      uid: hit.st.uid,
      gid: hit.st.gid,
    };
  }
  return found;
}

/** A directory that only exists in the delta to hold changed children (a copy-up parent). */
function looksSyntheticDir(st: fs.Stats, lower: LowerLookup | null): boolean {
  if (lower === null || !lower.isDir) return false;
  return (st.mode & 0o7777) === lower.mode && st.uid === lower.uid && st.gid === lower.gid;
}

/**
 * Every path a delta directory changes, relative to a lower stack (top first).
 *
 * Kinds: `A` added, `M` modified (or replaced with another type), `D` deleted
 * (a whiteout node, also when the deleted path exists only in an upper Layer of
 * the stack), `O` an opaque directory that hides existing lower content.
 *
 * A directory that `fuse-overlayfs` marked opaque but that does not exist in
 * the lower stack hides nothing: it is an ordinary added directory (`A`),
 * which is also how kernel overlayfs represents it. `carried` paths are not
 * reported (see `ignored.ts`).
 */
export function detectChanges(
  tree: string,
  lowers: readonly LowerLayer[],
  derived: DerivedPaths = [],
  carried: ReadonlySet<string> = new Set(),
): Change[] {
  const changes: Change[] = [];

  const walk = (dirPath: string, prefix: string, underOpaque: boolean): void => {
    const names = fs.readdirSync(dirPath).sort();
    for (const name of names) {
      if (FUSE_HELPERS.has(name)) continue;
      const abs = path.join(dirPath, name);
      const rel = prefix === "" ? name : `${prefix}/${name}`;
      if (carried.has(rel) || (derived.length > 0 && isDerivedPath(rel, derived))) continue;
      const st = fs.lstatSync(abs);
      if (isWhiteout(st)) {
        changes.push({ path: rel, kind: "D" });
        continue;
      }
      if (st.isDirectory()) {
        const childNames = fs.readdirSync(abs);
        const fuseOpaque = hasFuseOpaqueMarker(childNames);
        const before = changes.length;
        walk(abs, rel, underOpaque || fuseOpaque);
        if (derived.length > 0 && isDerivedAncestor(rel, derived) && changes.length === before) {
          // A directory that exists only to hold a Cache path is not a change.
          continue;
        }
        const lower = underOpaque ? null : lookupLower(lowers, rel);
        if (fuseOpaque) {
          changes.push({ path: rel, kind: lower === null ? "A" : "O" });
        } else if (lower === null) {
          changes.push({ path: rel, kind: "A" });
        } else if (!looksSyntheticDir(st, lower)) {
          changes.push({ path: rel, kind: "M" });
        }
        continue;
      }
      const lower = underOpaque ? null : lookupLower(lowers, rel);
      changes.push({ path: rel, kind: lower === null ? "A" : "M" });
    }
  };

  if (fs.existsSync(tree)) walk(tree, "", false);
  changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return changes;
}

/** Two changed paths conflict when one is the other or one is an ancestor of it. */
export function pathsOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/**
 * Is `candidate` the directory `parent` itself or a path below it? Compared on
 * path components, never on a string prefix: `/roots/a` does not admit
 * `/roots/ab`. Both paths must already be resolved (absolute, no `..`).
 */
export function isWithin(parent: string, candidate: string): boolean {
  if (candidate === parent) return true;
  const prefix = parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`;
  return candidate.startsWith(prefix);
}

/**
 * Copy one file with its mode and mtime, sharing its blocks where the file
 * system can (the copy is still independent). Build tools compare mtimes: a
 * copy that made every source look new would make each Checkpoint cost a full
 * rebuild.
 */
export function copyFile(src: string, dst: string, st: fs.Stats): void {
  fs.copyFileSync(src, dst, fs.constants.COPYFILE_FICLONE);
  fs.utimesSync(dst, st.atime, st.mtime);
  fs.chmodSync(dst, st.mode & 0o7777);
}

export function copySymlink(src: string, dst: string, st: fs.Stats): void {
  fs.symlinkSync(fs.readlinkSync(src), dst);
  fs.lutimesSync(dst, st.atime, st.mtime);
}

/** Give a copied directory its mode and mtime, once everything in it is written. */
export function copyDirAttributes(dst: string, st: fs.Stats): void {
  fs.utimesSync(dst, st.atime, st.mtime);
  fs.chmodSync(dst, st.mode & 0o7777);
}

function runCopyTool(command: string, args: string[]): { ok: boolean; detail: string } {
  const result = spawnSync(command, args, { encoding: "utf8" });
  if (result.error !== undefined) return { ok: false, detail: result.error.message };
  return { ok: result.status === 0, detail: (result.stderr ?? "").trim() };
}

/** Create a whiteout node at `dst`. Unprivileged mknod of char 0/0 is the only way. */
function createWhiteout(dst: string, mode: number, source: string): void {
  const mknod = runCopyTool("mknod", [dst, "c", "0", "0"]);
  if (!mknod.ok) {
    // Some hosts lack mknod but a `cp -a` of the node works (unprivileged 0/0).
    try {
      fs.rmSync(dst, { force: true });
    } catch {
      // ignore
    }
    const cp = runCopyTool("cp", ["-a", "--", source, dst]);
    if (!cp.ok) {
      throw new SandboxError(
        "unsupported_entry",
        `could not create the whiteout node ${dst} for a deleted path (mknod: ${mknod.detail}; ` +
          `cp: ${cp.detail}). An unprivileged mknod of character device 0/0 is required; ` +
          "scripts/v2/check-macos-overlay.sh checks it in a macOS Podman VM.",
      );
    }
  }
  try {
    fs.chmodSync(dst, mode & 0o7777);
  } catch {
    // A whiteout's mode is not meaningful; best effort.
  }
}

/** What a path resolves to in a stack of Layers (top first). */
export type StackPathVersion =
  /** Nothing of the path is there, and no Layer holds a whiteout for it. */
  | { kind: "absent" }
  /** The topmost Layer that has the path holds a whiteout node: it was deleted. */
  | { kind: "deleted" }
  | { kind: "dir" }
  | { kind: "symlink"; target: string }
  | { kind: "other"; mode: number }
  | { kind: "file"; bytes: Buffer; mode: number };

/**
 * Read one path out of a stack of Layers **on the host**, without mounting a
 * view (ticket 21): the Integration's `.gitignore` matcher and the Conflict
 * report both need the content of a few paths in a stack, and a Layer tree is a
 * plain directory.
 *
 * `lowers` is top first, exactly as `lookupLower` takes it, and the answer
 * follows the same rules: the first Layer that has the path wins, a whiteout
 * node deletes it, an opaque directory hides every Layer below the one that
 * holds it and a path under a non-directory is absent.
 */
export function readStackPath(lowers: readonly LowerLayer[], rel: string): StackPathVersion {
  if (rel === "") return { kind: "absent" };
  const parts = rel.split("/");
  let candidates = lowers;
  let prefix = "";
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index] as string;
    prefix = prefix === "" ? part : `${prefix}/${part}`;
    let hit: { layer: LowerLayer; st: fs.Stats; tree: string } | null = null;
    for (const candidate of candidates) {
      const at = path.join(candidate.tree, prefix);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(at);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      hit = { layer: candidate, st, tree: at };
      break;
    }
    if (hit === null) return { kind: "absent" };
    if (isWhiteout(hit.st)) return index === parts.length - 1 ? { kind: "deleted" } : { kind: "absent" };
    const last = index === parts.length - 1;
    if (!last) {
      if (!hit.st.isDirectory()) return { kind: "absent" };
      if (hit.layer.opaqueDirs.has(prefix)) candidates = candidates.slice(0, candidates.indexOf(hit.layer) + 1);
      continue;
    }
    if (hit.st.isDirectory()) return { kind: "dir" };
    if (hit.st.isSymbolicLink()) {
      try {
        return { kind: "symlink", target: fs.readlinkSync(hit.tree) };
      } catch {
        return { kind: "other", mode: hit.st.mode & 0o7777 };
      }
    }
    if (hit.st.isFile()) {
      return { kind: "file", bytes: fs.readFileSync(hit.tree), mode: hit.st.mode & 0o7777 };
    }
    return { kind: "other", mode: hit.st.mode & 0o7777 };
  }
  return { kind: "absent" };
}

/** What copying a delta directory produced. */
export interface CopiedDelta {
  entries: number;
  /** Directories that got `user.overlay.opaque=y` in the copy. */
  opaqueDirs: string[];
}

/**
 * Copy a delta directory (an Overlay upper or a Checkpoint) into a clean,
 * canonical Layer tree: changed files, symlinks, whiteout nodes and kernel
 * opaque markers only. Fuse helper entries are dropped; an opaque directory
 * gets `user.overlay.opaque=y` only when the lower stack has that path (a new
 * directory hides nothing). Other extended attributes are not carried over.
 * `carried` paths stay behind (see `ignored.ts`).
 */
export function copyDeltaTree(
  src: string,
  dst: string,
  lowers: readonly LowerLayer[],
  layerId: string,
  derived: DerivedPaths = [],
  carried: ReadonlySet<string> = new Set(),
): CopiedDelta {
  fs.mkdirSync(dst, { recursive: true, mode: 0o700 });
  const xattrOps: XattrOp[] = [];
  const opaqueDirs: string[] = [];
  let entries = 0;

  const copyDir = (sdir: string, ddir: string, prefix: string, underOpaque: boolean): void => {
    const names = fs.readdirSync(sdir).sort();
    const fuseOpaque = prefix !== "" && hasFuseOpaqueMarker(names);
    if (fuseOpaque && existsInLowers(lowers, prefix)) {
      // A fuse-opaque directory over existing lower content must keep hiding it
      // after normalisation; a new directory hides nothing and gets no xattr.
      xattrOps.push({ path: ddir, name: "user.overlay.opaque", value: "y" });
      opaqueDirs.push(prefix);
    }
    for (const name of names) {
      if (FUSE_HELPERS.has(name)) continue;
      const sabs = path.join(sdir, name);
      const dabs = path.join(ddir, name);
      const rel = prefix === "" ? name : `${prefix}/${name}`;
      if (carried.has(rel) || (derived.length > 0 && isDerivedPath(rel, derived))) continue;
      const st = fs.lstatSync(sabs);
      if (st.isDirectory()) {
        const before = entries;
        entries += 1;
        fs.mkdirSync(dabs, { mode: 0o700 });
        copyDir(sabs, dabs, rel, underOpaque || fuseOpaque);
        if (derived.length > 0 && isDerivedAncestor(rel, derived) && entries === before + 1) {
          // A Cache path's empty parent directory is not part of any Layer.
          fs.rmdirSync(dabs);
          entries = before;
          continue;
        }
        copyDirAttributes(dabs, st);
        continue;
      }
      entries += 1;
      if (isWhiteout(st)) {
        createWhiteout(dabs, st.mode, sabs);
        continue;
      }
      if (st.isFile()) {
        copyFile(sabs, dabs, st);
        continue;
      }
      if (st.isSymbolicLink()) {
        copySymlink(sabs, dabs, st);
        continue;
      }
      throw new SandboxError(
        "unsupported_entry",
        `the Overlay delta holds an entry the store cannot freeze: ${rel} (${entryKind(st)}); ` +
          "only files, directories, symlinks and whiteout nodes are supported",
      );
    }
  };

  copyDir(src, dst, "", false);
  try {
    fs.chmodSync(dst, fs.statSync(src).mode & 0o7777);
  } catch {
    // keep the default mode
  }
  applyXattrOps(xattrOps, layerId);
  return { entries, opaqueDirs };
}

/** What copying a set of paths out of one Layer tree produced. */
export interface CopiedPaths {
  entries: number;
  /** Directories of the copied set that carry `user.overlay.opaque=y`. */
  opaqueDirs: string[];
}

/**
 * Copy a **set of changed paths** out of one Layer tree into a new, clean Layer
 * tree (ticket 21): what `SandboxStore.integrate` keeps of a Checkpoint whose
 * other changes are excluded (Cache paths, files matched by `.gitignore`).
 *
 * Only the named paths are copied, with whatever parents they need: a file is
 * copied with its mode, a symlink as a symlink, a whiteout node as a whiteout
 * node, and a directory as a directory that keeps the kernel
 * `user.overlay.opaque=y` marker it had. Nothing else of the source Layer is
 * carried over, so an excluded file cannot reach the new Layer.
 */
export function copyLayerPaths(srcTree: string, dstTree: string, paths: readonly string[], layerId: string): CopiedPaths {
  fs.mkdirSync(dstTree, { recursive: true, mode: 0o700 });
  const xattrOps: XattrOp[] = [];
  const opaqueDirs: string[] = [];
  const directories: Array<{ dir: string; st: fs.Stats }> = [];
  let entries = 0;
  const ensureParents = (rel: string): string => {
    const parts = rel.split("/");
    let source = srcTree;
    let dir = dstTree;
    for (const part of parts.slice(0, -1)) {
      source = path.join(source, part);
      dir = path.join(dir, part);
      if (fs.existsSync(dir)) continue;
      fs.mkdirSync(dir, { mode: 0o700 });
      directories.push({ dir, st: fs.lstatSync(source) });
    }
    return path.join(dir, parts[parts.length - 1] as string);
  };
  const ordered = [...new Set(paths)].sort();
  for (const rel of ordered) {
    const sabs = path.join(srcTree, ...rel.split("/"));
    let st: fs.Stats;
    try {
      st = fs.lstatSync(sabs);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    const dabs = ensureParents(rel);
    entries += 1;
    if (isWhiteout(st)) {
      createWhiteout(dabs, st.mode, sabs);
      continue;
    }
    if (st.isDirectory()) {
      if (!fs.existsSync(dabs)) fs.mkdirSync(dabs, { mode: 0o700 });
      if (fs.existsSync(dabs) && !fs.statSync(dabs).isDirectory()) fs.rmSync(dabs, { recursive: true, force: true });
      directories.push({ dir: dabs, st });
      if ((readXattr(sabs, "user.overlay.opaque") ?? "") !== "") {
        xattrOps.push({ path: dabs, name: "user.overlay.opaque", value: "y" });
        opaqueDirs.push(rel);
      }
      continue;
    }
    if (st.isFile()) {
      copyFile(sabs, dabs, st);
      continue;
    }
    if (st.isSymbolicLink()) {
      copySymlink(sabs, dabs, st);
      continue;
    }
    throw new SandboxError(
      "unsupported_entry",
      `the Checkpoint being integrated holds an entry the store cannot copy: ${rel} (${entryKind(st)})`,
    );
  }
  applyXattrOps(xattrOps, layerId);
  // The top Layer's directory entry is the one that counts, so a parent keeps its attributes too.
  for (const { dir, st } of directories.reverse()) copyDirAttributes(dir, st);
  return { entries, opaqueDirs };
}

/** True when the path exists anywhere in the lower stack (ignoring opacity). */
function existsInLowers(lowers: readonly LowerLayer[], rel: string): boolean {
  if (rel === "") return false;
  for (const lower of lowers) {
    try {
      fs.lstatSync(path.join(lower.tree, rel));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
  }
  return false;
}

/**
 * Copy a combined view (a flattened Sandbox) into a clean Layer tree: plain
 * files, directories and symlinks, no whiteout nodes, no helper names and no
 * overlay metadata. A combined view has none of those; finding one is an error
 * rather than silently flattening it away.
 */
export function copyMergedView(viewDir: string, dst: string, derived: DerivedPaths = []): { entries: number } {
  fs.mkdirSync(dst, { recursive: true, mode: 0o700 });
  let entries = 0;

  const walk = (sdir: string, ddir: string, prefix: string): void => {
    const names = fs.readdirSync(sdir).sort();
    for (const name of names) {
      if (FUSE_HELPERS.has(name)) continue;
      const sabs = path.join(sdir, name);
      const dabs = path.join(ddir, name);
      const rel = prefix === "" ? name : `${prefix}/${name}`;
      if (derived.length > 0 && isDerivedPath(rel, derived)) continue;
      const st = fs.lstatSync(sabs);
      if (isWhiteout(st)) {
        throw new SandboxError("io_error", `a combined view exposed a whiteout node at ${rel}; refusing to flatten it`);
      }
      if (st.isDirectory()) {
        const before = entries;
        entries += 1;
        fs.mkdirSync(dabs, { mode: 0o700 });
        walk(sabs, dabs, rel);
        if (derived.length > 0 && isDerivedAncestor(rel, derived) && entries === before + 1) {
          fs.rmdirSync(dabs);
          entries = before;
          continue;
        }
        copyDirAttributes(dabs, st);
        continue;
      }
      entries += 1;
      if (st.isFile()) {
        copyFile(sabs, dabs, st);
        continue;
      }
      if (st.isSymbolicLink()) {
        copySymlink(sabs, dabs, st);
        continue;
      }
      throw new SandboxError(
        "unsupported_entry",
        `a combined view holds an entry the store cannot flatten: ${rel} (${entryKind(st)})`,
      );
    }
  };

  walk(viewDir, dst, "");
  try {
    fs.chmodSync(dst, fs.statSync(viewDir).mode & 0o7777);
  } catch {
    // keep the default mode
  }
  return { entries };
}

/** Apparent and allocated bytes, and entries, of a plain directory tree. */
export function measureDir(root: string): { bytes: number; diskBytes: number; entries: number } {
  let bytes = 0;
  let diskBytes = 0;
  let entries = 0;
  const visit = (dir: string): void => {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const name of names) {
      const abs = path.join(dir, name);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(abs);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      entries += 1;
      diskBytes += (Number(st.blocks) || 0) * 512;
      if (st.isFile()) bytes += st.size;
      else if (st.isSymbolicLink()) bytes += Buffer.byteLength(fs.readlinkSync(abs));
      if (st.isDirectory()) visit(abs);
    }
  };
  if (fs.existsSync(root)) visit(root);
  return { bytes, diskBytes, entries };
}

/** SHA-256 of one file, streamed in chunks. */
function hashFile(file: string): string {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.allocUnsafe(1 << 16);
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read <= 0) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

/** A Layer's manifest: path, type, mode and content digest of every entry. */
export function manifestOf(tree: string): { hash: string; entries: number; bytes: number; diskBytes: number } {
  const lines: string[] = [];
  let entries = 0;
  let bytes = 0;
  let diskBytes = 0;

  const visit = (dir: string, prefix: string): void => {
    const names = fs.readdirSync(dir).sort();
    for (const name of names) {
      const abs = path.join(dir, name);
      const rel = prefix === "" ? name : `${prefix}/${name}`;
      const st = fs.lstatSync(abs);
      entries += 1;
      diskBytes += (Number(st.blocks) || 0) * 512;
      const mode = (st.mode & 0o7777).toString(8);
      if (st.isDirectory()) {
        lines.push(`${rel}\tdir\t${mode}\t0\t-\t-`);
        visit(abs, rel);
        continue;
      }
      if (st.isFile()) {
        bytes += st.size;
        lines.push(`${rel}\tfile\t${mode}\t${st.size}\t${hashFile(abs)}\t-`);
        continue;
      }
      if (st.isSymbolicLink()) {
        const target = fs.readlinkSync(abs);
        bytes += Buffer.byteLength(target);
        lines.push(
          `${rel}\tsymlink\t${mode}\t${Buffer.byteLength(target)}\t` +
            `${crypto.createHash("sha256").update(target).digest("hex")}\t${target}`,
        );
        continue;
      }
      if (isWhiteout(st)) {
        lines.push(`${rel}\twhiteout\t${mode}\t0\t-\t0/0`);
        continue;
      }
      lines.push(`${rel}\tdevice\t${mode}\t${st.size}\t-\t${st.rdev}`);
    }
  };

  if (fs.existsSync(tree)) visit(tree, "");
  const hash = crypto.createHash("sha256").update(lines.join("\n")).digest("hex");
  return { hash, entries, bytes, diskBytes };
}
