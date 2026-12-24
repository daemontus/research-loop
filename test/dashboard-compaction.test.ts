/**
 * The Dashboard in a real browser with a real daemon and a real Container, for
 * context compaction (ticket 26):
 *
 * - the launch form offers each Slot's compaction strategy (from
 *   `GET /api/compaction-strategies`) and its compaction model, and a launch
 *   with a per-Slot setting binds it to the Session;
 * - the agent page shows the Agent's compactions: the strategy, the token
 *   estimate before → after, the budget and the cost, and the panel updates
 *   live over the page's one WebSocket without a reload or polling.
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

import type { Compaction } from "../src/schema.ts";
import { completeSetup, getJson, putJson, startDaemonProcess, waitFor } from "./helpers/daemon.ts";
import { waitForStatus, writeScript } from "./helpers/session.ts";

const CONTEXT_WINDOW = 12_000;
const MAX_OUTPUT = 2000;
const PROMPT_BUDGET = CONTEXT_WINDOW - MAX_OUTPUT;

test("the agent page shows the Agent's compactions, and the launch form binds a Slot's compaction", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-dashboard-compaction-"));
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        { toolCalls: [{ name: "bash", arguments: { command: "seq 1 20000" } }] },
        { text: "Those are the numbers." },
        {
          toolCalls: [
            { name: "submit_result", arguments: { summary: "read the numbers", report: "The numbers are in." } },
          ],
        },
      ],
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "fine" } }] }],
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
  });
  assert.equal(pinned.status, 200);

  const page = await browser.newPage();
  await page.goto(daemon.url, { waitUntil: "domcontentloaded" });
  await page.getByLabel("API token").fill(daemon.token);
  await page.getByRole("button", { name: "Unlock" }).click();

  // The launch form offers the Slot's compaction strategy and a compaction
  // model field, under the Slot binding section.
  await page.getByTestId("nav-launch").click();
  const prompt = page.getByTestId("launch-prompt");
  await prompt.waitFor({ timeout: 60_000 });
  await prompt.fill("Read the numbers and report.");
  await page.getByTestId("launch-model").fill("faux/m1");
  const strategy = page.getByTestId("launch-slot-worker-compaction-strategy");
  await strategy.waitFor({ timeout: 60_000 });
  const offered = await strategy.locator("option").allTextContents();
  assert.ok(
    offered.some((text) => text.includes("truncation")),
    `the strategy select must offer the strategies this build registers: ${offered.join(", ")}`,
  );
  await strategy.selectOption("truncation");
  // A compaction model can be named for the Slot (truncation needs none, so it
  // is left empty here).
  await page.getByTestId("launch-slot-worker-compaction-model").waitFor({ timeout: 60_000 });
  await page.getByRole("button", { name: "Launch" }).click();

  // The one-shot Session opens its worker's agent page. The Compaction panel
  // fills in live as the Session crosses its budget.
  const panel = page.getByTestId("compactions");
  await panel.waitFor({ timeout: 60_000 });
  await page
    .locator('[data-testid="compaction"][data-strategy="truncation"][data-seq="1"]')
    .waitFor({ timeout: 60_000 });
  // A second compaction is its own row.
  await page.locator('[data-testid="compaction"][data-seq="2"]').waitFor({ timeout: 60_000 });
  assert.equal(await panel.getAttribute("data-count"), "2");

  // What the page shows is what the API reports.
  // (The launch form does not auto-approve the final result, so the Session
  // waits for Final approval — that is the end of the one-shot flow it shows.)
  const session = await waitForStatus(daemon, await page.evaluate("window.location.hash.split('/')[2]"), [
    "awaiting_final_approval",
    "completed",
    "failed",
    "aborted",
  ]);
  assert.equal(session.status, "awaiting_final_approval", `the Session failed: ${session.error ?? ""}`);
  const listed = await getJson(
    `${daemon.url}/api/sessions/${session.id}/agents/worker/compactions`,
    daemon.token,
  );
  const compactions = (listed.body as { compactions: Compaction[] }).compactions;
  assert.equal(compactions.length, 2);
  const first = compactions[0]!;
  const row = page.locator('[data-testid="compaction"][data-seq="1"]');
  const tokens = (await row.getByTestId("compaction-tokens").textContent()) ?? "";
  assert.equal(
    tokens,
    `${first.tokensBefore.toLocaleString("en-US")} → ${first.tokensAfter.toLocaleString("en-US")} tokens`,
    "the page shows the same before → after the API reports",
  );
  assert.match((await row.getByTestId("compaction-strategy").textContent()) ?? "", /truncation/);
  assert.match((await row.getByTestId("compaction-cost").textContent()) ?? "", /no cost/);
  assert.match((await row.getByTestId("compaction-budget").textContent()) ?? "", new RegExp(`budget ${PROMPT_BUDGET.toLocaleString("en-US")}`));
  assert.match((await row.getByTestId("compaction-notes").textContent()) ?? "", /newest tool output clipped/);
  assert.equal(await row.getAttribute("data-over-budget"), "false");
  await row.getByTestId("compaction-at").waitFor({ timeout: 60_000 });

  // The panel survives a reload: the rows come from the API, not the socket.
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator('[data-testid="compaction"][data-seq="2"]').waitFor({ timeout: 60_000 });
  assert.equal(await page.getByTestId("compactions").getAttribute("data-count"), "2");

  // The launch form's per-Slot compaction setting was bound to the Session.
  assert.deepEqual(
    session.bindings.map((binding) => `${binding.slot}:${binding.compaction.strategy}:${binding.compaction.model ?? "-"}`),
    ["worker:truncation:-", "reviewer:truncation:-"],
  );
  // …and the agent page of an Agent that never compacted says so.
  await page.locator('[data-testid="agent-link-reviewer"]').click();
  await waitFor(
    "the reviewer's Compaction panel to show its empty state",
    async () => {
      const count = await page.getByTestId("compactions").getAttribute("data-count");
      return count === "0" ? true : null;
    },
    { timeoutMs: 60_000, intervalMs: 100 },
  );
  await page.getByTestId("compactions-empty").waitFor({ timeout: 60_000 });
});
