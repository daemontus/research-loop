/**
 * The Dashboard's Environments page in a real browser: the Operator creates an
 * Environment, presses Build and watches the log stream in, edits its
 * description, and launches a Session in it from the launch form.
 *
 * The browser is Playwright's Chromium.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { chromium } from "playwright";

import { getJson, startDaemonProcess, waitFor, completeSetup } from "./helpers/daemon.ts";
import { writeScript } from "./helpers/session.ts";

const DESCRIPTION = "Browser-made Environment: has /usr/bin/awk and writes build output to /sandbox/target.";

test("the Dashboard creates, builds and edits an Environment and launches a Session in it", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-dashboard-env-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const script = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        { text: "Writing the note.", toolCalls: [{ name: "write_file", arguments: { path: "notes.txt", content: "from the browser\n" } }] },
        { toolCalls: [{ name: "submit_result", arguments: { summary: "wrote notes.txt", report: "Wrote notes.txt." } }] },
      ],
      reviewer: [
        { toolCalls: [{ name: "read_file", arguments: { path: "notes.txt" } }] },
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "good", verification: [] } }] },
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
  await page.getByTestId("nav-sessions").waitFor({ timeout: 60_000 });

  // The launch form offers the built-in default Environment to begin with.
  await page.getByTestId("nav-launch").click();
  const launchEnvironment = page.getByTestId("launch-environment");
  await waitFor("the Environment choice to be filled", async () =>
    (await launchEnvironment.locator("option").count()) >= 1 ? true : null,
  );
  assert.equal(await launchEnvironment.inputValue(), "default", "a launch starts in the default Environment");

  // Go to the Environments page: the built-in default is listed and is open in
  // the editor, without a Delete button.
  await page.getByTestId("nav-environments").click();
  const defaultRow = page.locator('[data-testid="environment"][data-environment-id="default"]');
  await defaultRow.waitFor({ timeout: 60_000 });
  assert.equal(await page.getByTestId("delete-environment").count(), 0, "the built-in default cannot be deleted");

  // Create an Environment from a minimal Dockerfile.
  await page.getByTestId("new-environment").click();
  await page.getByTestId("environment-id").fill("browser");
  await page.getByTestId("environment-name").fill("Browser");
  // Unique for this run: an image left by an earlier run of the test would be reused, not built.
  await page
    .getByTestId("environment-dockerfile")
    .fill(`FROM debian:stable-slim\nRUN echo browser > /etc/pat-a-mat-environment\nLABEL test-run="${Date.now()}"\n`);
  await page.getByTestId("environment-description").fill(DESCRIPTION);
  await page.getByTestId("environment-cache-paths").fill("/sandbox/target\n");
  await page.getByTestId("save-environment").click();
  await page.locator('[data-testid="environment"][data-environment-id="browser"]').waitFor({ timeout: 60_000 });

  const created = await getJson(`${daemon.url}/api/environments/browser`, daemon.token);
  assert.equal(created.status, 200);
  const record = created.body as { description: string; cachePaths: string[]; nestedPodman: boolean; built: boolean };
  assert.equal(record.description, DESCRIPTION);
  assert.deepEqual(record.cachePaths, ["/sandbox/target"]);
  assert.equal(record.nestedPodman, false);
  assert.equal(record.built, false);

  // Build it: the log streams into the page and the Environment ends up built.
  await page.getByTestId("build-environment").click();
  await page.getByTestId("environment-build-log").waitFor({ timeout: 60_000 });
  await waitFor(
    "the build log to say the image was built",
    async () => {
      const text = (await page.getByTestId("environment-build-log").textContent()) ?? "";
      return /\[pat-a-mat\] built /.test(text) ? true : null;
    },
    { timeoutMs: 120_000 },
  );
  const logText = (await page.getByTestId("environment-build-log").textContent()) ?? "";
  assert.match(logText, /Successfully tagged/, "the podman build output is streamed into the page");
  await waitFor("the Environment to show as built", async () => {
    const status = (await page.getByTestId("environment-status").textContent()) ?? "";
    return /^Built from the current Dockerfile/.test(status) ? true : null;
  });
  assert.match((await page.getByTestId("environment-image").textContent()) ?? "", /localhost\/pat-a-mat\/env:/);

  // Edit the description and save it.
  await page.getByTestId("environment-description").fill(`${DESCRIPTION} Edited in the browser.`);
  await page.getByTestId("environment-limit-memoryMb").fill("2048");
  await page.getByTestId("environment-limit-cpus").fill("1.5");
  await page.getByTestId("save-environment").click();
  await page.getByTestId("environment-notice").waitFor({ timeout: 60_000 });
  const edited = (await getJson(`${daemon.url}/api/environments/browser`, daemon.token)).body as {
    description: string;
    built: boolean;
    limits: unknown;
  };
  assert.deepEqual(edited.limits, { memoryMb: 2048, cpus: 1.5, pids: null });
  assert.equal(edited.description, `${DESCRIPTION} Edited in the browser.`);
  assert.equal(edited.built, true, "editing the description does not need a rebuild");

  // Back to the launch form: the new Environment is offered and is chosen.
  await page.getByTestId("nav-sessions").click();
  await page.getByTestId("nav-launch").click();
  const prompt = page.getByTestId("launch-prompt");
  await prompt.waitFor({ timeout: 60_000 });
  await waitFor("the new Environment in the launch form", async () =>
    (await page.locator('[data-testid="launch-environment"] option[value="browser"]').count()) === 1 ? true : null,
  );
  await page.getByTestId("launch-environment").selectOption("browser");
  await prompt.fill("Write notes.txt.");
  await page.getByTestId("launch-model").fill("faux/m1");
  await page.getByRole("button", { name: "Launch" }).click();

  // The Session page opens and the Session completes in the new Environment.
  const approve = page.getByTestId("give-final-approval");
  await approve.waitFor({ timeout: 90_000 });
  const sessionId = /#\/sessions\/([^/]+)/.exec(page.url())?.[1];
  assert.ok(sessionId !== undefined && sessionId !== "", `the Session page is open: ${page.url()}`);
  const session = (await getJson(`${daemon.url}/api/sessions/${sessionId}`, daemon.token)).body as {
    environment: string;
    image: string | null;
  };
  assert.equal(session.environment, "browser", "the Session ran in the Environment the Operator chose");
  assert.match(session.image ?? "", /^localhost\/pat-a-mat\/env:/);

  // The worker's system prompt carried the Environment's description.
  const transcript = await getJson(
    `${daemon.url}/api/sessions/${sessionId}/agents/worker/transcript?limit=1`,
    daemon.token,
  );
  const first = (transcript.body as { entries: Array<{ message: { content: unknown } }> }).entries[0];
  const promptText = JSON.stringify(first?.message.content ?? "");
  assert.ok(promptText.includes("Edited in the browser."), "the description is in the Agent's system prompt");

  // Give Final approval so the Session is over: an Environment a running
  // Session uses cannot be deleted.
  await approve.click();
  await waitFor("the Session to complete", async () => {
    const status = (await page.getByTestId("session-status").textContent()) ?? "";
    return /completed/i.test(status) ? true : null;
  });

  // Deleting an Environment from the page removes it from the list.
  await page.getByTestId("nav-environments").click();
  const row = page.locator('[data-testid="environment"][data-environment-id="browser"]');
  await row.waitFor({ timeout: 60_000 });
  await row.locator("button").click();
  await page.getByTestId("delete-environment").waitFor({ timeout: 60_000 });
  await page.getByTestId("delete-environment").click();
  await waitFor("the Environment to be gone from the page", async () =>
    (await page.locator('[data-testid="environment"][data-environment-id="browser"]').count()) === 0 ? true : null,
  );
  assert.equal((await getJson(`${daemon.url}/api/environments/browser`, daemon.token)).status, 404);
});
