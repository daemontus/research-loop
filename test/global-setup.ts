/**
 * The test run's global setup and teardown (`node --test --test-global-setup`).
 *
 * Before any test file starts, it records what Podman already has and makes
 * sure the default Environment image exists, so the parallel test files share
 * one image instead of racing to build it.
 *
 * After the last test file, it removes what the run created — containers
 * carrying the Factory's label, and images that were not there before — and
 * fails the run if anything is left behind.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { PodmanRuntime } from "../src/container/podman.ts";
import {
  clearBaseline,
  podmanBaseline,
  readBaseline,
  removeWhatTheRunCreated,
  writeBaseline,
} from "./helpers/podman.ts";
import { containersWithLabel } from "./helpers/podman.ts";

let setupHome: string | null = null;

/** Run once before the test files. */
export async function globalSetup(): Promise<void> {
  const before = await podmanBaseline();
  writeBaseline(before);
  // The Environment image is built once here, serially; a test file run on its
  // own (without this setup) lets the daemon build it instead.
  setupHome = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-env-setup-"));
  await new PodmanRuntime({}).ensureEnvironment(setupHome);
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
  if (leftovers.length > 0) {
    throw new Error(`the test run left things behind in Podman: ${leftovers.join(", ")}`);
  }
}
