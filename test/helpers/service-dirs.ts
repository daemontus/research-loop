/**
 * The **real** service directories of this machine — `~/.config/systemd/user`
 * and `~/Library/LaunchAgents` — must never be touched by the test suite: no
 * test writes, enables or installs a real service unit. Every test that runs
 * `pat-a-mat install-service` points it at a temporary directory (`--target-dir`,
 * or `XDG_CONFIG_HOME` / `HOME` in the child's environment), and this helper
 * proves the real ones did not change.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { launchdAgentDir } from "../../src/service/launchd.ts";
import { systemdUnitDir } from "../../src/service/systemd.ts";

/** One directory's state: whether it exists, and every entry under it with its size and mtime. */
export interface ServiceDirSnapshot {
  dir: string;
  exists: boolean;
  entries: Array<{ path: string; size: number; mtimeMs: number }>;
}

/** The service directories of the account the tests run as. */
export function realServiceDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  return [systemdUnitDir(env), launchdAgentDir(env)];
}

function walk(root: string, relative: string, out: Array<{ path: string; size: number; mtimeMs: number }>): void {
  const dir = path.join(root, relative);
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const child = path.join(relative, entry.name);
    const stat = fs.lstatSync(path.join(root, child));
    out.push({ path: child, size: stat.size, mtimeMs: stat.mtimeMs });
    if (entry.isDirectory()) walk(root, child, out);
  }
}

/** Snapshot the real service directories as they are now. */
export function snapshotServiceDirs(env: NodeJS.ProcessEnv = process.env): ServiceDirSnapshot[] {
  return realServiceDirs(env).map((dir) => {
    const exists = fs.existsSync(dir);
    const entries: Array<{ path: string; size: number; mtimeMs: number }> = [];
    if (exists) walk(dir, "", entries);
    return { dir, exists, entries };
  });
}

/** Throw when a real service directory is not exactly as it was. */
export function assertServiceDirsUnchanged(before: readonly ServiceDirSnapshot[]): void {
  const after = snapshotServiceDirs();
  for (const [index, snapshot] of before.entries()) {
    const now = after[index];
    if (now === undefined) continue;
    if (snapshot.exists !== now.exists) {
      throw new Error(
        `the real service directory ${snapshot.dir} ${snapshot.exists ? "disappeared" : "was created"} during the run`,
      );
    }
    const left = JSON.stringify(snapshot.entries);
    const right = JSON.stringify(now.entries);
    if (left !== right) {
      throw new Error(
        `the real service directory ${snapshot.dir} changed during the run:\n  before: ${left}\n  after:  ${right}`,
      );
    }
  }
}

/** Where the whole-run baseline is kept (under the system temp folder, never in the repo). */
function baselineFile(): string {
  return path.join(os.tmpdir(), "pat-a-mat-test-service-dirs.json");
}

/**
 * Record the real service directories at the start of a test run
 * (`test/global-setup.ts`). The teardown compares against it, so a test that
 * installed a real service unit fails the whole run.
 */
export function writeServiceDirBaseline(): void {
  fs.writeFileSync(baselineFile(), JSON.stringify(snapshotServiceDirs()), "utf8");
}

/**
 * Compare the real service directories with the baseline and delete it.
 * Answers a description of what changed (empty when nothing did).
 */
export function serviceDirsChangedSinceBaseline(): string[] {
  const file = baselineFile();
  if (!fs.existsSync(file)) return [];
  let before: ServiceDirSnapshot[];
  try {
    before = JSON.parse(fs.readFileSync(file, "utf8")) as ServiceDirSnapshot[];
  } catch {
    return [];
  } finally {
    fs.rmSync(file, { force: true });
  }
  const after = snapshotServiceDirs();
  const changed: string[] = [];
  for (const [index, snapshot] of before.entries()) {
    const now = after[index];
    if (now === undefined) continue;
    if (snapshot.exists !== now.exists) {
      changed.push(
        `service directory ${snapshot.dir} ${snapshot.exists ? "disappeared" : "was created"} during the run`,
      );
      continue;
    }
    if (JSON.stringify(snapshot.entries) !== JSON.stringify(now.entries)) {
      changed.push(`service directory ${snapshot.dir} changed during the run`);
    }
  }
  return changed;
}
