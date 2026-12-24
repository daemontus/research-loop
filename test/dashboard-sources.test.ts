/**
 * The Dashboard in a real browser with a real daemon: the launch form offers
 * all four Sandbox sources and a prompt file, the Settings page saves the
 * Import roots, and a Session launched from a host path inside one of them
 * runs end to end — including the Sandbox export download.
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

import { manifestOf } from "../src/sandbox/format.ts";
import { extractTarFile } from "../src/sandbox/tar.ts";
import { startDaemonProcess, waitFor, completeSetup } from "./helpers/daemon.ts";
import { flattenedTree } from "./helpers/sandbox.ts";
import { writeScript } from "./helpers/session.ts";

test("the Dashboard launches a Session from a host path with a prompt file, and exports the Sandbox", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-dashboard-sources-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // The Import root and the project the Operator will point the launch at.
  const roots = path.join(dir, "roots");
  const project = path.join(roots, "project");
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, "seed.txt"), "hello from the host path\n");

  // A prompt file the Operator picks in the launch form.
  const promptFile = path.join(dir, "task.md");
  const promptText = "Read seed.txt and write out/result.txt with what it says.\n";
  fs.writeFileSync(promptFile, promptText);

  const script = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        { text: "Reading the seed file.", toolCalls: [{ name: "read_file", arguments: { path: "seed.txt" } }] },
        {
          text: "Writing the result.",
          toolCalls: [
            {
              name: "write_file",
              arguments: { path: "out/result.txt", content: "hello from the host path\n" },
            },
          ],
        },
        {
          text: "Submitting.",
          toolCalls: [
            {
              name: "submit_result",
              arguments: {
                summary: "wrote out/result.txt",
                report: "Wrote out/result.txt from seed.txt.",
                artifacts: ["out/result.txt"],
              },
            },
          ],
        },
      ],
      reviewer: [
        { toolCalls: [{ name: "read_file", arguments: { path: "out/result.txt" } }] },
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "out/result.txt is right", verification: [] } }] },
      ],
    },
  });

  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: script } });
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

  await page.getByTestId("nav-launch").click();
  const prompt = page.getByTestId("launch-prompt");
  await prompt.waitFor({ timeout: 60_000 });

  // All four Sandbox sources are offered, each with its own fields.
  const source = page.getByTestId("launch-source");
  assert.deepEqual(
    await source
      .locator("option")
      .evaluateAll((options) => options.map((option) => (option as unknown as { value: string }).value)),
    ["empty", "clone", "host-path", "archive"],
  );
  assert.equal(await page.getByTestId("launch-clone-url").count(), 0);
  await source.selectOption("clone");
  assert.equal(await page.getByTestId("launch-clone-url").count(), 1);
  assert.equal(await page.getByTestId("launch-clone-branch").count(), 1);
  await source.selectOption("archive");
  assert.equal(await page.getByTestId("launch-archive").count(), 1);
  await source.selectOption("host-path");
  assert.equal(await page.getByTestId("launch-host-path").count(), 1);
  await source.selectOption("empty");
  assert.equal(await page.getByTestId("launch-host-path").count(), 0);

  // The Settings page saves the Import roots.
  await page.getByTestId("nav-settings").click();
  const importRoots = page.getByTestId("import-roots");
  await importRoots.waitFor({ timeout: 60_000 });
  assert.equal(await importRoots.inputValue(), "", "no Import root is configured yet");
  await importRoots.fill(`${roots}\n`);
  await page.getByTestId("save-settings").click();
  await page.getByTestId("settings-saved").waitFor({ timeout: 60_000 });
  assert.match((await page.getByTestId("import-roots-count").textContent()) ?? "", /1 Import root configured/);

  // A root that is not there is refused with a message, and nothing is stored.
  await importRoots.fill(path.join(dir, "not-there"));
  await page.getByTestId("save-settings").click();
  await page.getByTestId("settings-error").waitFor({ timeout: 60_000 });
  assert.match((await page.getByTestId("settings-error").textContent()) ?? "", /does not exist/);
  await importRoots.fill(roots);
  await page.getByTestId("save-settings").click();
  await page.getByTestId("settings-saved").waitFor({ timeout: 60_000 });

  // Back to the launch form: a host-path source, and the prompt from a file.
  await page.getByTestId("nav-sessions").click();
  await page.getByTestId("nav-launch").click();
  await prompt.waitFor({ timeout: 60_000 });
  await page.getByTestId("launch-source").selectOption("host-path");
  await page.getByTestId("launch-host-path").fill(project);
  await page.getByTestId("launch-prompt-file").setInputFiles(promptFile);
  await waitFor(
    "the prompt file to fill the prompt field",
    async () => ((await prompt.inputValue()) === promptText ? true : null),
    { timeoutMs: 60_000 },
  );
  assert.equal(await prompt.inputValue(), promptText, "the prompt file filled the prompt field");
  assert.match((await page.getByTestId("launch-prompt-file-name").textContent()) ?? "", /task\.md/);
  await page.getByTestId("launch-model").fill("faux/m1");
  await page.getByRole("button", { name: "Launch" }).click();

  // The Session page opens; the reviewer accepts and the Session waits for Final approval.
  const approve = page.getByTestId("give-final-approval");
  await approve.waitFor({ timeout: 90_000 });
  const sessionId = /#\/sessions\/([^/]+)/.exec(page.url())?.[1];
  assert.ok(sessionId !== undefined && sessionId !== "", `the Session page is open: ${page.url()}`);
  assert.ok(!page.url().includes(daemon.token), "the token is never in the page URL");

  // The worker read the imported host file inside its Container.
  await page.getByTestId("agent-link-worker").click();
  await page
    .locator('[data-testid="transcript-entry"]')
    .filter({ hasText: "hello from the host path" })
    .first()
    .waitFor({ timeout: 60_000 });
  await page
    .locator('[data-testid="transcript-entry"]')
    .filter({ hasText: "Read seed.txt and write out/result.txt with what it says." })
    .first()
    .waitFor({ timeout: 60_000 });

  // Final approval completes the Session, then the Sandbox is exported.
  await page.goto(`${daemon.url}/#/sessions/${sessionId}`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("give-final-approval").waitFor({ timeout: 60_000 });
  await page.getByTestId("give-final-approval").click();
  await page
    .getByTestId("session-status")
    .filter({ hasText: /\bcompleted\b/ })
    .first()
    .waitFor({ timeout: 60_000 });
  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 60_000 }),
    page.getByTestId("export-session").click(),
  ]);
  assert.equal(download.suggestedFilename(), `pat-a-mat-${sessionId}.tar`);
  const downloaded = await download.path();
  assert.ok(downloaded !== null && downloaded !== "", "the export was downloaded");
  const extracted = path.join(dir, "exported");
  extractTarFile(downloaded as string, extracted);
  assert.deepEqual(
    manifestOf(extracted),
    manifestOf(flattenedTree(daemon.home, sessionId)),
    "the download is the Session's Sandbox content",
  );
  assert.equal(fs.readFileSync(path.join(extracted, "seed.txt"), "utf8"), "hello from the host path\n");
  assert.equal(fs.readFileSync(path.join(extracted, "out", "result.txt"), "utf8"), "hello from the host path\n");
});
