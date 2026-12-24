/**
 * The mount mechanism ticket 01 chose: a host-side `fuse-overlayfs` mount per
 * Overlay or Review view, bound into the Agent's Container at `/sandbox`.
 *
 * Why FUSE and not Podman's `:O` volume or a kernel mount inside the Container:
 * Podman's overlay volume has one lower directory and an ephemeral upper; a
 * kernel overlayfs inside the Container is invisible to the daemon (which
 * reads the view for the host-side `grep` fallback), needs `CAP_SYS_ADMIN` in
 * every Container and a root entrypoint. A host FUSE mount keeps the view a
 * host directory the daemon can read, and `fuse-overlayfs` supports far more
 * than the kernel's 500-Layer limit. There is no second mechanism: a host that
 * cannot mount these views (macOS, or a Linux without fuse-overlayfs) cannot
 * run Sessions.
 *
 * `fuse-overlayfs` daemonises: the command returns once the view is mounted
 * and the FUSE process exits again after its mount is unmounted. Mount points
 * live under the Sandbox store root (`<root>/overlays/<id>/view` and
 * `<root>/views/<id>/view`), so a crashed daemon's orphan mounts are found by
 * scanning `/proc/self/mounts` under the data directory.
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { SandboxError } from "./types.ts";

/** One line of `/proc/self/mounts`, decoded. */
export interface MountEntry {
  mountPoint: string;
  fstype: string;
}

function unescapeMountPath(raw: string): string {
  return raw.replace(/\\([0-7]{3})/g, (_match, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
}

/** Every mount point currently mounted on this host (empty when `/proc` is unavailable). */
export function listMounts(): MountEntry[] {
  let text: string;
  try {
    text = fs.readFileSync("/proc/self/mounts", "utf8");
  } catch {
    return [];
  }
  const mounts: MountEntry[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    const parts = line.split(" ");
    if (parts.length < 3) continue;
    mounts.push({
      mountPoint: unescapeMountPath(parts[1] as string),
      fstype: parts[2] as string,
    });
  }
  return mounts;
}

/** True when `dir` itself is a mount point (or has one on it) right now. */
export function isMounted(dir: string): boolean {
  const resolved = path.resolve(dir);
  return listMounts().some((mount) => mount.mountPoint === resolved);
}

/** Every mount point at or below `dir`, deepest first. */
export function mountsUnder(dir: string): MountEntry[] {
  const resolved = path.resolve(dir);
  const prefix = resolved.endsWith(path.sep) ? resolved : `${resolved}${path.sep}`;
  return listMounts()
    .filter((mount) => mount.mountPoint === resolved || mount.mountPoint.startsWith(prefix))
    .sort((a, b) => b.mountPoint.length - a.mountPoint.length);
}

function toolAvailable(command: string, args: string[]): boolean {
  const result = spawnSync(command, args, { encoding: "utf8", stdio: "ignore" });
  return result.error === undefined && result.status === 0;
}

let mechanism: { ok: boolean; reason: string | null } | null = null;

/** Can this host mount Overlay views the way ticket 01 proved? */
export function fuseMechanism(): { ok: boolean; reason: string | null } {
  if (mechanism !== null) return mechanism;
  const missing: string[] = [];
  if (!toolAvailable("fuse-overlayfs", ["--version"])) missing.push("fuse-overlayfs");
  if (!toolAvailable("fusermount3", ["--version"]) && !toolAvailable("fusermount", ["--version"])) {
    missing.push("fusermount3");
  }
  if (missing.length > 0) {
    mechanism = {
      ok: false,
      reason:
        process.platform === "linux"
          ? `the host has no ${missing.join(" or ")}; Overlay views need fuse-overlayfs and fusermount3 ` +
            "(Debian and Ubuntu: `sudo apt-get install fuse-overlayfs fuse3`)"
          : `Overlay views need Linux, and this is ${process.platform === "darwin" ? "macOS" : process.platform}: run the ` +
            "Factory on a Linux host or inside a Linux virtual machine (a Podman machine alone is not enough)",
    };
    return mechanism;
  }
  mechanism = { ok: true, reason: null };
  return mechanism;
}

function fuseCommand(): string {
  return process.env.PAT_A_MAT_FUSE_OVERLAYFS?.trim() || "fuse-overlayfs";
}

function fusermountCommand(): string {
  if (toolAvailable("fusermount3", ["--version"])) return "fusermount3";
  if (toolAvailable("fusermount", ["--version"])) return "fusermount";
  return "fusermount3";
}

/**
 * Mount a view over `lowerTrees` (bottom -> top) with a private upper and work
 * directory. Throws `SandboxError` when the mechanism is unavailable or the
 * mount fails.
 */
export function mountView(lowerTrees: readonly string[], upper: string, work: string, view: string): void {
  if (lowerTrees.length === 0) {
    throw new SandboxError("invalid_argument", "a view needs at least one lower Layer");
  }
  const mechanism = fuseMechanism();
  if (!mechanism.ok) {
    throw new SandboxError("overlay_mechanism_unavailable", mechanism.reason ?? "fuse-overlayfs is unavailable");
  }
  fs.mkdirSync(upper, { recursive: true, mode: 0o700 });
  fs.mkdirSync(work, { recursive: true, mode: 0o700 });
  fs.mkdirSync(view, { recursive: true, mode: 0o700 });
  if (isMounted(view)) unmountView(view);
  const lowerdir = [...lowerTrees].reverse().join(":");
  const options = `lowerdir=${lowerdir},upperdir=${upper},workdir=${work}`;
  const result = spawnSync(fuseCommand(), ["-o", options, view], { encoding: "utf8" });
  if (result.error !== undefined) {
    throw new SandboxError("overlay_mechanism_unavailable", `could not run ${fuseCommand()}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new SandboxError(
      "io_error",
      `fuse-overlayfs could not mount the view ${view}: ${(result.stderr ?? "").trim() || `exit code ${String(result.status)}`}`,
    );
  }
  if (!isMounted(view)) {
    throw new SandboxError("io_error", `fuse-overlayfs returned without mounting the view ${view}`);
  }
}

/** Unmount one view. Safe when it is not mounted. */
export function unmountView(view: string): void {
  if (!isMounted(view)) return;
  const tries = [
    [fusermountCommand(), ["-u", view]],
    [fusermountCommand(), ["-uz", view]],
  ] as const;
  let last = "";
  for (const [command, args] of tries) {
    const result = spawnSync(command, [...args], { encoding: "utf8" });
    last = (result.stderr ?? result.error?.message ?? "").trim();
    if (isMounted(view)) continue;
    return;
  }
  if (isMounted(view)) {
    throw new SandboxError("io_error", `could not unmount the view ${view}: ${last || "busy"}`);
  }
}

/** Remove a directory tree, coping with modes kernel overlayfs leaves (work/work is 000). */
export function removeTree(dir: string): void {
  if (!fs.existsSync(dir)) return;
  const unlock = (target: string): void => {
    try {
      const st = fs.lstatSync(target);
      if (st.isDirectory()) {
        try {
          fs.chmodSync(target, 0o700);
        } catch {
          // best effort
        }
        for (const name of fs.readdirSync(target)) unlock(path.join(target, name));
      }
    } catch {
      // best effort
    }
  };
  unlock(dir);
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (error) {
    throw new SandboxError(
      "io_error",
      `could not remove ${dir}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Rename an entry out of a directory that is about to be thrown away. A
 * read-only directory can neither lose an entry nor change its parent, so both
 * are made writable when the plain rename is refused.
 */
export function moveEntry(from: string, to: string): void {
  try {
    fs.renameSync(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EACCES") throw error;
    fs.chmodSync(path.dirname(from), 0o700);
    const stats = fs.lstatSync(from);
    if (stats.isDirectory()) fs.chmodSync(from, 0o700);
    fs.renameSync(from, to);
    if (stats.isDirectory()) fs.chmodSync(to, stats.mode & 0o7777);
  }
}

/** Empty a directory in place, keeping the directory itself. */
export function emptyDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of fs.readdirSync(dir)) removeTree(path.join(dir, name));
}

/** Kill any `fuse-overlayfs` process whose command line mentions `dir`. */
function killStrayFuseProcesses(dir: string, log?: (line: string) => void, keep: ReadonlySet<string> = new Set()): string[] {
  const killed: string[] = [];
  let entries: string[];
  try {
    entries = fs.readdirSync("/proc");
  } catch {
    return killed;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    let cmdline: string;
    try {
      cmdline = fs
        .readFileSync(`/proc/${entry}/cmdline`, "utf8")
        .split("\0")
        .filter((part) => part !== "")
        .join(" ");
    } catch {
      continue;
    }
    if (!cmdline.includes("fuse-overlayfs") || !cmdline.includes(dir)) continue;
    // The fuse-overlayfs of a kept view is the one serving a live Job's mount.
    let servesKept = false;
    for (const mountPoint of keep) {
      if (cmdline.includes(mountPoint)) servesKept = true;
    }
    if (servesKept) continue;
    try {
      process.kill(Number(entry), "SIGTERM");
      killed.push(entry);
      log?.(`sent SIGTERM to a stray fuse-overlayfs process ${entry} (${cmdline})`);
    } catch {
      // already gone
    }
  }
  return killed;
}

/**
 * Unmount every view under `root` (deepest first) and remove its stray
 * `fuse-overlayfs` process. Used when a daemon that died left mounts behind:
 * the FUSE process is not a child any more and keeps the mount alive.
 */
export function unmountViewsUnder(
  root: string,
  log?: (line: string) => void,
  keep: ReadonlySet<string> = new Set(),
): string[] {
  const unmounted: string[] = [];
  for (const mount of mountsUnder(root)) {
    // A view that is kept (ticket 24: a background Job is still running in a
    // Container bound to it) stays mounted, and the fuse-overlayfs process
    // serving it is not touched either.
    if (keep.has(mount.mountPoint)) {
      log?.(`kept the view ${mount.mountPoint} mounted: a running Job is bound to it`);
      continue;
    }
    try {
      unmountView(mount.mountPoint);
      unmounted.push(mount.mountPoint);
    } catch (error) {
      log?.(
        `could not unmount the orphaned view ${mount.mountPoint}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  killStrayFuseProcesses(path.resolve(root), log, keep);
  return unmounted;
}
