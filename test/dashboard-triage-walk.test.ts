/**
 * The Dashboard in a real browser for the `triage-walk` Compaction strategy
 * (ticket 28):
 *
 * - the launch form offers `triage-walk` (from `GET /api/compaction-strategies`)
 *   and renders its `windowSize` option input from the strategy's option spec
 *   (default and bounds as hints, `min`/`max` from the spec), and sends the
 *   value the Operator typed;
 * - the Session record carries the resolved `windowSize` option for the Slot;
 * - the agent page's Compaction panel shows the `triage-walk` row with the
 *   compaction model, the token estimates, the summed cost of its window calls
 *   and its notes;
 * - the Session page lists the Slot's resolved compaction, options included.
 *
 * No Container starts: the scripted worker turns only call control tools for
 * the submission; the long drafts are plain assistant text.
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

function scriptFile(dir: string): string {
  return writeScript(dir, "faux-script.json", {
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
      // Two window calls (windowSize 2 over the four interactions of the third request).
      "worker:compaction": [
        {
          text: JSON.stringify({
            decisions: [
              { id: "i0", decision: "summarize", summary: "TRIAGE-NOTE-ONE the worker drafted the report" },
              { id: "i1", decision: "drop" },
            ],
          }),
          usage: { input: 400, output: 50 },
        },
        {
          text: JSON.stringify({
            decisions: [
              { id: "i2", decision: "keep" },
              { id: "i3", decision: "keep" },
            ],
          }),
          usage: { input: 400, output: 50 },
        },
      ],
    },
  });
}

test("the launch form takes triage-walk's windowSize, and the agent and Session pages show the compaction and its options", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-dashboard-triage-"));
  const script = scriptFile(dir);
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: script } });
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
    offered.some((text) => text.includes("triage-walk") && text.includes("needs a compaction model")),
    `the strategy select must offer triage-walk: ${offered.join(", ")}`,
  );
  // Before a strategy with options is chosen there are no option inputs.
  assert.equal(await page.getByTestId("launch-slot-worker-compaction-option-windowSize").count(), 0);
  await strategy.selectOption("triage-walk");
  // The windowSize input is rendered from the strategy's option spec, with the
  // default and bounds in the placeholder and the spec's min/max.
  const windowInput = page.getByTestId("launch-slot-worker-compaction-option-windowSize");
  await windowInput.waitFor({ timeout: 60_000 });
  assert.equal(await windowInput.getAttribute("placeholder"), "20 (default, 1–200)");
  assert.equal(await windowInput.getAttribute("min"), "1");
  assert.equal(await windowInput.getAttribute("max"), "200");
  assert.match((await windowInput.inputValue()), /^$/, "empty means the strategy's default");
  await page.getByTestId("launch-slot-worker-compaction-model").fill("faux/m1");
  await windowInput.fill("2");
  await page.getByRole("button", { name: "Launch" }).click();

  // The one-shot Session opens its worker's agent page. The Compaction panel
  // fills in live as the Session crosses its budget.
  const panel = page.getByTestId("compactions");
  await panel.waitFor({ timeout: 60_000 });
  const row = page.locator('[data-testid="compaction"][data-strategy="triage-walk"][data-seq="1"]');
  await row.waitFor({ timeout: 60_000 });
  assert.equal(await panel.getAttribute("data-count"), "1");
  assert.equal(await row.getAttribute("data-over-budget"), "false");
  assert.equal((await row.getByTestId("compaction-strategy").textContent()) ?? "", "triage-walk");
  assert.equal((await row.getByTestId("compaction-model").textContent()) ?? "", "faux/m1");
  assert.match(
    (await row.getByTestId("compaction-notes").textContent()) ?? "",
    /triaged 4 interactions in 2 windows with 2 compaction-model calls: kept 2, kept-output 0, summarised 1, dropped 1/,
  );
  // Two window calls at 400 input + 50 output tokens, 1/2 micro-USD: cost is summed (2 × 500).
  assert.match((await row.getByTestId("compaction-cost").textContent()) ?? "", /\$0\.001 \(1000 micro-USD\)/);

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
  assert.equal(stored.strategy, "triage-walk");
  assert.equal(stored.compactionModel, "faux/m1");
  assert.equal(stored.budget, PROMPT_BUDGET);
  assert.ok(stored.tokensBefore > PROMPT_BUDGET);
  assert.ok(stored.tokensAfter <= stored.budget);
  assert.equal(stored.costMicros, 1000);
  assert.equal(stored.usageKey, `aux:compaction:${session.id}:worker:1`);
  assert.equal(
    (await row.getByTestId("compaction-tokens").textContent()) ?? "",
    `${stored.tokensBefore.toLocaleString("en-US")} → ${stored.tokensAfter.toLocaleString("en-US")} tokens`,
    "the page shows the same before → after the API reports",
  );

  // The launch form's windowSize was bound to the Slot and persisted as the
  // effective option.
  assert.deepEqual(session.bindings.map((binding) => binding.compaction), [
    { strategy: "triage-walk", model: "faux/m1", options: { windowSize: 2 } },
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
  assert.equal(await workerCompaction.getAttribute("data-strategy"), "triage-walk");
  assert.equal(await workerCompaction.getAttribute("data-model"), "faux/m1");
  assert.match((await workerCompaction.textContent()) ?? "", /triage-walk \(faux\/m1\)/);
  assert.equal(
    (await worker.getByTestId("session-slot-compaction-options").textContent()) ?? "",
    "windowSize 2",
  );
  const reviewer = page.locator('[data-testid="session-slot"][data-slot="reviewer"]');
  assert.equal(await reviewer.getByTestId("session-slot-compaction").getAttribute("data-strategy"), "truncation");
});

test("an empty windowSize resolves to the default 20, and the input refuses values outside its bounds", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-dashboard-triage-api-"));
  const script = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [{ toolCalls: [{ name: "submit_result", arguments: { summary: "done", report: "Done." } }] }],
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "ok" } }] }],
      // Never called: the short Session never crosses its budget.
      "worker:compaction": [
        { text: "unused", usage: { input: 400, output: 50 } },
        { text: "unused", usage: { input: 400, output: 50 } },
      ],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: script } });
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
  await strategy.selectOption("triage-walk");
  await page.getByTestId("launch-slot-worker-compaction-model").fill("faux/m1");
  // windowSize left empty: the daemon resolves the strategy's default.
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
    { strategy: "triage-walk", model: "faux/m1", options: { windowSize: 20 } },
    { strategy: "truncation", model: null, options: {} },
  ]);

  // The input carries the spec's bounds, so the browser refuses an
  // out-of-range value before any request is made; the daemon's own 400
  // invalid_compaction_option is tested over HTTP elsewhere.
  await page.goto(daemon.url, { waitUntil: "domcontentloaded" });
  await page.getByTestId("nav-launch").click();
  await page.getByTestId("launch-prompt").waitFor({ timeout: 60_000 });
  await page.getByTestId("launch-slot-worker-compaction-strategy").selectOption("triage-walk");
  const windowInput = page.getByTestId("launch-slot-worker-compaction-option-windowSize");
  await windowInput.waitFor({ timeout: 60_000 });
  await windowInput.fill("250");
  assert.equal(
    await page.evaluate(
      `document.querySelector('[data-testid="launch-slot-worker-compaction-option-windowSize"]').checkValidity()`,
    ),
    false,
    "250 is outside the option's declared 1-200 range",
  );
});
