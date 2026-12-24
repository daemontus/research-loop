/**
 * The Dashboard in a real browser with a real daemon and real Containers: the
 * Operator launches a faux Session from the launch form (prompt and model
 * only), gives Final approval with the button, and reads the transcript.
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

test("the Dashboard launches a Session from the form, takes Final approval and shows the transcript", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-dashboard-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const scriptFile = path.join(dir, "faux-script.json");
  fs.writeFileSync(
    scriptFile,
    JSON.stringify({
      agents: {
        worker: [
          {
            text: "Writing the notes first.",
            toolCalls: [{ name: "write_file", arguments: { path: "notes.txt", content: "hello from the Dashboard\n" } }],
          },
          {
            text: "The notes are written.",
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
          { toolCalls: [{ name: "accept_result", arguments: { feedback: "notes.txt reads well", verification: ["read notes.txt"] } }] },
        ],
      },
    }),
  );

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

  // Unlock the Dashboard with the Factory's token.
  await page.getByLabel("API token").fill(daemon.token);
  await page.getByRole("button", { name: "Unlock" }).click();

  // The launch form asks for a prompt and a model, nothing else.
  await page.getByTestId("nav-launch").click();
  const prompt = page.getByTestId("launch-prompt");
  await prompt.waitFor({ timeout: 60_000 });
  assert.equal(await page.getByTestId("launch-model").count(), 1);
  await prompt.fill("Write notes.txt with a greeting.");
  await page.getByTestId("launch-model").fill("faux/m1");
  await page.getByRole("button", { name: "Launch" }).click();

  // The Session page opens; the reviewer accepts and the Session waits for
  // the Operator's Final approval.
  const approve = page.getByTestId("give-final-approval");
  await approve.waitFor({ timeout: 60_000 });
  assert.match((await page.getByTestId("session-status").first().textContent()) ?? "", /awaiting final approval/);
  assert.ok(!page.url().includes(daemon.token), "the token is never in the page URL");

  // Final approval completes the Session.
  await approve.click();
  await page
    .getByTestId("session-status")
    .filter({ hasText: /\bcompleted\b/ })
    .first()
    .waitFor({ timeout: 60_000 });
  assert.equal(await page.getByTestId("give-final-approval").count(), 0, "no approval button once completed");

  // The worker's transcript shows every message, in order.
  await page.getByTestId("agent-link-worker").click();
  const entries = page.getByTestId("transcript-entry");
  await entries.first().waitFor({ timeout: 60_000 });
  await page
    .locator('[data-testid="transcript-entry"]')
    .filter({ hasText: "wrote notes.txt (25 bytes)" })
    .first()
    .waitFor({ timeout: 60_000 });
  const transcript = await entries.allTextContents();
  const joined = transcript.join("\n");
  assert.ok(transcript.length >= 6, `the transcript holds the conversation: ${transcript.length} entries`);
  assert.match(joined, /characters of system prompt/);
  assert.match(joined, /Write notes\.txt with a greeting\./, "the task the Factory sent");
  assert.match(joined, /Writing the notes first\./);
  assert.match(joined, /write_file/);
  assert.match(joined, /wrote notes\.txt \(25 bytes\)/);
  assert.match(joined, /submit_result/);
  assert.match(joined, /Your result was submitted to the reviewer/);
  assert.ok(!page.url().includes(daemon.token), "the token is still not in the page URL");

  // Back to the overview: the Session is listed as completed.
  await page.goto(daemon.url, { waitUntil: "domcontentloaded" });
  const listed = page.getByTestId("session").first();
  await listed.waitFor({ timeout: 60_000 });
  assert.match((await listed.getByTestId("session-status").textContent()) ?? "", /completed/);
});
