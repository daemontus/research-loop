/**
 * The Dashboard in a real browser with a real daemon, for the Container
 * lifecycle (ticket 12):
 *
 * - the transcript page shows whether an Agent's Container is up, and the
 *   `container` state of the Session's Agent summary reaches the page over the
 *   one WebSocket (the badge flips from `container stopped` to
 *   `container running` when a human message's tool call starts a Container);
 * - the "Message this Agent" form sends a human message to the Agent whose
 *   transcript is open, and the Operator's message and the Agent's answer
 *   appear in the transcript;
 * - the Settings page shows the idle grace period (ten minutes by default) and
 *   saves a new one.
 *
 * The browser is Playwright's Chromium. Install it once with
 * `npx playwright install chromium`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { chromium } from "playwright";

import { DEFAULT_IDLE_GRACE_SECONDS, type Settings } from "../src/schema.ts";
import { getJson, startDaemonProcess, waitFor, completeSetup } from "./helpers/daemon.ts";
import { writeScript } from "./helpers/session.ts";

test("the Dashboard shows an Agent's Container state, sends a human message and edits the idle grace period", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-dashboard-lifecycle-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        { text: "Submitting.", toolCalls: [{ name: "submit_result", arguments: { summary: "done", report: "Done." } }] },
        // The human turn: a tool call starts the Container, then the turn ends.
        {
          text: "Writing as asked.",
          toolCalls: [{ name: "write_file", arguments: { path: "asked.txt", content: "as asked\n" } }],
        },
        { text: "Written." },
      ],
      reviewer: [
        { text: "Reading.", toolCalls: [{ name: "list_dir", arguments: { path: "." } }] },
        { text: "Accepting.", toolCalls: [{ name: "accept_result", arguments: { feedback: "fine" } }] },
      ],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());
  const browser = await chromium.launch().catch((error: unknown) => {
    throw new Error(
      `Chromium for Playwright could not start. Run \`npx playwright install chromium\` once. ${String(error)}`,
    );
  });
  t.after(() => browser.close());

  const page = await browser.newPage();
  // This test is not about the first-run setup flow (ticket 17): a fresh data
  // directory would land the page on `#/setup`, so the test skips the flow the
  // way an Operator would, through POST /api/setup/complete.
  await completeSetup(daemon);
  await page.goto(daemon.url, { waitUntil: "domcontentloaded" });
  await page.getByLabel("API token").fill(daemon.token);
  await page.getByRole("button", { name: "Unlock" }).click();

  // Launch a Session from the form; a one-shot Session opens its worker's
  // transcript straight away.
  await page.getByTestId("nav-launch").click();
  const prompt = page.getByTestId("launch-prompt");
  await prompt.waitFor({ timeout: 60_000 });
  await prompt.fill("Do the task.");
  await page.getByTestId("launch-model").fill("faux/m1");
  await page.getByRole("button", { name: "Launch" }).click();

  // The Session waits for Final approval with no Container up: the worker's
  // Container went with its Checkpoint freeze, so the badge says stopped.
  await page.getByRole("button", { name: "Give Final approval" }).waitFor({ timeout: 60_000 });
  const badge = page.getByTestId("agent-container-worker");
  await badge.waitFor({ timeout: 60_000 });
  assert.equal(await badge.getAttribute("data-container"), "stopped");
  assert.match((await badge.textContent()) ?? "", /container stopped/);

  // Send a human message from the transcript page: the Agent wakes, its tool
  // call starts a Container, and the Session's `session` event over the
  // WebSocket flips the badge to running.
  await page.getByTestId("human-message-text").fill("Please write asked.txt.");
  await page.getByTestId("send-human-message").click();
  await page
    .locator('[data-testid="transcript-entry"][data-role="user"]')
    .filter({ hasText: /Please write asked\.txt\./ })
    .first()
    .waitFor({ timeout: 60_000 });
  await page
    .locator('[data-testid="agent-container-worker"][data-container="running"]')
    .waitFor({ timeout: 60_000 });
  await page
    .locator('[data-testid="transcript-entry"][data-role="assistant"]')
    .filter({ hasText: /Written\./ })
    .first()
    .waitFor({ timeout: 60_000 });
  // The Operator's message is labelled as the Operator's.
  assert.match(
    (await page.locator('[data-testid="transcript-entry"][data-role="user"]').last().textContent()) ?? "",
    /Operator/,
  );

  // The Settings page shows the idle grace period and saves a new one.
  await page.evaluate("window.location.hash = '#/settings'");
  const grace = page.getByTestId("idle-grace-seconds");
  await grace.waitFor({ timeout: 60_000 });
  // The field renders before the settings load answers: wait for the value.
  await waitFor(
    "the idle grace period to load",
    async () => ((await grace.inputValue()) === String(DEFAULT_IDLE_GRACE_SECONDS) ? true : null),
    { timeoutMs: 60_000, intervalMs: 50 },
  );
  await grace.fill("1.5");
  await page.getByTestId("save-settings").click();
  await page.getByTestId("settings-saved").waitFor({ timeout: 60_000 });
  const stored = (await getJson(`${daemon.url}/api/settings`, daemon.token)).body as Settings;
  assert.equal(stored.idleGraceSeconds, 1.5);

  // With the short grace the idle Container stops again. Back on the overview,
  // reopening the Session's transcript shows the badge flip to stopped from the
  // live `session` event.
  await page.evaluate("window.location.hash = '#/'");
  await page.getByTestId("open-session").first().waitFor({ timeout: 60_000 });
  await page.getByTestId("open-session").first().click();
  await page
    .locator('[data-testid="agent-container-worker"][data-container="stopped"]')
    .waitFor({ timeout: 60_000 });
  assert.ok(!page.url().includes(daemon.token), "the token is never in the page URL");
});
