/**
 * The Dashboard's Agent definitions page (ticket 18) in a real browser: the
 * bundled definitions list, one is opened, edited and saved, reset to the
 * bundled text, a custom definition is created, then selected at launch for
 * the reviewer Slot so the Session's reviewer runs with its prompt, and
 * finally deleted.
 *
 * The scripted faux turns only call control tools, so no Container starts.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { chromium } from "playwright";

import { completeSetup, getJson, postJson, startDaemonProcess, waitFor } from "./helpers/daemon.ts";
import { textOf, waitForStatus } from "./helpers/session.ts";
import type { TranscriptEntry } from "../src/schema.ts";

test("the Dashboard lists, edits, resets, creates and deletes Agent definitions, and launches bound to one", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-dashboard-agents-"));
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
    throw new Error(`Chromium for Playwright could not start. Run \`npx playwright install chromium\` once. ${String(error)}`);
  });
  t.after(() => browser.close());

  const page = await browser.newPage();
  await completeSetup(daemon);
  await page.goto(daemon.url, { waitUntil: "domcontentloaded" });
  await page.getByLabel("API token").fill(daemon.token);
  await page.getByRole("button", { name: "Unlock" }).click();
  await page.getByTestId("nav-sessions").waitFor({ timeout: 60_000 });

  // The Agent definitions page lists the five bundled definitions with their Roles.
  await page.getByTestId("nav-agents").click();
  await page.getByTestId("agents-panel").waitFor({ timeout: 60_000 });
  await page.locator('[data-testid="agent-definition"][data-definition-id="integration-worker"]').waitFor({ timeout: 60_000 });
  const rows = page.locator('[data-testid="agent-definition"]');
  assert.equal(await rows.count(), 5, "the five bundled definitions are listed");
  const roles: Record<string, string | null> = {};
  for (const id of ["worker", "reviewer", "orchestrator", "planner", "integration-worker"]) {
    roles[id] = await page
      .locator(`[data-testid="agent-definition"][data-definition-id="${id}"]`)
      .getAttribute("data-role");
  }
  assert.deepEqual(roles, {
    worker: "worker",
    reviewer: "reviewer",
    orchestrator: "orchestrator",
    planner: "planner",
    "integration-worker": "worker",
  });
  assert.equal(await page.getByTestId("agent-definition-problems").count(), 0);

  // Open the bundled reviewer: its body is the ported doctrine; it can be
  // reset (bundled) but not deleted.
  const reviewerRow = page.locator('[data-testid="agent-definition"][data-definition-id="reviewer"]');
  await reviewerRow.getByTestId("agent-definition-open").click();
  await page.getByTestId("agent-editor").waitFor({ timeout: 60_000 });
  assert.equal(await page.getByTestId("agent-name").inputValue(), "General Reviewer");
  assert.equal(await page.getByTestId("agent-role").inputValue(), "reviewer");
  const doctrine = await page.getByTestId("agent-body").inputValue();
  assert.match(doctrine, /Advisor doctrine \(ported from v1/);
  assert.match(doctrine, /Notes/);
  assert.equal(await page.getByTestId("reset-agent-definition").count(), 1);
  assert.equal(await page.getByTestId("delete-agent-definition").count(), 0, "a bundled definition cannot be deleted");

  // Edit it and save: the notice appears and the file on disk (and the API) has the edit.
  await page.getByTestId("agent-body").fill(`${doctrine}\n\nDASHBOARD_EDIT_MARKER`);
  await page.getByTestId("save-agent-definition").click();
  await waitFor("the saved notice", async () => {
    const notice = await page.getByTestId("agent-notice").textContent().catch(() => null);
    return notice !== null && notice.includes("Saved reviewer") ? true : null;
  });
  const edited = (await getJson(`${daemon.url}/api/agent-definitions/reviewer`, daemon.token)).body as { body: string };
  assert.match(edited.body, /DASHBOARD_EDIT_MARKER/);
  const onDisk = fs.readFileSync(path.join(daemon.home, "agent-definitions", "reviewer.md"), "utf8");
  assert.match(onDisk, /DASHBOARD_EDIT_MARKER/);

  // Reset restores the bundled text.
  await page.getByTestId("reset-agent-definition").click();
  await waitFor("the reset notice", async () => {
    const notice = await page.getByTestId("agent-notice").textContent().catch(() => null);
    return notice !== null && notice.includes("Reset reviewer") ? true : null;
  });
  const restored = await page.getByTestId("agent-body").inputValue();
  assert.match(restored, /Advisor doctrine \(ported from v1/);
  assert.equal(restored.includes("DASHBOARD_EDIT_MARKER"), false);

  // Create a custom definition through the page.
  await page.getByTestId("new-agent-definition").click();
  await page.getByTestId("agent-id").fill("rust-reviewer");
  await page.getByTestId("agent-name").fill("Rust Reviewer");
  await page.getByTestId("agent-role").selectOption("reviewer");
  await page.getByTestId("agent-body").fill("You are DASH_CUSTOM_REVIEWER_MARKER, a Rust reviewer.");
  await page.getByTestId("save-agent-definition").click();
  await page.locator('[data-testid="agent-definition"][data-definition-id="rust-reviewer"]').waitFor({ timeout: 60_000 });
  assert.equal(
    await page.locator('[data-testid="agent-definition"][data-definition-id="rust-reviewer"]').getAttribute("data-bundled"),
    "false",
  );

  // Launch a Session from the overview with the reviewer Slot bound to it.
  await page.getByTestId("nav-sessions").click();
  await page.getByTestId("nav-launch").click();
  await page.getByTestId("launch-prompt").waitFor({ timeout: 60_000 });
  await page.getByTestId("launch-slot-reviewer").waitFor({ timeout: 60_000 });
  // The selects offer only definitions of the Slot's Role.
  await waitFor("the reviewer definition option", async () =>
    (await page.getByTestId("launch-slot-reviewer-definition").locator('option[value="rust-reviewer"]').count()) === 1
      ? true
      : null,
  );
  const reviewerOptions = await page
    .getByTestId("launch-slot-reviewer-definition")
    .locator("option")
    .evaluateAll((options: Array<{ value: string }>) => options.map((option) => option.value));
  assert.deepEqual(reviewerOptions.sort(), ["reviewer", "rust-reviewer"], "only reviewer-Role definitions");
  const workerOptions = await page
    .getByTestId("launch-slot-worker-definition")
    .locator("option")
    .evaluateAll((options: Array<{ value: string }>) => options.map((option) => option.value));
  assert.deepEqual(workerOptions.sort(), ["integration-worker", "worker"], "only worker-Role definitions");
  assert.equal(await page.getByTestId("launch-slot-worker-definition").inputValue(), "worker", "defaults pre-select the bundled ones");
  assert.equal(await page.getByTestId("launch-slot-reviewer-definition").inputValue(), "reviewer");

  await page.getByTestId("launch-slot-reviewer-definition").selectOption("rust-reviewer");
  await page.getByTestId("launch-prompt").fill("Launch with a custom reviewer.");
  await page.getByTestId("launch-model").fill("faux/m1");
  await page.getByRole("button", { name: "Launch" }).click();

  // The Session is launched with the custom definition bound to the reviewer
  // Slot, and the reviewer's transcript carries that definition's prompt.
  const session = await waitFor("the launched Session", async () => {
    const listed = (await getJson(`${daemon.url}/api/sessions`, daemon.token)).body as {
      sessions: Array<{ id: string; prompt: string; bindings: Array<{ slot: string; definition: string }> }>;
    };
    const found = listed.sessions.find((entry) => entry.prompt === "Launch with a custom reviewer.");
    return found === undefined ? null : found;
  });
  assert.equal(
    session.bindings.find((binding) => binding.slot === "reviewer")?.definition,
    "rust-reviewer",
    "the reviewer Slot is bound to the definition chosen in the launch form",
  );
  assert.equal(session.bindings.find((binding) => binding.slot === "worker")?.definition, "worker");
  await waitForStatus(daemon, session.id, ["awaiting_final_approval"], 120_000);

  const transcript = (await getJson(
    `${daemon.url}/api/sessions/${session.id}/agents/reviewer/transcript?after=0&limit=50`,
    daemon.token,
  )).body as { entries: TranscriptEntry[] };
  const systemEntry = transcript.entries.find((entry) => entry.role === "system");
  assert.ok(systemEntry !== undefined);
  assert.match(textOf(systemEntry), /DASH_CUSTOM_REVIEWER_MARKER/);

  // The one-shot Session opened on the worker's transcript; the reviewer tab
  // shows the custom prompt too.
  await page.getByTestId("agent-link-reviewer").click();
  await waitFor("the reviewer's transcript to show the custom prompt", async () => {
    const text = await page.getByTestId("transcript-window").textContent().catch(() => null);
    return text !== null && text.includes("DASH_CUSTOM_REVIEWER_MARKER") ? true : null;
  });

  // Clean up the Session, then delete the custom definition.
  const aborted = await postJson(`${daemon.url}/api/sessions/${session.id}/abort`, daemon.token, {});
  assert.equal(aborted.status, 200, JSON.stringify(aborted.body));
  await page.getByTestId("nav-agents").click();
  await page.locator('[data-testid="agent-definition"][data-definition-id="rust-reviewer"]').getByTestId("agent-definition-open").click();
  await page.getByTestId("agent-editor").waitFor({ timeout: 60_000 });
  await page.getByTestId("delete-agent-definition").click();
  await waitFor("the deleted definition to leave the list", async () =>
    (await page.locator('[data-testid="agent-definition"][data-definition-id="rust-reviewer"]').count()) === 0 ? true : null,
  );
  const listed = (await getJson(`${daemon.url}/api/agent-definitions`, daemon.token)).body as {
    definitions: Array<{ id: string }>;
  };
  assert.equal(listed.definitions.some((definition) => definition.id === "rust-reviewer"), false);
});
