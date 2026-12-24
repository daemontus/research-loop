/**
 * The Dashboard's Secrets page in a real browser, against a real daemon: the
 * Operator stores a Secret, sees the warning that an Agent granted it can read
 * it, replaces the value, grants it at launch, sees the grant on the Session —
 * and **the value never appears in the page**, before or after saving, because
 * the value fields are write-only and cleared the moment they are stored.
 *
 * The browser is Playwright's Chromium. The Session's scripted turns make no
 * tool call that would run a command, so nothing here needs Podman to execute.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { chromium } from "playwright";

import { getJson, startDaemonProcess, waitFor, completeSetup } from "./helpers/daemon.ts";

const VALUE = "sk-live-BROWSER-SECRET-0123456789";
const ROTATED = "sk-live-ROTATED-9876543210";

test("the Dashboard stores a Secret without ever showing its value, warns before granting it, and launches with a grant", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-dashboard-secrets-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const scriptFile = path.join(dir, "faux-script.json");
  fs.writeFileSync(
    scriptFile,
    JSON.stringify({
      agents: {
        worker: [{ toolCalls: [{ name: "submit_result", arguments: { summary: "done", report: "Done." } }] }],
        reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "fine" } }] }],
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
  await page.getByLabel("API token").fill(daemon.token);
  await page.getByRole("button", { name: "Unlock" }).click();
  await page.getByTestId("nav-sessions").waitFor({ timeout: 60_000 });

  // With no Secret stored there is nothing to grant, and no grant warning.
  await page.getByTestId("nav-launch").click();
  await page.getByTestId("launch-secrets-empty").waitFor({ timeout: 60_000 });
  assert.equal(await page.getByTestId("launch-secrets-empty").count(), 1, "the launch form says there are no Secrets");
  assert.equal(await page.getByTestId("launch-secrets-warning").count(), 0, "and shows no grant warning yet");

  // The Secrets page: its own warning, and the new-Secret form.
  await page.getByTestId("nav-secrets").click();
  await page.getByTestId("new-secret-name").waitFor({ timeout: 60_000 });
  assert.match(
    (await page.getByTestId("secrets-warning").textContent()) ?? "",
    /Agent granted a Secret can read its value/,
    "the Secrets page says plainly that a granted Agent can read the value",
  );

  // Store a Secret.
  await page.getByTestId("new-secret-name").fill("OPENALEX_KEY");
  await page.getByTestId("new-secret-value").fill(VALUE);
  await page.getByTestId("create-secret").click();
  const row = page.locator('[data-testid="secret"][data-secret-name="OPENALEX_KEY"]');
  await row.waitFor({ timeout: 60_000 });
  assert.match((await row.getByTestId("secret-variable").textContent()) ?? "", /OPENALEX_KEY/, "the variable it is injected as is named");
  assert.equal(
    await page.getByTestId("new-secret-value").inputValue(),
    "",
    "the write-only field is cleared the moment the value is stored",
  );
  assert.equal((await page.content()).includes(VALUE), false, "the value is nowhere in the page after saving");
  assert.match((await page.getByTestId("secrets-notice").textContent()) ?? "", /Stored OPENALEX_KEY/);
  assert.equal(
    fs.readFileSync(path.join(daemon.home, "secrets.json"), "utf8").includes(VALUE),
    true,
    "the value really was stored, in the owner-only secrets file",
  );

  // Replace the value: the field is write-only, and the old value never shows.
  await row.getByTestId("secret-replace-value").fill(ROTATED);
  await row.getByTestId("save-secret-value").click();
  await waitFor("the replaced value to be stored", async () => {
    const body = (await getJson(`${daemon.url}/api/secrets/OPENALEX_KEY`, daemon.token)).body as { updatedAt: string };
    return body.updatedAt === null ? null : true;
  });
  await waitFor("the write-only replacement field to clear", async () =>
    (await row.getByTestId("secret-replace-value").inputValue()) === "" ? true : null,
  );
  assert.equal((await page.content()).includes(ROTATED), false, "the new value is nowhere in the page either");
  assert.equal((await page.content()).includes(VALUE), false, "nor the old one");
  const secretsFile = fs.readFileSync(path.join(daemon.home, "secrets.json"), "utf8");
  assert.equal(secretsFile.includes(ROTATED), true, "the new value replaced the old one in the secrets file");
  assert.equal(secretsFile.includes(VALUE), false, "and the old one is gone");

  // The launch form now offers the Secret to grant, with a prominent warning.
  await page.getByTestId("nav-sessions").click();
  await page.getByTestId("nav-launch").click();
  const warning = page.getByTestId("launch-secrets-warning");
  await warning.waitFor({ timeout: 60_000 });
  assert.match(
    (await warning.textContent()) ?? "",
    /Agents can read every Secret you grant/,
    "the launch form warns before anything is granted",
  );
  assert.match((await warning.textContent()) ?? "", /rotate and cap/);
  const box = page.locator('[data-testid="launch-secret"][data-secret-name="OPENALEX_KEY"]');
  assert.equal(await box.count(), 1, "the stored Secret can be granted");
  assert.equal(await page.getByTestId("launch-secrets-empty").count(), 0);

  // Launch with the grant.
  await box.check();
  await page.getByTestId("launch-prompt").fill("Use the granted Secret.");
  await page.getByTestId("launch-model").fill("faux/m1");
  await page.getByRole("button", { name: "Launch" }).click();

  // The Session page lists the grant by name — and no value anywhere.
  const granted = page.locator('[data-testid="session-secret"][data-secret-name="OPENALEX_KEY"]');
  await granted.waitFor({ timeout: 60_000 });
  assert.equal((await page.content()).includes(ROTATED), false, "the Session page holds no value");
  assert.equal((await page.content()).includes(VALUE), false, "the Session page holds no value");
  const sessions = (await getJson(`${daemon.url}/api/sessions`, daemon.token)).body as {
    sessions: Array<{ id: string; secrets: string[] }>;
  };
  assert.deepEqual(sessions.sessions[0]?.secrets, ["OPENALEX_KEY"], "the launch sent the grant and the Session kept it");

  // Deleting the Secret takes the warning away again and leaves no value behind.
  await page.getByTestId("nav-secrets").click();
  const doomed = page.locator('[data-testid="secret"][data-secret-name="OPENALEX_KEY"]');
  await doomed.waitFor({ timeout: 60_000 });
  await doomed.getByTestId("delete-secret").click();
  await waitFor("the Secret to be gone from the page", async () =>
    (await page.locator('[data-testid="secret"][data-secret-name="OPENALEX_KEY"]').count()) === 0 ? true : null,
  );
  assert.deepEqual((await getJson(`${daemon.url}/api/secrets`, daemon.token)).body, { secrets: [] });
  assert.equal(fs.readFileSync(path.join(daemon.home, "secrets.json"), "utf8").includes(ROTATED), false);
  assert.equal((await page.content()).includes(ROTATED), false);
  await page.getByTestId("nav-sessions").click();
  await page.getByTestId("nav-launch").click();
  await page.getByTestId("launch-secrets-empty").waitFor({ timeout: 60_000 });
  assert.equal(await page.getByTestId("launch-secrets-warning").count(), 0, "no Secret, nothing to warn about");
});
