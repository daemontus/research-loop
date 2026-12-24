/**
 * The Dashboard in a real browser with a real daemon: the Pause, Resume and
 * Abort buttons on the Session page render for the state the Session is in,
 * and each one takes effect end to end.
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

import { startDaemonProcess, completeSetup } from "./helpers/daemon.ts";
import { writeScript } from "./helpers/session.ts";

test("the Dashboard pauses, resumes and aborts a Session from its buttons", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-dashboard-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        {
          text: "Starting with a slow command.",
          toolCalls: [{ name: "bash", arguments: { command: "sleep 2; echo notes > /sandbox/notes.txt" } }],
        },
        {
          text: "Submitting.",
          toolCalls: [
            {
              name: "submit_result",
              arguments: { summary: "wrote notes.txt", report: "Wrote notes.txt in /sandbox.", artifacts: ["notes.txt"] },
            },
          ],
        },
      ],
      reviewer: [
        { toolCalls: [{ name: "read_file", arguments: { path: "notes.txt" } }] },
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "notes.txt is right", verification: [] } }] },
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

  // Launch a Session from the form; the Session page opens.
  await page.getByTestId("nav-launch").click();
  const prompt = page.getByTestId("launch-prompt");
  await prompt.waitFor({ timeout: 60_000 });
  await prompt.fill("Write notes.txt with a greeting.");
  await page.getByTestId("launch-model").fill("faux/m1");
  await page.getByRole("button", { name: "Launch" }).click();

  // A running Session offers Pause and Abort, and no Resume.
  const pause = page.getByTestId("pause-session");
  await pause.waitFor({ timeout: 60_000 });
  assert.equal(await page.getByTestId("abort-session").count(), 1, "Abort is offered while the Session runs");
  assert.equal(await page.getByTestId("resume-session").count(), 0, "Resume is not offered before a pause");
  assert.equal(await page.getByTestId("session-paused").count(), 0);

  // Pause: the badge appears, Resume replaces Pause, Abort stays.
  await pause.click();
  await page.getByTestId("session-paused").waitFor({ timeout: 60_000 });
  assert.match((await page.getByTestId("session-paused").textContent()) ?? "", /paused/);
  await page.getByTestId("resume-session").waitFor({ timeout: 60_000 });
  assert.equal(await page.getByTestId("pause-session").count(), 0, "Pause is gone while the Session is paused");
  assert.equal(await page.getByTestId("abort-session").count(), 1, "a paused Session can still be aborted");

  // Resume: Pause comes back and the paused badge goes.
  await page.getByTestId("resume-session").click();
  await page.getByTestId("pause-session").waitFor({ timeout: 60_000 });
  assert.equal(await page.getByTestId("session-paused").count(), 0);

  // Pause again, then abort it while paused: the Session ends in `aborted`.
  await page.getByTestId("pause-session").click();
  await page.getByTestId("resume-session").waitFor({ timeout: 60_000 });
  await page.getByTestId("abort-session").click();
  await page
    .getByTestId("session-status")
    .filter({ hasText: /\baborted\b/ })
    .first()
    .waitFor({ timeout: 60_000 });
  assert.equal(await page.getByTestId("pause-session").count(), 0, "no Pause once the Session is over");
  assert.equal(await page.getByTestId("resume-session").count(), 0, "no Resume once the Session is over");
  assert.equal(await page.getByTestId("abort-session").count(), 0, "no Abort once the Session is over");
  assert.equal(await page.getByTestId("give-final-approval").count(), 0, "no Final approval for an aborted Session");

  // Back to the overview: the Session is listed as aborted.
  await page.goto(daemon.url, { waitUntil: "domcontentloaded" });
  const listed = page.getByTestId("session").first();
  await listed.waitFor({ timeout: 60_000 });
  assert.match((await listed.getByTestId("session-status").textContent()) ?? "", /aborted/);
  assert.ok(!page.url().includes(daemon.token), "the token is never in the page URL");
});
