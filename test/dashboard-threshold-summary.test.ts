/**
 * The Dashboard in a real browser for the `threshold-summary` Compaction
 * strategy (ticket 27):
 *
 * - the launch form renders the strategy's option inputs from
 *   `GET /api/compaction-strategies` (X = `thresholdPercent`, N =
 *   `oldestPercent`), with the defaults and bounds as hints, and sends the
 *   values the Operator typed;
 * - the Session record carries the resolved options per Slot;
 * - the agent page's Compaction panel shows the compaction with strategy
 *   `threshold-summary`, the compaction model, the token estimates and the
 *   cost;
 * - the Session page lists each Slot's resolved compaction, options included.
 *
 * No Container starts: the scripted worker turns only call control tools.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { chromium } from "playwright";

import type { Compaction } from "../src/schema.ts";
import { completeSetup, getJson, putJson, startDaemonProcess } from "./helpers/daemon.ts";
import { THIRD_REQUEST_OVER, measureOpening, windowAbove } from "./helpers/opening-size.ts";
import { waitForStatus, writeScript } from "./helpers/session.ts";

/** The window the third worker request does not fit, whatever length the prompts are. */
const { contextWindow: CONTEXT_WINDOW, maxTokens: MAX_OUTPUT, promptBudget: PROMPT_BUDGET } = windowAbove(
  await measureOpening(),
  THIRD_REQUEST_OVER,
);

test("the launch form takes threshold-summary's X and N, and the Session and agent pages show the resolved options and the compaction", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-dashboard-threshold-"));
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        { text: "Draft. " + "x".repeat(8000), usage: { input: 100, output: 20 } },
        { text: "Almost. " + "y".repeat(4000), usage: { input: 110, output: 20 } },
        {
          toolCalls: [{ name: "submit_result", arguments: { summary: "done", report: "The work is done." } }],
          usage: { input: 120, output: 30 },
        },
      ],
      reviewer: [
        { toolCalls: [{ name: "accept_result", arguments: { feedback: "fine" } }], usage: { input: 90, output: 10 } },
      ],
      "worker:compaction": [
        { text: "COMPACTION-NOTE-ONE the worker drafted the report", usage: { input: 400, output: 50 } },
      ],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(async () => {
    await daemon.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const browser = await chromium.launch().catch((error: unknown) => {
    throw new Error(
      `Chromium for Playwright could not start. Run \`npx playwright install chromium\` once. ${String(error)}`,
    );
  });
  t.after(() => browser.close());
  await completeSetup(daemon);
  // The window that makes this Session cross its compaction threshold.
  const pinned = await putJson(`${daemon.url}/api/providers/faux/models/m1`, daemon.token, {
    contextWindow: CONTEXT_WINDOW,
    maxTokens: MAX_OUTPUT,
    cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
  });
  assert.equal(pinned.status, 200);

  const page = await browser.newPage();
  await page.goto(daemon.url, { waitUntil: "domcontentloaded" });
  await page.getByLabel("API token").fill(daemon.token);
  await page.getByRole("button", { name: "Unlock" }).click();

  await page.getByTestId("nav-launch").click();
  const prompt = page.getByTestId("launch-prompt");
  await prompt.waitFor({ timeout: 60_000 });
  await prompt.fill("Read the numbers and report.");
  await page.getByTestId("launch-model").fill("faux/m1");
  const strategy = page.getByTestId("launch-slot-worker-compaction-strategy");
  await strategy.waitFor({ timeout: 60_000 });
  const offered = await strategy.locator("option").allTextContents();
  assert.ok(
    offered.some((text) => text.includes("threshold-summary") && text.includes("needs a compaction model")),
    `the strategy select must offer threshold-summary: ${offered.join(", ")}`,
  );
  // Before a strategy with options is chosen there are no option inputs.
  assert.equal(await page.getByTestId("launch-slot-worker-compaction-option-thresholdPercent").count(), 0);
  await strategy.selectOption("threshold-summary");
  // The option inputs are rendered from the strategy's option specs, with the
  // defaults and bounds in the placeholder and the description beside them.
  const xInput = page.getByTestId("launch-slot-worker-compaction-option-thresholdPercent");
  const nInput = page.getByTestId("launch-slot-worker-compaction-option-oldestPercent");
  await xInput.waitFor({ timeout: 60_000 });
  await nInput.waitFor({ timeout: 60_000 });
  assert.equal(await xInput.getAttribute("placeholder"), "80 (default, 1–99)");
  assert.equal(await nInput.getAttribute("placeholder"), "50 (default, 1–99)");
  assert.equal(await xInput.getAttribute("min"), "1");
  assert.equal(await xInput.getAttribute("max"), "99");
  assert.match((await xInput.inputValue()), /^$/, "empty means the strategy's default");
  await page.getByTestId("launch-slot-worker-compaction-model").fill("faux/m1");
  await xInput.fill("70");
  await nInput.fill("25");
  await page.getByRole("button", { name: "Launch" }).click();

  // The one-shot Session opens its worker's agent page. The Compaction panel
  // fills in live as the Session crosses its budget.
  const panel = page.getByTestId("compactions");
  await panel.waitFor({ timeout: 60_000 });
  const row = page.locator('[data-testid="compaction"][data-strategy="threshold-summary"][data-seq="1"]');
  await row.waitFor({ timeout: 60_000 });
  assert.equal(await panel.getAttribute("data-count"), "1");
  assert.equal(await row.getAttribute("data-over-budget"), "false");
  assert.equal((await row.getByTestId("compaction-strategy").textContent()) ?? "", "threshold-summary");
  assert.equal((await row.getByTestId("compaction-model").textContent()) ?? "", "faux/m1");
  assert.match((await row.getByTestId("compaction-notes").textContent()) ?? "", /summarised the oldest 25% of the history/);
  assert.match((await row.getByTestId("compaction-cost").textContent()) ?? "", /\$0\.0005 \(500 micro-USD\)/);

  // What the page shows is what the API reports; the Session sits at Final
  // approval (the launch form does not auto-approve it).
  const sessionId = await page.evaluate("window.location.hash.split('/')[2]");
  const session = await waitForStatus(daemon, String(sessionId), [
    "awaiting_final_approval",
    "completed",
    "failed",
    "aborted",
  ]);
  assert.equal(session.status, "awaiting_final_approval", `the Session failed: ${session.error ?? ""}`);
  const listed = await getJson(`${daemon.url}/api/sessions/${session.id}/agents/worker/compactions`, daemon.token);
  const compactions = (listed.body as { compactions: Compaction[] }).compactions;
  assert.equal(compactions.length, 1);
  const stored = compactions[0]!;
  assert.equal(stored.strategy, "threshold-summary");
  assert.equal(stored.compactionModel, "faux/m1");
  assert.equal(stored.budget, PROMPT_BUDGET);
  assert.ok(stored.tokensAfter <= stored.budget);
  assert.equal(stored.costMicros, 500);
  assert.equal(
    (await row.getByTestId("compaction-tokens").textContent()) ?? "",
    `${stored.tokensBefore.toLocaleString("en-US")} → ${stored.tokensAfter.toLocaleString("en-US")} tokens`,
    "the page shows the same before → after the API reports",
  );

  // The launch form's X and N were bound to the Slot and persisted as the
  // effective options.
  assert.deepEqual(session.bindings.map((binding) => binding.compaction), [
    { strategy: "threshold-summary", model: "faux/m1", options: { thresholdPercent: 70, oldestPercent: 25 } },
    { strategy: "truncation", model: null, options: {} },
  ]);

  // The Session page (a deep link; a one-shot normally opens its transcript)
  // lists each Slot's resolved compaction, its options included.
  await page.evaluate(`window.location.hash = "#/sessions/${session.id}"`);
  const slots = page.getByTestId("session-slots");
  await slots.waitFor({ timeout: 60_000 });
  assert.equal(await slots.getAttribute("data-count"), "2");
  const worker = page.locator('[data-testid="session-slot"][data-slot="worker"]');
  const workerCompaction = worker.getByTestId("session-slot-compaction");
  assert.equal(await workerCompaction.getAttribute("data-strategy"), "threshold-summary");
  assert.equal(await workerCompaction.getAttribute("data-model"), "faux/m1");
  assert.match((await workerCompaction.textContent()) ?? "", /threshold-summary \(faux\/m1\)/);
  assert.equal(
    (await worker.getByTestId("session-slot-compaction-options").textContent()) ?? "",
    "oldestPercent 25, thresholdPercent 70",
  );
  const reviewer = page.locator('[data-testid="session-slot"][data-slot="reviewer"]');
  assert.equal(await reviewer.getByTestId("session-slot-compaction").getAttribute("data-strategy"), "truncation");
  assert.equal(await reviewer.getByTestId("session-slot-compaction-options").count(), 0, "truncation has no options");
});

test("options left empty resolve to the strategy's defaults, and the form refuses values outside the declared bounds", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-dashboard-threshold-api-"));
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [{ toolCalls: [{ name: "submit_result", arguments: { summary: "done", report: "Done." } }] }],
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "ok" } }] }],
      "worker:compaction": [{ text: "unused", usage: { input: 400, output: 50 } }],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(async () => {
    await daemon.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await completeSetup(daemon);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(daemon.url, { waitUntil: "domcontentloaded" });
  await page.getByLabel("API token").fill(daemon.token);
  await page.getByRole("button", { name: "Unlock" }).click();
  await page.getByTestId("nav-launch").click();
  const prompt = page.getByTestId("launch-prompt");
  await prompt.waitFor({ timeout: 60_000 });
  await prompt.fill("Do the task.");
  await page.getByTestId("launch-model").fill("faux/m1");
  const strategy = page.getByTestId("launch-slot-worker-compaction-strategy");
  await strategy.waitFor({ timeout: 60_000 });
  await strategy.selectOption("threshold-summary");
  await page.getByTestId("launch-slot-worker-compaction-model").fill("faux/m1");
  // X and N left empty: the daemon resolves the strategy's defaults.
  await page.getByRole("button", { name: "Launch" }).click();
  const sessionId = await page.waitForFunction("window.location.hash.includes('/sessions/')").then(() =>
    page.evaluate("window.location.hash.split('/')[2]"),
  );
  const session = await waitForStatus(daemon, String(sessionId), [
    "awaiting_final_approval",
    "completed",
    "failed",
    "aborted",
  ]);
  assert.equal(session.status, "awaiting_final_approval", `the Session failed: ${session.error ?? ""}`);
  assert.deepEqual(session.bindings.map((binding) => binding.compaction), [
    { strategy: "threshold-summary", model: "faux/m1", options: { thresholdPercent: 80, oldestPercent: 50 } },
    { strategy: "truncation", model: null, options: {} },
  ]);

  // The option inputs carry the specs' bounds (min/max from the API), so the
  // browser refuses an out-of-range value before any request is made; the
  // daemon's own 400 invalid_compaction_option is tested over HTTP elsewhere.
  await page.goto(daemon.url, { waitUntil: "domcontentloaded" });
  await page.getByTestId("nav-launch").click();
  await page.getByTestId("launch-prompt").waitFor({ timeout: 60_000 });
  await page.getByTestId("launch-slot-worker-compaction-strategy").selectOption("threshold-summary");
  const xInput = page.getByTestId("launch-slot-worker-compaction-option-thresholdPercent");
  await xInput.waitFor({ timeout: 60_000 });
  await xInput.fill("250");
  assert.equal(
    await page.evaluate(
      `document.querySelector('[data-testid="launch-slot-worker-compaction-option-thresholdPercent"]').checkValidity()`,
    ),
    false,
    "250 is outside the option's declared 1-99 range",
  );
});
