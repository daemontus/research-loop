/**
 * The **Podman check** of the first-run setup (ticket 17).
 *
 * Before the Operator adds a Provider or builds an Environment, the Dashboard
 * asks the Factory whether Podman is ready: the daemon runs every Agent's tools
 * in a rootless Podman **Container**, and a missing or unusable Podman is the
 * one thing that makes every later step fail. Each check reports what it found
 * and, when it failed, what to do about it — the **remediation** is the part
 * the Operator reads.
 *
 * The checks are deliberately cheap (no `podman info`: it takes the better part
 * of a second on a loaded machine and the setup status is read on every
 * Dashboard load):
 *
 *  - `platform` (only when it fails): the Factory runs on Linux, because it
 *    mounts every Agent's Overlay itself, on the host it runs on. A Podman
 *    machine does not help: its Containers cannot see mounts made outside it;
 *  - `podman`: the binary answers `--version` (the binary is `PAT_A_MAT_PODMAN`
 *    when that is set, exactly like the ContainerRuntime uses it);
 *  - `rootless`: the Factory is not running as root — rootless Podman is what
 *    keeps Agents unprivileged;
 *  - `subuid`: `/etc/subuid` and `/etc/subgid` give the Operator's user a
 *    subordinate id range, which rootless Podman needs to map container uids;
 *  - `fuse`: `/dev/fuse` exists and `fuse-overlayfs` is on `PATH` — the Sandbox
 *    store mounts each Agent's Overlay with it;
 *  - `storage`: Podman's rootless storage directory is writable by this user;
 *  - `limits`: systemd delegates the memory, cpu and pids cgroup controllers to
 *    this user. It never fails, because Containers also run without limits, but
 *    then its detail is a warning.
 *
 * A failing check never blocks the Operator: the Dashboard shows the
 * remediation and lets them retry or finish setup anyway.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { DELEGATION_REMEDIATION } from "../container/limits.ts";
import { podmanBinary } from "../container/podman.ts";
import type { PodmanCheckReport, SetupCheck } from "../schema.ts";

/** How the probe reads the host; a test may replace any of it. */
export interface PodmanProbeOptions {
  env?: NodeJS.ProcessEnv;
  /** The uid the Factory runs as; default `process.getuid()`. */
  uid?: number;
  /** The platform the Factory runs on; default `process.platform`. */
  platform?: NodeJS.Platform;
  /** Reads a file as text, or answers null when it cannot be read. */
  readFile?: (file: string) => string | null;
  /** True when a path exists. */
  exists?: (file: string) => boolean;
  /** True when a path exists and this user may write to it. */
  writable?: (file: string) => boolean;
  /** The directories on `PATH`, in order. */
  pathDirs?: string[];
  /** Runs the binary with the arguments and answers with its exit code and output. */
  run?: (command: string, args: readonly string[]) => Promise<{ code: number; stdout: string; stderr: string; error?: string }>;
  /** Where the user's home is (for the default storage directory). */
  home?: string;
}

const INSTALL_REMEDIATION =
  "Install Podman, or put it on PATH: Debian and Ubuntu `sudo apt-get install podman`, Fedora `sudo dnf install podman`. " +
  "On macOS, run the Factory on a Linux host or in a Linux virtual machine instead. Then retry this check.";

const PLATFORM_REMEDIATION =
  "Run `pat-a-mat serve` on a Linux host, or inside a Linux virtual machine with its data directory on that machine's own " +
  "disk, and open the Dashboard from here. Podman for macOS is not enough: its machine runs the Containers, but not the Factory.";

const ROOTLESS_REMEDIATION =
  "The Factory must run as your own user, never as root or with sudo: rootless Podman is what keeps Agents unprivileged. " +
  "Stop this daemon and start it again as your user (`pat-a-mat serve` or the systemd user unit).";

const SUBUID_REMEDIATION =
  "Give your user a subordinate id range, then migrate Podman's storage: " +
  '`sudo usermod --add-subuids 100000-165535 --add-subgids 100000-165535 "$USER"` and `podman system migrate`.';

const FUSE_REMEDIATION =
  "The Sandbox store mounts each Agent's Overlay with fuse-overlayfs. Install it (`sudo apt-get install fuse-overlayfs`) " +
  "and make sure /dev/fuse is available to your user — inside a container, start it with `--device /dev/fuse`.";

function defaultRun(env: NodeJS.ProcessEnv) {
  return (command: string, args: readonly string[]): Promise<{ code: number; stdout: string; stderr: string; error?: string }> =>
    new Promise((resolve) => {
      execFile(command, [...args], { env, timeout: 5_000 }, (error, stdout, stderr) => {
        if (error === null) {
          resolve({ code: 0, stdout, stderr });
          return;
        }
        const code = typeof error.code === "number" ? error.code : 1;
        resolve({ code, stdout, stderr, error: error.message });
      });
    });
}

/** The directories on a PATH-like string. */
export function pathDirectories(value: string | undefined): string[] {
  if (value === undefined || value === "") return [];
  return value.split(path.delimiter).filter((entry) => entry !== "");
}

/** The first directory on PATH that holds an executable file named `name`, or null. */
export function whichSync(name: string, dirs: readonly string[]): string | null {
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // not here
    }
  }
  return null;
}

/** The user's name, for the `/etc/subuid` entry: the account name, or the uid as a string. */
function userName(uid: number): string {
  try {
    const name = os.userInfo().username;
    if (name !== "") return name;
  } catch {
    // fall through to the uid
  }
  return String(uid);
}

/** True when a subuid-style file has an entry for the user (by name or by uid). */
export function hasSubIdEntry(text: string, user: string, uid: number): boolean {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const [who, start, count] = line.split(":");
    if (who === undefined || start === undefined || count === undefined) continue;
    if (who !== user && who !== String(uid)) continue;
    const range = Number.parseInt(count, 10);
    if (Number.isInteger(range) && range > 0) return true;
  }
  return false;
}

/** The default rootless Podman storage directory: `$XDG_DATA_HOME/containers/storage`, else `~/.local/share/containers/storage`. */
export function rootlessStorageDir(env: NodeJS.ProcessEnv, home: string): string {
  const xdg = env.XDG_DATA_HOME;
  const base = xdg !== undefined && xdg.trim() !== "" ? path.resolve(xdg.trim()) : path.join(home, ".local", "share");
  return path.join(base, "containers", "storage");
}

/**
 * Run the Podman check against the host (or, with the options, against
 * whatever a test describes). Answers the report; never throws.
 */
export async function checkPodman(options: PodmanProbeOptions = {}): Promise<PodmanCheckReport> {
  const env = options.env ?? process.env;
  const uid = options.uid ?? (typeof process.getuid === "function" ? process.getuid() : 0);
  const platform = options.platform ?? process.platform;
  const readFile = options.readFile ?? ((file: string) => {
    try {
      return fs.readFileSync(file, "utf8");
    } catch {
      return null;
    }
  });
  const exists = options.exists ?? ((file: string) => fs.existsSync(file));
  const writable = options.writable ?? ((file: string) => {
    try {
      fs.accessSync(file, fs.constants.W_OK);
      return true;
    } catch {
      return false;
    }
  });
  const dirs = options.pathDirs ?? pathDirectories(env.PATH);
  const home = options.home ?? env.HOME ?? os.homedir();
  const binary = podmanBinary(env);
  const run = options.run ?? defaultRun(env);

  const checks: SetupCheck[] = [];
  const linux = platform === "linux";
  if (!linux) {
    checks.push({
      name: "platform",
      ok: false,
      detail: `the Factory runs on ${platform === "darwin" ? "macOS" : platform}, but it can only run Sessions on Linux`,
      remediation: PLATFORM_REMEDIATION,
    });
  }

  // 1. The binary answers `--version`.
  let version: string | null = null;
  let podmanDetail: string;
  const answer = await run(binary, ["--version"]);
  if (answer.code === 0) {
    const line = answer.stdout.split(/\r?\n/).find((entry) => entry.trim() !== "") ?? "";
    const match = /version\s+(\S+)/i.exec(line);
    version = match?.[1] ?? (line.trim() === "" ? null : line.trim());
    podmanDetail = version === null ? "the binary answered but reported no version" : `podman ${version}`;
  } else {
    const reason = (answer.stderr.trim() || answer.error || `exit code ${answer.code}`).split(/\r?\n/)[0] ?? "";
    podmanDetail = `\`${binary} --version\` failed: ${reason}`;
  }
  const podmanOk = answer.code === 0 && version !== null;
  checks.push({
    name: "podman",
    ok: podmanOk,
    detail: podmanDetail,
    remediation: podmanOk ? "" : INSTALL_REMEDIATION,
  });

  // 2. Not root.
  const rootlessOk = uid !== 0;
  checks.push({
    name: "rootless",
    ok: rootlessOk,
    detail: rootlessOk ? `the Factory runs as uid ${uid}, not root` : "the Factory is running as root (uid 0)",
    remediation: rootlessOk ? "" : ROOTLESS_REMEDIATION,
  });

  // 3. A subordinate id range.
  if (linux) {
    const user = userName(uid);
    const subuid = readFile("/etc/subuid");
    const subgid = readFile("/etc/subgid");
    let subuidOk = false;
    let detail: string;
    if (subuid === null || subgid === null) {
      detail = `cannot read ${subuid === null ? "/etc/subuid" : "/etc/subgid"}: rootless Podman needs a subordinate id range for ${user}`;
    } else {
      subuidOk = hasSubIdEntry(subuid, user, uid) && hasSubIdEntry(subgid, user, uid);
      detail = subuidOk
        ? `/etc/subuid and /etc/subgid give ${user} a subordinate id range`
        : `/etc/subuid and /etc/subgid have no range for ${user}`;
    }
    checks.push({ name: "subuid", ok: subuidOk, detail, remediation: subuidOk ? "" : SUBUID_REMEDIATION });
  }

  // 4. /dev/fuse and fuse-overlayfs (the Sandbox store's mount mechanism).
  if (linux) {
    const hasFuse = exists("/dev/fuse");
    const fuseOverlay = whichSync("fuse-overlayfs", dirs);
    const fuseOk = hasFuse && fuseOverlay !== null;
    const missing = [!hasFuse ? "/dev/fuse" : null, fuseOverlay === null ? "fuse-overlayfs on PATH" : null].filter(
      (entry): entry is string => entry !== null,
    );
    checks.push({
      name: "fuse",
      ok: fuseOk,
      detail: fuseOk
        ? `/dev/fuse is present and fuse-overlayfs is at ${fuseOverlay}`
        : `missing: ${missing.join(" and ")}`,
      remediation: fuseOk ? "" : FUSE_REMEDIATION,
    });
  }

  // 5. Podman's rootless storage is ours to write to.
  const storage = rootlessStorageDir(env, home);
  let storageOk = false;
  let storageDetail: string;
  if (exists(storage)) {
    storageOk = writable(storage);
    storageDetail = storageOk
      ? `Podman's rootless storage at ${storage} is writable`
      : `Podman's rootless storage at ${storage} is not writable by uid ${uid}`;
  } else {
    // Not created yet: the nearest directory that does exist must be writable.
    let parent = path.dirname(storage);
    for (;;) {
      if (exists(parent)) break;
      const up = path.dirname(parent);
      if (up === parent) break;
      parent = up;
    }
    storageOk = writable(parent);
    storageDetail = storageOk
      ? `Podman's rootless storage will be created at ${storage}`
      : `${storage} does not exist and ${parent} is not writable by uid ${uid}`;
  }
  checks.push({
    name: "storage",
    ok: storageOk,
    detail: storageDetail,
    remediation: storageOk
      ? ""
      : `Fix the permissions of ${storage}, or reset Podman's rootless storage with \`podman system reset --force\` ` +
        "(that deletes every image and Container of the rootless Podman).",
  });

  // 6. The cgroup controllers a memory, CPU or pids limit needs.
  if (linux) {
    const user = `/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service`;
    const delegated = (readFile(`${user}/cgroup.controllers`) ?? "").trim().split(/\s+/);
    const undelegated = ["memory", "cpu", "pids"].filter((name) => !delegated.includes(name));
    checks.push({
      name: "limits",
      ok: true,
      detail:
        undelegated.length === 0
          ? "the memory, cpu and pids limits of an Environment can be applied"
          : `WARNING: Containers run without a limit on ${undelegated.join(", ")}: systemd does not delegate it to uid ${uid}. ${DELEGATION_REMEDIATION}`,
      remediation: "",
    });
  }

  return {
    ok: checks.every((check) => check.ok),
    binary,
    version,
    checks,
  };
}
