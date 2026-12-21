/**
 * Unit seam for the Container idle lifecycle (ticket 12): the one idle timer
 * of the Factory, and the grace-period Setting.
 *
 * The idle monitor is tested on its own, with a real clock and a grace period
 * of a few dozen milliseconds; the Setting is tested through the settings
 * service and through the HTTP API of a daemon that runs no Session (so no
 * Podman is involved here).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Value } from "typebox/value";

import { FactoryStore } from "../src/daemon/store.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { FactoryError } from "../src/errors.ts";
import {
  DEFAULT_DISK_GUARD_FREE_BYTES,
  DEFAULT_IDLE_GRACE_SECONDS,
  MAX_IDLE_GRACE_SECONDS,
  MIN_IDLE_GRACE_SECONDS,
  Settings as SettingsSchema,
  UpdateSettingsRequest,
  type Settings,
} from "../src/schema.ts";
import { IdleMonitor } from "../src/sessions/idle.ts";
import { DEFAULT_SMTP_SETTINGS, IDLE_GRACE_SETTING, SettingsService } from "../src/settings.ts";
import { getJson, putJson, removeTestHome, startDaemonProcess, TEST_DISK_GUARD_ENV, waitFor } from "./helpers/daemon.ts";

/** Wait until `probe` is true, or fail after `timeoutMs`. */
async function until(what: string, probe: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

test("the idle monitor stops an idle Agent once the grace has passed, with one timer for all of them", async () => {
  const stopped: string[] = [];
  const logs: string[] = [];
  const monitor = new IdleMonitor({ graceMs: () => 60, log: (line) => logs.push(line) });
  for (const slot of ["worker", "reviewer", "planner"]) {
    monitor.markIdle({
      sessionId: "ses_a",
      slot,
      stop: async () => {
        stopped.push(slot);
      },
    });
  }
  assert.equal(monitor.size, 3);
  assert.equal(monitor.armed, true, "one timer is armed for all of them");
  assert.equal(monitor.graceMs, 60);

  await until("every idle Agent to be stopped", () => stopped.length === 3);
  assert.deepEqual([...stopped].sort(), ["planner", "reviewer", "worker"]);
  assert.equal(monitor.size, 0);
  assert.equal(monitor.armed, false, "no timer is left once no Agent is idle");

  // Nothing fires a second time.
  await sleep(120);
  assert.deepEqual([...stopped].sort(), ["planner", "reviewer", "worker"]);
  assert.deepEqual(logs, []);
  monitor.close();
});

test("a repeated markIdle keeps the start of the idle spell, and clearing cancels the pending stop", async () => {
  const stopped: string[] = [];
  const monitor = new IdleMonitor({ graceMs: () => 300 });
  monitor.markIdle({ sessionId: "ses_a", slot: "worker", stop: async () => void stopped.push("worker") });
  const deadline = monitor.deadlineOf("ses_a", "worker");
  assert.ok(deadline !== null);
  await sleep(30);
  // Marking it idle again (it still is) does not extend its grace.
  monitor.markIdle({ sessionId: "ses_a", slot: "worker", stop: async () => void stopped.push("worker") });
  assert.equal(monitor.deadlineOf("ses_a", "worker"), deadline);

  // A cleared Agent never stops; the timer goes with it.
  monitor.markIdle({ sessionId: "ses_a", slot: "reviewer", stop: async () => void stopped.push("reviewer") });
  monitor.clear("ses_a", "reviewer");
  assert.equal(monitor.deadlineOf("ses_a", "reviewer"), null);
  monitor.clear("ses_a", "worker");
  assert.equal(monitor.size, 0);
  assert.equal(monitor.armed, false);

  // A short grace: this is not about the timers above, just that nothing fires.
  const quick = new IdleMonitor({ graceMs: () => 30 });
  quick.markIdle({ sessionId: "ses_b", slot: "worker", stop: async () => void stopped.push("b-worker") });
  quick.clear("ses_b");
  await sleep(80);
  assert.deepEqual(stopped, [], "cleared Agents are never stopped");
  quick.close();
});

test("an Agent that is no longer idle when the grace ends is not stopped", async () => {
  const stopped: string[] = [];
  let idle = false;
  const monitor = new IdleMonitor({ graceMs: () => 30 });
  monitor.markIdle({
    sessionId: "ses_a",
    slot: "worker",
    stop: async () => void stopped.push("worker"),
    isIdle: () => idle,
  });
  await until("the entry to be looked at again", () => monitor.size === 0);
  assert.deepEqual(stopped, [], "the second look kept the Container");
  monitor.close();

  // The same entry with `isIdle` true is stopped.
  const stoppedAgain: string[] = [];
  const monitor2 = new IdleMonitor({ graceMs: () => 30 });
  monitor2.markIdle({
    sessionId: "ses_a",
    slot: "worker",
    stop: async () => void stoppedAgain.push("worker"),
    isIdle: () => true,
  });
  await until("the idle Agent to be stopped", () => stoppedAgain.length === 1);
  assert.deepEqual(stoppedAgain, ["worker"]);
  monitor2.close();
});

test("the grace period is read when it is needed, and a reconfigure applies a shorter one to idle Agents", async () => {
  let grace = 60_000;
  const stopped: string[] = [];
  const monitor = new IdleMonitor({ graceMs: () => grace });
  monitor.markIdle({ sessionId: "ses_a", slot: "worker", stop: async () => void stopped.push("worker") });
  await sleep(50);
  assert.deepEqual(stopped, [], "60 s of grace is not over after 50 ms");
  grace = 30;
  monitor.reconfigure();
  await until("the shorter grace to apply", () => stopped.length === 1);
  assert.deepEqual(stopped, ["worker"]);
  monitor.close();
});

test("closing the monitor clears every pending stop, and a failing stop does not stop the others", async () => {
  const logs: string[] = [];
  const monitor = new IdleMonitor({ graceMs: () => 40, log: (line) => logs.push(line) });
  const stopped: string[] = [];
  monitor.markIdle({
    sessionId: "ses_a",
    slot: "worker",
    stop: async () => {
      throw new Error("podman said no");
    },
  });
  monitor.markIdle({ sessionId: "ses_a", slot: "reviewer", stop: async () => void stopped.push("reviewer") });
  await until("the reviewer to be stopped and the failure to be logged", () => {
    return stopped.length === 1 && logs.some((line) => line.includes("podman said no"));
  });
  assert.match(logs.join("\n"), /could not stop the worker Container: podman said no/);

  const quiet = new IdleMonitor({ graceMs: () => 30 });
  let fired = false;
  quiet.markIdle({
    sessionId: "ses_b",
    slot: "worker",
    stop: async () => {
      fired = true;
    },
  });
  assert.equal(quiet.armed, true);
  quiet.close();
  assert.equal(quiet.armed, false, "the timer is cleared at once");
  await sleep(80);
  assert.equal(fired, false, "a closed monitor never stops anything");
  // A markIdle after close is ignored.
  quiet.markIdle({ sessionId: "ses_b", slot: "reviewer", stop: async () => void (fired = true) });
  assert.equal(quiet.size, 0);
  monitor.close();
});

test("the idle grace Setting defaults to 10 minutes, is validated, and absent fields keep their value", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-settings-"));
  const store = new FactoryStore(path.join(dir, "factory.db"));
  try {
    let changes = 0;
    const settings = new SettingsService(store, {
      onChange: () => {
        changes += 1;
      },
    });
    assert.equal(DEFAULT_IDLE_GRACE_SECONDS, 600, "ten minutes by default");
    // The Settings shape grew again in ticket 14 (the disk guard's free-space
    // threshold, default 10 GiB) and in ticket 15 (the notification email
    // settings, with email off and nothing filled in, and no password stored).
    const defaults = {
      importRoots: [],
      idleGraceSeconds: 600,
      diskGuardFreeBytes: DEFAULT_DISK_GUARD_FREE_BYTES,
      smtp: DEFAULT_SMTP_SETTINGS,
    };
    assert.deepEqual(settings.get(), defaults);
    assert.equal(settings.idleGraceMs(), 600_000);
    assert.deepEqual(settings.update({}), defaults);
    assert.equal(changes, 0, "an empty update writes nothing");

    // A fraction is fine: tests need a fraction of a second.
    assert.deepEqual(settings.update({ idleGraceSeconds: 0.5 }), {
      importRoots: [],
      idleGraceSeconds: 0.5,
      diskGuardFreeBytes: DEFAULT_DISK_GUARD_FREE_BYTES,
      smtp: DEFAULT_SMTP_SETTINGS,
    });
    assert.equal(settings.idleGraceMs(), 500);
    assert.equal(changes, 1);
    assert.equal(store.getSetting(IDLE_GRACE_SETTING)?.value, "0.5", "stored as the JSON number of seconds");

    // The bounds: below 0.1 s or above a day is refused and nothing is stored.
    for (const bad of [
      MIN_IDLE_GRACE_SECONDS / 2,
      0,
      -5,
      MAX_IDLE_GRACE_SECONDS + 1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "600" as unknown as number,
    ]) {
      assert.throws(
        () => settings.update({ idleGraceSeconds: bad }),
        (error: unknown) => error instanceof FactoryError && error.status === 400 && error.code === "invalid_request",
        `idleGraceSeconds ${String(bad)} is refused`,
      );
      assert.equal(settings.idleGraceSeconds(), 0.5, "the refused value changed nothing");
    }
    assert.doesNotThrow(
      () => settings.update({ idleGraceSeconds: MIN_IDLE_GRACE_SECONDS }),
      "the lower bound itself is accepted",
    );
    assert.equal(settings.idleGraceSeconds(), 0.1);

    // A value stored by hand that cannot be read falls back to the default.
    store.setSetting(IDLE_GRACE_SETTING, JSON.stringify("soon"));
    assert.equal(settings.idleGraceSeconds(), DEFAULT_IDLE_GRACE_SECONDS);

    // The updates also pass the schema the API validates against.
    assert.ok(Value.Check(SettingsSchema, settings.get()));
    assert.ok(Value.Check(UpdateSettingsRequest, { idleGraceSeconds: 1 }));
    assert.ok(!Value.Check(UpdateSettingsRequest, { idleGraceSeconds: 0 }));
    assert.ok(!Value.Check(UpdateSettingsRequest, { idleGraceSeconds: "600" }));
    assert.ok(!Value.Check(UpdateSettingsRequest, { unknown: true }));
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the settings API reports and changes the idle grace period, and refuses a value below the bound", async (t) => {
  // One data directory for both daemons: the test removes it after the last stop.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-grace-api-"));
  let daemon = await startDaemonProcess({ home });
  t.after(async () => {
    await daemon.stop();
    removeTestHome(home);
  });

  const initial = await getJson(`${daemon.url}/api/settings`, daemon.token);
  assert.equal(initial.status, 200);
  const settings = initial.body as Settings;
  assert.ok(Value.Check(SettingsSchema, settings));
  assert.equal(settings.idleGraceSeconds, 600, "the default is ten minutes");
  assert.deepEqual(settings.importRoots, []);

  const changed = await putJson(`${daemon.url}/api/settings`, daemon.token, { idleGraceSeconds: 0.5 });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.equal((changed.body as Settings).idleGraceSeconds, 0.5);
  assert.deepEqual((changed.body as Settings).importRoots, [], "the Import roots kept their value");

  // The Setting is stored in SQLite, so it survives a daemon restart.
  await daemon.stop();
  daemon = await startDaemonProcess({ home });
  const reloaded = (await getJson(`${daemon.url}/api/settings`, daemon.token)).body as Settings;
  assert.equal(reloaded.idleGraceSeconds, 0.5);

  // Below the lower bound: a 400 from the schema, and nothing changes.
  const refused = await putJson(`${daemon.url}/api/settings`, daemon.token, { idleGraceSeconds: 0.05 });
  assert.equal(refused.status, 400);
  assert.equal((refused.body as { error: { code: string } }).error.code, "invalid_request");
  const zero = await putJson(`${daemon.url}/api/settings`, daemon.token, { idleGraceSeconds: 0 });
  assert.equal(zero.status, 400);
  assert.equal(((await getJson(`${daemon.url}/api/settings`, daemon.token)).body as Settings).idleGraceSeconds, 0.5);

  // An Import roots update that names no grace keeps the grace it had.
  const roots = await putJson(`${daemon.url}/api/settings`, daemon.token, { importRoots: [] });
  assert.equal(roots.status, 200);
  assert.equal((roots.body as Settings).idleGraceSeconds, 0.5);
});

test("a Factory started in this process has one idle timer, and closing it clears the timer", async (t) => {
  // No Session is launched here: this is about the Factory's idle timer alone.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-idle-factory-"));
  const env: NodeJS.ProcessEnv = { ...process.env, ...TEST_DISK_GUARD_ENV, PAT_A_MAT_TOKEN: "pat_in-process-factory-token" };
  const daemon = await startDaemon({ home, port: 0, env, log: () => {} });
  t.after(async () => {
    await daemon.close();
    removeTestHome(home);
  });
  const token = daemon.token.token;
  assert.equal(daemon.factory.idle.size, 0);
  assert.equal(daemon.factory.idle.armed, false);
  assert.equal(daemon.factory.idle.graceMs, 600_000, "the default grace is ten minutes");
  // A settings change re-plans the one timer at once.
  const changed = await putJson(`${daemon.url}/api/settings`, token, { idleGraceSeconds: 2 });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.equal(daemon.factory.idle.graceMs, 2000);
  // Wait for the HTTP change to be visible to the read-through setting too.
  await waitFor("the settings to read back", async () =>
    daemon.factory.settings.idleGraceSeconds() === 2 ? true : null,
  );
});
