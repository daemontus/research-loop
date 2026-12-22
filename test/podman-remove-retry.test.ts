/**
 * `PodmanContainer.remove` retries a failed `podman rm` once (R3).
 *
 * Under a stalled host `podman rm -f -t 0` can fail (or time out) without
 * removing the Container: a full run at load 23 saw the worker's Container
 * still listed while the Agent already reported it stopped. The removal is
 * retried once, and a failure that persists is logged. This test drives the
 * real `PodmanRuntime` against a fake `podman` binary (PAT_A_MAT_PODMAN) — no
 * Podman, no Container, no network.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { PodmanRuntime } from "../src/container/podman.ts";
import type { ContainerSpec } from "../src/container/types.ts";

function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-rm-retry-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A fake podman: `run` succeeds; the first `rm` fails, every later `rm` succeeds (or all fail). */
function fakePodman(dir: string): { binary: string; log: string; mark: string } {
  const binary = path.join(dir, "podman");
  const log = path.join(dir, "invocations.log");
  const mark = path.join(dir, "rm-failed-once");
  fs.writeFileSync(
    binary,
    [
      "#!/bin/sh",
      'if [ "$1" = "--log-level=error" ]; then shift; fi',
      `echo "$*" >> "${log}"`,
      'case "$1" in',
      "  run) exit 0 ;;",
      `  rm) if [ "$MODE" = "always" ] || [ ! -f "${mark}" ]; then touch "${mark}"; echo "podman rm failed under load" >&2; exit 1; fi; exit 0 ;;`,
      "  *) exit 0 ;;",
      "esac",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  return { binary, log, mark };
}

function spec(dir: string): ContainerSpec {
  return {
    sessionId: "ses_1",
    slot: "worker",
    image: "fake/image:1",
    sandbox: { host: path.join(dir, "sandbox"), readOnly: false },
    scratch: { host: path.join(dir, "scratch") },
  };
}

test("a failed podman rm is retried once and a persistent failure is logged", async (t) => {
  const dir = tempDir(t);
  const { binary, log } = fakePodman(dir);
  const logs: string[] = [];
  const runtime = new PodmanRuntime({
    env: { ...process.env, PAT_A_MAT_PODMAN: binary, MODE: "once" },
    log: (line) => logs.push(line),
  });

  // The first removal fails once and succeeds on the retry.
  const first = runtime.create(spec(dir));
  await first.ensureStarted();
  await first.remove();
  const afterFirst = fs.readFileSync(log, "utf8").trim().split("\n");
  assert.equal(
    afterFirst.filter((line) => line.startsWith("rm ")).length,
    2,
    `the failed removal was tried once more: ${JSON.stringify(afterFirst)}`,
  );
  assert.ok(
    logs.some((line) => /removal failed .*trying again/.test(line)),
    `the first failure is logged: ${JSON.stringify(logs)}`,
  );

  // A removal that succeeds is not retried.
  const second = runtime.create(spec(dir));
  await second.ensureStarted();
  await second.remove();
  const afterSecond = fs.readFileSync(log, "utf8").trim().split("\n");
  assert.equal(afterSecond.filter((line) => line.startsWith("rm ")).length, 3, "one podman rm for a clean removal");

  // A removal that fails every time is tried twice and reported, and remove()
  // still resolves (the caller must not hang on a broken Podman).
  const brokenDir = path.join(dir, "broken");
  fs.mkdirSync(brokenDir);
  const broken = fakePodman(brokenDir);
  const brokenLogs: string[] = [];
  const brokenRuntime = new PodmanRuntime({
    env: { ...process.env, PAT_A_MAT_PODMAN: broken.binary, MODE: "always" },
    log: (line) => brokenLogs.push(line),
  });
  const brokenContainer = brokenRuntime.create(spec(brokenDir));
  await brokenContainer.ensureStarted();
  await brokenContainer.remove();
  const invocations = fs.readFileSync(broken.log, "utf8").trim().split("\n");
  assert.equal(invocations.filter((line) => line.startsWith("rm ")).length, 2, "two attempts, no endless loop");
  assert.ok(
    brokenLogs.some((line) => /could not remove it: podman rm failed under load/.test(line)),
    `the persistent failure is logged: ${JSON.stringify(brokenLogs)}`,
  );
});
