/**
 * The test run's global setup and teardown (`node --test --test-global-setup`).
 *
 * Before any test file starts, it records what Podman already has and makes
 * sure the three images a test run needs exist — the default Environment
 * image, the nested-Podman base image (Debian with Podman in it, plus the
 * saved `hello-world` image the nested test loads offline) and the GitHub
 * tests' git base image (Debian with `git`) — so the parallel test files
 * share them instead of racing to build them.
 *
 * After the last test file, it removes what the run created — containers
 * carrying the Factory's label, and images that were not there before — and
 * fails the run if anything is left behind, or if the machine's real service
 * directories (`~/.config/systemd/user`, `~/Library/LaunchAgents`) changed.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { PodmanRuntime } from "../src/container/podman.ts";
import { listMounts, unmountView } from "../src/sandbox/fuse.ts";
import {
  clearBaseline,
  podmanBaseline,
  readBaseline,
  removeWhatTheRunCreated,
  writeBaseline,
} from "./helpers/podman.ts";
import { containersWithLabel } from "./helpers/podman.ts";
import { ensureHelloWorldTar, ensureNestedBaseImage } from "./helpers/nested.ts";
import { ensureGitBaseImage } from "./helpers/github.ts";
import { serviceDirsChangedSinceBaseline, writeServiceDirBaseline } from "./helpers/service-dirs.ts";

let setupHome: string | null = null;

/**
 * Sweep any fuse-overlayfs mount and temporary directory this suite left
 * under the system temp folder (a test that failed between a crash and its
 * restart can leave a mounted view behind, and a mount cannot be removed).
 */
function sweepStraySandboxTemps(): void {
  const tmp = path.resolve(os.tmpdir());
  for (const mount of listMounts()) {
    if (!mount.fstype.startsWith("fuse")) continue;
    if (!mount.mountPoint.startsWith(`${tmp}${path.sep}`)) continue;
    if (!mount.mountPoint.includes("pat-a-mat-")) continue;
    try {
      unmountView(mount.mountPoint);
    } catch {
      // reported below if the directory stays behind
    }
  }
  // Kill fuse-overlayfs processes that still serve one of those view paths.
  let entries: string[] = [];
  try {
    entries = fs.readdirSync("/proc");
  } catch {
    entries = [];
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    let cmdline = "";
    try {
      cmdline = fs
        .readFileSync(`/proc/${entry}/cmdline`, "utf8")
        .split("\0")
        .filter((part) => part !== "")
        .join(" ");
    } catch {
      continue;
    }
    if (!cmdline.includes("fuse-overlayfs") || !cmdline.includes("pat-a-mat-")) continue;
    try {
      process.kill(Number(entry), "SIGTERM");
    } catch {
      // already gone
    }
  }
  try {
    for (const name of fs.readdirSync(tmp)) {
      if (!name.startsWith("pat-a-mat-")) continue;
      fs.rmSync(path.join(tmp, name), { recursive: true, force: true });
    }
  } catch {
    // best effort
  }
}

/** Run once before the test files. */
export async function globalSetup(): Promise<void> {
  sweepStraySandboxTemps();
  // The real service directories (~/.config/systemd/user, ~/Library/LaunchAgents)
  // must be exactly as they are after the run: no test installs a real unit.
  writeServiceDirBaseline();
  const before = await podmanBaseline();
  writeBaseline(before);
  // The Environment image is built once here, serially; a test file run on its
  // own (without this setup) lets the daemon build it instead.
  setupHome = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-env-setup-"));
  await new PodmanRuntime({}).ensureEnvironment(setupHome);
  // The nested-Podman test's base image: Podman and fuse-overlayfs in a Debian
  // image, with the `hello-world` image saved inside it so the test itself
  // never touches the network.
  await ensureHelloWorldTar();
  await ensureNestedBaseImage();
  // Ticket 30's test Environment builds on a Debian image with git in it (the
  // fake `gh` is added by the test's own Dockerfile); the network is needed
  // once, here, and never in a test.
  await ensureGitBaseImage();
}

/** Run once after the last test file. */
export async function globalTeardown(): Promise<void> {
  if (setupHome !== null) {
    fs.rmSync(setupHome, { recursive: true, force: true });
    setupHome = null;
  }
  const before = readBaseline();
  clearBaseline();
  if (before === null) return;
  const stuck = await removeWhatTheRunCreated(before);
  const containers = await containersWithLabel("pat-a-mat=1");
  const after = await podmanBaseline();
  const created = after.images.filter((image) => !before.images.includes(image));
  const leftovers = [
    ...containers.map((name) => `container ${name}`),
    ...created.map((image) => `image ${image}`),
    ...stuck.containers.map((name) => `container ${name} (could not be removed)`),
    ...stuck.images.map((image) => `image ${image} (could not be removed)`),
  ];
  sweepStraySandboxTemps();
  const strayMounts = listMounts()
    .filter((mount) => mount.fstype.startsWith("fuse") && mount.mountPoint.includes("pat-a-mat-"))
    .map((mount) => `view mount ${mount.mountPoint}`);
  for (const stray of strayMounts) leftovers.push(stray);
  for (const changed of serviceDirsChangedSinceBaseline()) leftovers.push(changed);
  if (leftovers.length > 0) {
    throw new Error(`the test run left things behind: ${leftovers.join(", ")}`);
  }
}
