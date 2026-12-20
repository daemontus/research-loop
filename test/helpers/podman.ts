/**
 * Test helpers for the real rootless Podman the end-to-end tests use:
 * snapshots, labelled-container cleanup and image bookkeeping.
 *
 * The rule these helpers keep: a test run removes only what the run created.
 * Everything is snapshotted before the run (see `test/global-setup.ts`) and
 * only what appeared afterwards is removed.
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

/** What Podman had before (or after) a test run. */
export interface PodmanSnapshot {
  /** `repository:tag` lines from `podman images`. */
  images: string[];
  /** Container names. */
  containers: string[];
}

/** Snapshot the images and containers Podman knows about. */
export async function snapshotPodman(): Promise<PodmanSnapshot> {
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

/** The file holding the snapshot taken before the run. */
export const SNAPSHOT_FILE = path.join(os.tmpdir(), "pat-a-mat-test-podman-snapshot.json");

/** Write the before-run snapshot. */
export function writeSnapshot(snapshot: PodmanSnapshot): void {
  fs.writeFileSync(SNAPSHOT_FILE, JSON.stringify(snapshot), { mode: 0o600 });
}

/** Read the before-run snapshot, or null when no setup wrote one. */
export function readSnapshot(): PodmanSnapshot | null {
  try {
    return JSON.parse(fs.readFileSync(SNAPSHOT_FILE, "utf8")) as PodmanSnapshot;
  } catch {
    return null;
  }
}

/** Delete the snapshot file. */
export function clearSnapshot(): void {
  fs.rmSync(SNAPSHOT_FILE, { force: true });
}

/**
 * Remove everything the run created: containers carrying the Factory's label,
 * and images that were not in `before`. Returns what could not be removed.
 */
export async function removeWhatTheRunCreated(before: PodmanSnapshot): Promise<{ containers: string[]; images: string[] }> {
  const labelled = await containersWithLabel("pat-a-mat=1");
  const stuckContainers = await removeContainers(labelled);
  const after = await snapshotPodman();
  const created = after.images.filter((image) => !before.images.includes(image));
  const stuckImages = await removeImages(created);
  return { containers: stuckContainers, images: stuckImages };
}
