/**
 * Test helpers for the real rootless Podman the end-to-end tests use:
 * baselines, labelled-container cleanup and image bookkeeping.
 *
 * The rule these helpers keep: a test run removes only what the run created.
 * Everything Podman has is recorded before the run (see `test/global-setup.ts`)
 * and only what appeared afterwards is removed.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { runProcess, type ProcessResult } from "../../src/util/process.ts";

/** The podman binary; `PAT_A_MAT_PODMAN` overrides it. */
export function podmanBinary(): string {
  const configured = process.env.PAT_A_MAT_PODMAN;
  return configured !== undefined && configured.trim() !== "" ? configured.trim() : "podman";
}

/** Run one `podman` command quietly. Never rejects. */
export async function podman(args: string[], options: { timeoutMs?: number } = {}): Promise<ProcessResult> {
  return await runProcess(podmanBinary(), ["--log-level=error", ...args], {
    timeoutMs: options.timeoutMs ?? 120_000,
  });
}

/** What Podman had before (or after) a test run: images and container names. */
export interface PodmanBaseline {
  /** `repository:tag` lines from `podman images`. */
  images: string[];
  /** Container names. */
  containers: string[];
}

/** Record the images and containers Podman knows about. */
export async function podmanBaseline(): Promise<PodmanBaseline> {
  const images = await podman(["images", "--format", "{{.Repository}}:{{.Tag}}"]);
  const containers = await podman(["ps", "-a", "--format", "{{.Names}}"]);
  const lines = (result: ProcessResult): string[] =>
    result.stdout
      .toString("utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
  if (images.code !== 0) {
    throw new Error(`podman images failed: ${images.spawnError ?? images.stderr.trim()}`);
  }
  return { images: lines(images), containers: lines(containers) };
}

/** Names of the containers carrying a label (e.g. `pat-a-mat.session=ses_1`). */
export async function containersWithLabel(label: string): Promise<string[]> {
  const result = await podman(["ps", "-a", "--filter", `label=${label}`, "--format", "{{.Names}}"]);
  return result.stdout
    .toString("utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

/**
 * Wait until no Container carries the label. `podman ps -a` can take seconds on
 * a loaded host and can still list a Container whose `podman rm` has already
 * returned (R3: 0.1–16 s per `podman ps`, and a paused Agent's stop that was
 * still listed right after `rm`), so "the stopped Container is gone" is a
 * condition with a deadline, not a single listing.
 */
export async function waitForNoContainers(
  label: string,
  message = "no Container is left",
  timeoutMs = 120_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const names = await containersWithLabel(label);
    if (names.length === 0) return;
    if (Date.now() > deadline) {
      throw new Error(`timed out after ${timeoutMs} ms waiting for: ${message} (still listed: ${names.join(", ")})`);
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 100);
    });
  }
}

/** The id of one Container, or null when there is no Container with that name. */
export async function containerId(name: string): Promise<string | null> {
  const result = await podman(["inspect", "--format", "{{.Id}}", name]);
  if (result.code !== 0) return null;
  const id = result.stdout.toString("utf8").trim();
  return id === "" ? null : id;
}

/** One mount of a Container: where it is mounted, what host path, and whether it is read-only. */
export interface ContainerMount {
  destination: string;
  source: string;
  readOnly: boolean;
}

/**
 * Every mount of one Container, sorted by destination: the multiset of
 * `(destination, host source, read-only)` pairs. Two Containers with equal
 * mount lists mount the same things in the same places (ticket 12: a restarted
 * Container has the same mounts as the one it replaces).
 */
export async function containerMountsOf(name: string): Promise<ContainerMount[]> {
  const result = await podman(["inspect", "--format", "{{json .Mounts}}", name]);
  if (result.code !== 0) throw new Error(`podman inspect ${name} failed: ${result.stderr.trim()}`);
  const text = result.stdout.toString("utf8").trim();
  const raw = JSON.parse(text === "" ? "[]" : text) as Array<{ Destination: string; Source: string; RW: boolean }>;
  return raw
    .map((mount) => ({ destination: mount.Destination, source: mount.Source, readOnly: mount.RW === false }))
    .sort((a, b) => a.destination.localeCompare(b.destination));
}

/** Remove containers by name; the ones that would not go away are returned. */
export async function removeContainers(names: readonly string[]): Promise<string[]> {
  const stuck: string[] = [];
  for (const name of names) {
    const result = await podman(["rm", "-f", "-t", "0", name], { timeoutMs: 30_000 });
    if (result.code !== 0 && !/no such container/i.test(result.stderr)) stuck.push(name);
  }
  return stuck;
}

/** Remove images by reference; the ones that could not be removed are returned. */
export async function removeImages(references: readonly string[]): Promise<string[]> {
  const stuck: string[] = [];
  for (const reference of references) {
    const result = await podman(["rmi", reference], { timeoutMs: 60_000 });
    if (result.code !== 0 && !/no such image|image not known/i.test(result.stderr)) stuck.push(reference);
  }
  return stuck;
}

/** The file holding the baseline recorded before the run. */
export const BASELINE_FILE = path.join(os.tmpdir(), "pat-a-mat-test-podman-baseline.json");

/** Write the baseline recorded before the run. */
export function writeBaseline(baseline: PodmanBaseline): void {
  fs.writeFileSync(BASELINE_FILE, JSON.stringify(baseline), { mode: 0o600 });
}

/** Read the baseline recorded before the run, or null when no setup wrote one. */
export function readBaseline(): PodmanBaseline | null {
  try {
    return JSON.parse(fs.readFileSync(BASELINE_FILE, "utf8")) as PodmanBaseline;
  } catch {
    return null;
  }
}

/** Delete the baseline file. */
export function clearBaseline(): void {
  fs.rmSync(BASELINE_FILE, { force: true });
}

/**
 * Remove everything the run created: containers carrying the Factory's label,
 * and images that were not in `before`. Returns what could not be removed.
 */
export async function removeWhatTheRunCreated(before: PodmanBaseline): Promise<{ containers: string[]; images: string[] }> {
  const labelled = await containersWithLabel("pat-a-mat=1");
  const stuckContainers = await removeContainers(labelled);
  const after = await podmanBaseline();
  const created = after.images.filter((image) => !before.images.includes(image));
  const stuckImages = await removeImages(created);
  return { containers: stuckContainers, images: stuckImages };
}
