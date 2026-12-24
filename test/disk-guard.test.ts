/**
 * The disk guard (ticket 14) as a unit and over a seeded data directory, with
 * a **fake free-space probe** and no Podman: the transitions, the one timer,
 * which Sessions are paused, the owner notice, the refused launch, and that a
 * recovered disk resumes nothing by itself.
 *
 * The end-to-end run of the same behaviour — real Podman Containers, scripted
 * faux turns, the Dashboard's WebSocket and its banner — is in
 * `test/disk-guard-e2e.test.ts`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { FactoryStore } from "../src/daemon/store.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { FactoryError } from "../src/errors.ts";
import { DEFAULT_DISK_GUARD_FREE_BYTES, type SessionStatus } from "../src/schema.ts";
import { Factory } from "../src/sessions/manager.ts";
import { DISK_GUARD_SETTING } from "../src/settings.ts";
import {
  DEFAULT_DISK_GUARD_INTERVAL_MS,
  DiskGuard,
  TEST_DISK_GUARD_FREE_BYTES_ENV,
  statfsProbe,
  testDiskGuardCap,
  type FreeSpaceProbe,
} from "../src/storage/disk.ts";
import { removeTestHome, startDaemonProcess, waitFor } from "./helpers/daemon.ts";
import { seedRetentionSession } from "./helpers/retention.ts";

/** A probe a test moves up and down. */
function fakeProbe(freeBytes: number, totalBytes = 1000 * 1024 ** 3): FreeSpaceProbe & { set(bytes: number): void } {
  let free = freeBytes;
  return {
    freeBytes: () => free,
    totalBytes: () => totalBytes,
    set(bytes: number): void {
      free = bytes;
    },
  };
}

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

test("statfsProbe reads the data directory's filesystem, and a missing directory is measured at its parent", () => {
  const probe = statfsProbe(os.tmpdir());
  assert.ok(probe.freeBytes() > 0, "the temp filesystem reports free space");
  assert.ok(probe.totalBytes() >= probe.freeBytes(), "and its whole size");
  assert.ok(Number.isInteger(probe.freeBytes()));
  // A directory that does not exist yet (the first start of a Factory) is
  // measured at the nearest existing parent rather than throwing.
  const missing = path.join(os.tmpdir(), "pat-a-mat-does-not-exist-yet", "deeper", "data");
  const indirect = statfsProbe(missing);
  assert.ok(indirect.freeBytes() > 0);
  assert.ok(indirect.totalBytes() >= indirect.freeBytes());
});

test("the disk guard becomes active once per crossing, clears once, and never acts twice while it stays below", () => {
  const crossings: Array<{ freeBytes: number; thresholdBytes: number }> = [];
  const clears: Array<{ freeBytes: number; thresholdBytes: number }> = [];
  let threshold = 100;
  const probe = fakeProbe(200);
  const guard = new DiskGuard({
    probe,
    thresholdBytes: () => threshold,
    onBelow: (crossing) => {
      crossings.push(crossing);
    },
    onClear: (crossing) => {
      clears.push(crossing);
    },
  });
  assert.equal(guard.active, false);
  assert.equal(guard.armed, false, "a new guard has no timer until it is armed");

  guard.check();
  assert.equal(guard.active, false, "free space above the threshold is nothing to do");
  assert.equal(guard.freeBytes, 200);
  assert.equal(crossings.length, 0);
  assert.equal(clears.length, 0);

  // Crossing below: one call, with both numbers.
  probe.set(50);
  guard.check();
  assert.equal(guard.active, true);
  assert.notEqual(guard.activatedAt, null);
  assert.deepEqual(crossings, [{ freeBytes: 50, thresholdBytes: 100 }]);
  // Staying below changes nothing, however many checks run.
  guard.check();
  guard.check();
  assert.equal(crossings.length, 1);
  assert.equal(guard.checks, 4);

  // Exactly at the threshold is not below it: the guard clears.
  probe.set(100);
  guard.check();
  assert.equal(guard.active, false, "the threshold itself is free enough");
  assert.equal(guard.activatedAt, null);
  assert.deepEqual(clears, [{ freeBytes: 100, thresholdBytes: 100 }]);
  guard.check();
  assert.equal(clears.length, 1, "clearing is reported once too");

  // A threshold of 0 can never be crossed.
  threshold = 0;
  probe.set(0);
  guard.check();
  assert.equal(guard.active, false);
  assert.equal(crossings.length, 1);

  // A probe that throws is logged and changes nothing.
  const failing = new DiskGuard({
    probe: {
      freeBytes: () => {
        throw new Error("statfs is unhappy");
      },
      totalBytes: () => 0,
    },
    thresholdBytes: () => 100,
    onBelow: () => {
      throw new Error("onBelow must not run for a probe that failed");
    },
  });
  failing.check();
  assert.equal(failing.active, false);
  guard.close();
});

test("the disk guard has one timer: arming twice never doubles the checks, and closing stops them", async () => {
  const probe = fakeProbe(1000);
  const guard = new DiskGuard({
    probe,
    thresholdBytes: () => 1,
    onBelow: () => {},
  });
  assert.equal(DEFAULT_DISK_GUARD_INTERVAL_MS, 30_000, "the production interval is half a minute");
  guard.arm(100);
  assert.equal(guard.armed, true);
  assert.equal(guard.intervalMs, 100);
  // Arming again with the same interval keeps the one loop.
  guard.arm(100);
  guard.arm(100);
  const before = guard.checks;
  await delay(520);
  const firstWindow = guard.checks - before;
  assert.ok(firstWindow >= 3 && firstWindow <= 7, `about one check per interval (got ${firstWindow} in 520 ms)`);

  // A different interval re-arms the one timer; there is still never a second.
  guard.arm(100);
  const second = guard.checks;
  await delay(520);
  const secondWindow = guard.checks - second;
  assert.ok(secondWindow >= 3 && secondWindow <= 7, `still one loop (got ${secondWindow} in 520 ms)`);

  guard.close();
  assert.equal(guard.armed, false);
  const afterClose = guard.checks;
  guard.arm(20);
  await delay(120);
  assert.equal(guard.checks, afterClose, "a closed guard never checks again, and arming it does nothing");
});

test("crossing the threshold pauses every non-terminal Session, notifies the owner and refuses new launches", async (t) => {
  const home = tempDir(t, "pat-a-mat-guard-");
  const store = new FactoryStore(path.join(home, "factory.db"));
  // A threshold the fake probe can cross: 500 bytes of free space.
  store.setSetting(DISK_GUARD_SETTING, JSON.stringify(500));
  // One Session of every kind. None of them runs: the test never recovers the
  // Factory, so every row is exactly as seeded.
  const live: Record<string, string> = {};
  for (const [name, status] of [
    ["working", "worker_working"],
    ["approval", "awaiting_final_approval"],
    ["paused", "reviewer_reviewing"],
    ["completed", "completed"],
    ["failed", "failed"],
    ["aborted", "aborted"],
  ] as Array<[string, SessionStatus]>) {
    live[name] = seedRetentionSession(home, { status, prompt: `${name} Session`, transcriptEntries: 1 }).id;
  }
  // The `paused` one is already paused before the guard ever looks.
  store.setSessionPaused(live.paused as string, true);
  assert.ok(store.getSession(live.paused as string)?.paused === true);

  const probe = fakeProbe(1000);
  const factory = new Factory({ home, store, freeSpace: probe, diskGuardIntervalMs: 25, log: () => {} });
  t.after(async () => {
    await factory.close();
    store.close();
  });
  assert.equal(factory.settings.diskGuardFreeBytes(), 500, "the stored threshold is what the guard uses");
  factory.startDiskGuard(25);
  const guard = factory.diskGuard;
  assert.equal(guard.armed, true, "the guard's one timer is running");
  assert.equal(guard.active, false, "1000 bytes free is above the threshold");
  assert.equal(guard.thresholdBytes, 500);
  const pausedNow = (id: string): boolean => store.getSession(id)?.paused === true;
  for (const [name, id] of Object.entries(live)) {
    assert.equal(pausedNow(id), name === "paused", `${name}: only the seeded pause is there before the guard acts`);
  }

  // Cross the threshold: the guard notices by itself within an interval.
  probe.set(100);
  await waitFor("the disk guard to become active", async () => (guard.active ? true : null), {
    timeoutMs: 5_000,
    intervalMs: 20,
  });
  assert.equal(guard.freeBytes, 100);

  // Every Session that is not finished is paused; the finished ones are untouched.
  assert.equal(pausedNow(live.working as string), true, "a working Session is paused");
  assert.equal(pausedNow(live.approval as string), true, "one awaiting Final approval is paused too");
  assert.equal(pausedNow(live.paused as string), true, "one already paused stays paused");
  for (const status of ["completed", "failed", "aborted"] as const) {
    assert.equal(pausedNow(live[status] as string), false, `a ${status} Session is left alone`);
  }
  assert.equal(store.getSession(live.working as string)?.status, "worker_working", "its status does not change");
  assert.equal(store.getSession(live.approval as string)?.status, "awaiting_final_approval");

  // The owner was notified: one durable notice, and the storage report says
  // the guard is active with the numbers that made it act.
  const notices = factory.notices();
  assert.equal(notices.length, 1, "exactly one notice for the one crossing");
  const notice = notices[0];
  assert.ok(notice !== undefined);
  assert.equal(notice.kind, "disk_guard");
  assert.equal(notice.sessionId, null, "a disk guard notice is about the Factory, not one Session");
  assert.equal(notice.readAt, null);
  assert.match(notice.message, /below the threshold/);
  assert.match(notice.message, /Nothing resumes on its own/);
  assert.equal(notice.title, "Free disk space is below the threshold");
  const report = await factory.storageReport();
  assert.equal(report.guard.active, true);
  assert.equal(report.guard.thresholdBytes, 500);
  assert.notEqual(report.guard.activatedAt, null);
  assert.equal(report.filesystem.freeBytes, 100, "the report reads the probe");

  // A new launch is refused, with the documented code.
  await assert.rejects(
    async () => await factory.launch({ prompt: "Start something else.", model: "faux/m1" }),
    (error: unknown) => {
      assert.ok(error instanceof FactoryError);
      assert.equal(error.status, 409);
      assert.equal(error.code, "disk_guard_active");
      return true;
    },
  );
  assert.equal(store.listSessions().length, 6, "the refused launch created no Session");

  // A settings change takes one check right away: a threshold below the free
  // space clears the guard without waiting for the interval.
  const updated = factory.settings.update({ diskGuardFreeBytes: 50 });
  assert.equal(updated.diskGuardFreeBytes, 50);
  assert.equal(guard.active, false, "the settings change re-checked at once and cleared the guard");
  assert.equal(guard.armed, true);

  // Crossing back above the threshold does not resume anything: the Sessions
  // the guard paused stay paused until the Operator resumes them.
  probe.set(1000);
  factory.settings.update({ diskGuardFreeBytes: 500 });
  assert.equal(guard.active, false);
  await delay(120);
  assert.equal(guard.active, false, "plenty of free space again");
  assert.equal(pausedNow(live.working as string), true, "still paused after the disk recovered");
  assert.equal(pausedNow(live.approval as string), true);
  assert.equal(factory.notices().length, 1, "one crossing, one notice; clearing the guard raises none");
  // And the Operator can resume: the guard is quiet again.
  const resumed = await factory.resume(live.working as string);
  assert.equal(resumed.paused, false);
  assert.equal(store.getSession(live.working as string)?.paused, false);
  // The guard is still armed — one loop — after all those settings changes.
  assert.equal(guard.armed, true);
});

test("a Factory started in this process arms one guard loop, and closing it clears the timer", async (t) => {
  const home = tempDir(t, "pat-a-mat-guard-factory-");
  const probe = fakeProbe(2 * DEFAULT_DISK_GUARD_FREE_BYTES);
  const env: NodeJS.ProcessEnv = { ...process.env, PAT_A_MAT_TOKEN: "pat_in-process-guard-token" };
  const daemon = await startDaemon({ home, port: 0, env, log: () => {}, freeSpace: probe, diskGuardIntervalMs: 40 });
  t.after(async () => {
    await daemon.close();
    removeTestHome(home);
  });
  const guard = daemon.factory.diskGuard;
  assert.equal(guard.armed, true, "starting the daemon starts the guard's one timer");
  assert.equal(guard.intervalMs, 40);
  assert.equal(guard.active, false, "the fake probe says there is plenty of room");
  // The report reads the probe and the setting, not the host's disk.
  const storage = (await (
    await fetch(`${daemon.url}/api/storage`, { headers: { Authorization: `Bearer ${daemon.token.token}` } })
  ).json()) as { filesystem: { freeBytes: number }; guard: { active: boolean; thresholdBytes: number } };
  assert.equal(storage.filesystem.freeBytes, 2 * DEFAULT_DISK_GUARD_FREE_BYTES);
  assert.equal(storage.guard.thresholdBytes, DEFAULT_DISK_GUARD_FREE_BYTES);
  assert.equal(storage.guard.active, false);

  // Toggling the threshold twice never starts a second loop.
  const put = (body: unknown): Promise<Response> =>
    fetch(`${daemon.url}/api/settings`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${daemon.token.token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  assert.equal((await put({ diskGuardFreeBytes: 0 })).status, 200);
  assert.equal((await put({ diskGuardFreeBytes: DEFAULT_DISK_GUARD_FREE_BYTES })).status, 200);
  assert.equal(guard.armed, true);
  const before = guard.checks;
  await delay(200);
  const grown = guard.checks - before;
  assert.ok(grown >= 2 && grown <= 8, `one 40 ms loop, not two (got ${grown} checks in 200 ms)`);
});

test("the test-only threshold cap lowers what the guard compares against, never the Setting itself", async (t) => {
  // The knob a test daemon sets (see `testDiskGuardCap`) exists so the suite
  // does not depend on how much free disk the host has. What it must not do:
  // change the Operator's Setting, raise the threshold, or touch a Factory
  // that was handed a fake probe.
  assert.equal(testDiskGuardCap({}), null, "no variable, no cap: production reads the Setting alone");
  assert.equal(testDiskGuardCap({ [TEST_DISK_GUARD_FREE_BYTES_ENV]: "" }), 1024 * 1024, "an empty value means 1 MiB");
  assert.equal(testDiskGuardCap({ [TEST_DISK_GUARD_FREE_BYTES_ENV]: "4096" }), 4096);
  assert.equal(testDiskGuardCap({ [TEST_DISK_GUARD_FREE_BYTES_ENV]: "nonsense" }), 1024 * 1024);

  const storage = async (daemon: { url: string; token: { token: string } }): Promise<{
    filesystem: { freeBytes: number };
    guard: { active: boolean; thresholdBytes: number };
  }> =>
    (await (
      await fetch(`${daemon.url}/api/storage`, { headers: { Authorization: `Bearer ${daemon.token.token}` } })
    ).json()) as { filesystem: { freeBytes: number }; guard: { active: boolean; thresholdBytes: number } };
  const setting = async (daemon: { url: string; token: { token: string } }): Promise<number> =>
    (
      (await (
        await fetch(`${daemon.url}/api/settings`, { headers: { Authorization: `Bearer ${daemon.token.token}` } })
      ).json()) as { diskGuardFreeBytes: number }
    ).diskGuardFreeBytes;

  // (a) A daemon with the cap set to one byte below the Setting's default: the
  // guard compares free space against the cap, the Setting says 10 GiB.
  const capped = tempDir(t, "pat-a-mat-guard-cap-");
  const capDaemon = await startDaemon({
    home: capped,
    port: 0,
    env: { ...process.env, PAT_A_MAT_TOKEN: "pat_guard-cap-token", [TEST_DISK_GUARD_FREE_BYTES_ENV]: "1048576" },
    log: () => {},
  });
  t.after(async () => {
    await capDaemon.close();
    removeTestHome(capped);
  });
  const cappedStorage = await storage(capDaemon);
  assert.equal(
    capDaemon.factory.diskGuard.thresholdBytes,
    1048576,
    "the cap is what the guard actually compares free space against",
  );
  assert.equal(cappedStorage.guard.thresholdBytes, DEFAULT_DISK_GUARD_FREE_BYTES, "the report names the Operator's Setting");
  assert.equal(await setting(capDaemon), DEFAULT_DISK_GUARD_FREE_BYTES, "and the Setting is unchanged");
  assert.equal(cappedStorage.filesystem.freeBytes > 1048576, true, "this host's temp filesystem has more than a megabyte");
  assert.equal(cappedStorage.guard.active, false, "so a daemon the cap protects is not paused by the host's disk");
  // The guard loop is still armed and still checks: the cap disables nothing.
  assert.equal(capDaemon.factory.diskGuard.armed, true);

  // (b) A cap larger than the Setting never raises the threshold.
  const raised = tempDir(t, "pat-a-mat-guard-cap-high-");
  const highDaemon = await startDaemon({
    home: raised,
    port: 0,
    env: { ...process.env, PAT_A_MAT_TOKEN: "pat_guard-cap-high-token", [TEST_DISK_GUARD_FREE_BYTES_ENV]: String(1024 ** 5) },
    log: () => {},
  });
  t.after(async () => {
    await highDaemon.close();
    removeTestHome(raised);
  });
  assert.equal(
    highDaemon.factory.diskGuard.thresholdBytes,
    DEFAULT_DISK_GUARD_FREE_BYTES,
    "the cap only ever lowers: a larger one changes nothing",
  );

  // (c) A Factory handed a fake probe keeps the Setting exactly: the test
  // controls free space, so there is nothing host-dependent to cap.
  const probed = tempDir(t, "pat-a-mat-guard-cap-probe-");
  const probe = fakeProbe(4 * DEFAULT_DISK_GUARD_FREE_BYTES);
  const probeDaemon = await startDaemon({
    home: probed,
    port: 0,
    env: { ...process.env, PAT_A_MAT_TOKEN: "pat_guard-cap-probe-token", [TEST_DISK_GUARD_FREE_BYTES_ENV]: "1048576" },
    log: () => {},
    freeSpace: probe,
    diskGuardIntervalMs: 40,
  });
  t.after(async () => {
    await probeDaemon.close();
    removeTestHome(probed);
  });
  assert.equal(
    probeDaemon.factory.diskGuard.thresholdBytes,
    DEFAULT_DISK_GUARD_FREE_BYTES,
    "a Factory with a fake probe is not capped at all",
  );
  // ...and the fake probe can still cross the threshold.
  probe.set(DEFAULT_DISK_GUARD_FREE_BYTES - 1);
  await waitFor("the guard to cross the Setting's threshold", async () => (probeDaemon.factory.diskGuard.active ? true : null), {
    timeoutMs: 10_000,
    intervalMs: 20,
  });
});

test("a daemon with the guard loop running exits promptly on SIGTERM", async (t) => {
  // A child process with the production options: the guard loop is armed with
  // its 30-second interval. SIGTERM must stop the daemon at once — a timer
  // that was left running would hold the process open until it fired.
  const daemon = await startDaemonProcess();
  t.after(() => daemon.stop());
  const started = Date.now();
  await daemon.stop();
  const tookMs = Date.now() - started;
  assert.deepEqual(daemon.exitInfo(), { code: 0, signal: null }, "it stopped cleanly on SIGTERM, not on SIGKILL");
  assert.ok(tookMs < 4_000, `stopping took ${tookMs} ms`);
});
