/**
 * The memory, CPU and process limits of an Agent's Container, so that one
 * runaway build cannot take the host, and the Factory with it, down.
 *
 * An Environment sets each limit, or leaves it to a default derived from the
 * host. Rootless Podman can only apply a limit when systemd delegates that
 * cgroup controller to the user. Without it the flags are either ignored
 * without a word (the `cgroupfs` manager) or stop the Container from starting
 * (`systemd`), so a limit is only asked for where it works.
 */
import os from "node:os";

import type { ContainerLimits } from "../schema.ts";

/** The limits to start one Container with; null is no limit. */
export interface ResolvedLimits {
  memoryMb: number | null;
  cpus: number | null;
  pids: number | null;
}

const MIB = 1024 * 1024;
/** Below this the default memory limit would stop ordinary builds. */
const MIN_DEFAULT_MEMORY_MB = 1024;
const DEFAULT_PIDS = 4096;

/** What a Container gets when its Environment does not say: half the memory, all CPUs but one. */
export function defaultLimits(host: { memoryBytes: number; cpus: number } = hostSize()): ResolvedLimits {
  const totalMb = Math.floor(host.memoryBytes / MIB);
  return {
    memoryMb: Math.max(Math.floor(totalMb / 2), Math.min(MIN_DEFAULT_MEMORY_MB, totalMb)),
    cpus: Math.max(1, host.cpus - 1),
    pids: DEFAULT_PIDS,
  };
}

function hostSize(): { memoryBytes: number; cpus: number } {
  // The daemon may itself run in a cgroup smaller than the host.
  const constrained = process.constrainedMemory();
  const total = os.totalmem();
  return { memoryBytes: constrained > 0 ? Math.min(constrained, total) : total, cpus: os.availableParallelism() };
}

/** An Environment's limits with the defaults filled in: null is the default, 0 is no limit. */
export function resolveLimits(limits: ContainerLimits, defaults: ResolvedLimits = defaultLimits()): ResolvedLimits {
  const resolve = (value: number | null, fallback: number | null): number | null =>
    value === null ? fallback : value === 0 ? null : value;
  return {
    memoryMb: resolve(limits.memoryMb, defaults.memoryMb),
    cpus: resolve(limits.cpus, defaults.cpus),
    pids: resolve(limits.pids, defaults.pids),
  };
}

/** What `podman info` says about cgroups. */
export interface CgroupSupport {
  version: string;
  manager: string;
  rootless: boolean;
  controllers: readonly string[];
}

/** `podman info --format` arguments whose output `parseCgroupSupport` reads. */
export const CGROUP_INFO_ARGS = [
  "info",
  "--format",
  '{"version":{{json .Host.CgroupsVersion}},"manager":{{json .Host.CgroupManager}},' +
    '"rootless":{{json .Host.Security.Rootless}},"controllers":{{json .Host.CgroupControllers}}}',
];

export function parseCgroupSupport(text: string): CgroupSupport {
  const read = JSON.parse(text) as Omit<CgroupSupport, "controllers"> & { controllers: string[] | null };
  return { ...read, controllers: read.controllers ?? [] };
}

/** The `podman run` arguments for the limits this host can apply, and the names of those it cannot. */
export function limitArgs(limits: ResolvedLimits, support: CgroupSupport | null): { args: string[]; missing: string[] } {
  const wanted = [
    { name: "memory", value: limits.memoryMb, args: ["--memory", `${limits.memoryMb}m`] },
    { name: "cpu", value: limits.cpus, args: ["--cpus", String(limits.cpus)] },
    { name: "pids", value: limits.pids, args: ["--pids-limit", String(limits.pids)] },
  ];
  const usable =
    support === null || (support.rootless && (support.version !== "v2" || support.manager !== "systemd"))
      ? []
      : support.controllers;
  const args: string[] = [];
  const missing: string[] = [];
  for (const limit of wanted) {
    if (limit.value === null) {
      // Podman has a pids limit of its own (2048).
      if (limit.name === "pids" && usable.includes("pids")) args.push("--pids-limit", "-1");
    } else if (usable.includes(limit.name)) args.push(...limit.args);
    else missing.push(limit.name);
  }
  return { args, missing };
}

/** What the Operator can do when the limits cannot be applied. */
export const DELEGATION_REMEDIATION =
  "Podman needs cgroup v2, the systemd cgroup manager and a systemd user session that is given the controllers: " +
  "put `[Service]` and `Delegate=cpu cpuset io memory pids` in " +
  "/etc/systemd/system/user@.service.d/delegate.conf, run `sudo systemctl daemon-reload` and " +
  '`sudo loginctl enable-linger "$USER"`, then log in again and restart the Factory.';

export function missingLimitsWarning(missing: readonly string[]): string {
  return (
    `WARNING: Containers run WITHOUT a limit on ${missing.join(", ")}: this host does not let rootless Podman ` +
    `apply it, so one Agent can use up the whole host. ${DELEGATION_REMEDIATION}`
  );
}
