/**
 * What the Dashboard says when something went wrong: a failed one-shot Session
 * explains itself on the overview, in the needs-you inbox and on its
 * transcript page (the page it opens on), and Settings can try the mail
 * settings and says what was not delivered.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { chromium } from "playwright";

import { resolvePaths } from "../src/daemon/paths.ts";
import { FactoryStore } from "../src/daemon/store.ts";
import { completeSetup, removeTestHome, startDaemonProcess, waitFor } from "./helpers/daemon.ts";
import { seedCompletedSession } from "./helpers/seed.ts";

const ERROR = "\nthe clone failed: repository not found\nfatal: could not read from remote";

test("a failed Session says why on every page, and Settings tries the mail settings", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-dashboard-outcome-"));
  const seeded = seedCompletedSession(home, {
    prompt: "Clone it.",
    transcripts: [{ slot: "worker", role: "worker", count: 3 }],
  });
  const store = new FactoryStore(resolvePaths(home).database);
  store.setSessionStatus(seeded.id, "failed", ERROR);
  store.createNotification({
    kind: "session_failed",
    title: "Session failed: Clone it.",
    message: "The Session failed.",
    sessionId: seeded.id,
    dedupeKey: `session_failed:${seeded.id}`,
    recipients: ["owner@example.com"],
    emailStatus: "failed",
    emailError: "535 bad credentials",
  });
  store.close();

  const daemon = await startDaemonProcess({ home, env: { PAT_A_MAT_MAIL_TRANSPORT: "none" } });
  t.after(async () => {
    await daemon.stop();
    removeTestHome(home);
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await completeSetup(daemon);
  await page.goto(daemon.url, { waitUntil: "domcontentloaded" });
  await page.getByLabel("API token").fill(daemon.token);
  await page.getByRole("button", { name: "Unlock" }).click();

  // The overview shows the first line of the error that says something.
  const line = page.getByTestId("session-row-error");
  await line.waitFor({ timeout: 60_000 });
  assert.equal(((await line.textContent()) ?? "").trim(), "the clone failed: repository not found");

  // A one-shot Session opens on its transcript page: the whole error is there.
  await page.getByTestId("open-session").click();
  const outcome = page.getByTestId("session-error");
  await outcome.waitFor({ timeout: 60_000 });
  assert.match((await outcome.textContent()) ?? "", /could not read from remote/);

  // The inbox holds it until it is dismissed.
  await page.getByTestId("inbox-badge").click();
  const item = page.locator('[data-testid="inbox-item"][data-kind="session_failed"]');
  await item.waitFor({ timeout: 60_000 });
  await item.getByTestId("inbox-dismiss").click();
  await waitFor("the item to leave the inbox", async () => ((await item.count()) === 0 ? true : null));
  assert.equal(await page.getByTestId("inbox-badge").getAttribute("data-count"), "0");

  // Settings: what was not delivered, and a test email that says what is missing.
  await page.getByTestId("nav-settings").click();
  const undelivered = page.getByTestId("undelivered-item");
  await undelivered.waitFor({ timeout: 60_000 });
  assert.match((await undelivered.textContent()) ?? "", /535 bad credentials/);
  await page.getByTestId("send-test-email").click();
  const result = page.getByTestId("test-email-result");
  await result.waitFor({ timeout: 60_000 });
  assert.equal(await result.getAttribute("data-status"), "skipped");
  assert.match((await result.textContent()) ?? "", /email address is not configured/);
});
