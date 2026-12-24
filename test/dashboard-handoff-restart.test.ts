/**
 * The Dashboard in a real browser for the `handoff-restart` Compaction
 * strategy (ticket 29):
 *
 * - the launch form offers `handoff-restart` (from `GET /api/compaction-strategies`)
 *   and does **not** mark it as needing a compaction model of its own — its
 *   note is written with the Agent's own model unless the Slot names one;
 * - the launched Session carries the resolved binding;
 * - the agent page's Compaction panel shows the `handoff-restart` row with the
 *   token estimates, the note's cost and the strategy's own notes line;
 * - the agent page's transcript shows the three entries a handoff inserts, with their
 *   purposes — the note, the Session state and the instruction to continue —
 *   after the history they replaced (which is still there).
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
const { contextWindow: CONTEXT_WINDOW, maxTokens: MAX_OUTPUT } = windowAbove(
  await measureOpening(),
  THIRD_REQUEST_OVER,
);
const NOTE = "HANDOFF-NOTE the draft is done; call submit_result next";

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
      // The note writer: the Agent's own model, under the Slot's compaction key.
      "worker:compaction": [{ text: NOTE, usage: { input: 500, output: 100 } }],
    },
  });
}

test("the launch form offers handoff-restart, and the agent page shows its compaction row and the handoff note", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-dashboard-handoff-"));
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
  // The window that makes this Session cross its compaction threshold, and the
  // price that gives the note's call a cost.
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
    offered.includes("handoff-restart"),
    `the strategy select must offer handoff-restart without a compaction-model warning: ${offered.join(", ")}`,
  );
  assert.equal(
    offered.some((text) => text.includes("handoff-restart (needs a compaction model)")),
    false,
    "handoff-restart needs no compaction model of its own: the Agent's own model writes the note",
  );
  await strategy.selectOption("handoff-restart");
  // It declares no options, so no option input appears for it.
  assert.equal(await page.getByTestId("launch-slot-worker-compaction-option-windowSize").count(), 0);
  await page.getByRole("button", { name: "Launch" }).click();

  // The one-shot Session opens its worker's agent page. The Compaction panel
  // fills in live as the Session crosses its budget.
  const panel = page.getByTestId("compactions");
  await panel.waitFor({ timeout: 60_000 });
  const row = page.locator('[data-testid="compaction"][data-strategy="handoff-restart"][data-seq="1"]');
  await row.waitFor({ timeout: 60_000 });
  assert.equal(await panel.getAttribute("data-count"), "1");
  assert.equal(await row.getAttribute("data-over-budget"), "false");
  assert.equal((await row.getByTestId("compaction-strategy").textContent()) ?? "", "handoff-restart");
  assert.equal(
    await row.getByTestId("compaction-model").count(),
    0,
    "the Slot named no compaction model, so the row shows none: the notes line says which model wrote the note",
  );
  assert.match(
    (await row.getByTestId("compaction-notes").textContent()) ?? "",
    new RegExp(`wrote a handoff note \\(${NOTE.length} characters\\) with faux/m1 and restarted in a fresh context`),
  );
  // One note-writing call at 500 input + 100 output tokens, 1/2 micro-USD.
  assert.match((await row.getByTestId("compaction-cost").textContent()) ?? "", /\$0\.0007/);

  // The Session sits at Final approval (the launch form does not auto-approve
  // it), and what the page shows is what the API reports.
  const sessionId = await page.evaluate("window.location.hash.split('/')[2]");
  const session = await waitForStatus(daemon, String(sessionId), [
    "awaiting_final_approval",
    "completed",
    "failed",
    "aborted",
  ]);
  assert.equal(session.status, "awaiting_final_approval", `the Session failed: ${session.error ?? ""}`);
  assert.deepEqual(
    session.bindings.map((binding) => binding.compaction),
    [
      { strategy: "handoff-restart", model: null, options: {} },
      { strategy: "truncation", model: null, options: {} },
    ],
    "the launch form's handoff-restart binding was persisted with no compaction model",
  );
  const listed = await getJson(`${daemon.url}/api/sessions/${session.id}/agents/worker/compactions`, daemon.token);
  const stored = (listed.body as { compactions: Compaction[] }).compactions[0]!;
  assert.equal(stored.strategy, "handoff-restart");
  assert.equal(stored.compactionModel, null);
  assert.equal(stored.costMicros, 700);
  assert.equal(stored.usageKey, `aux:compaction:${session.id}:worker:1`);
  assert.equal(
    (await row.getByTestId("compaction-tokens").textContent()) ?? "",
    `${stored.tokensBefore.toLocaleString("en-US")} → ${stored.tokensAfter.toLocaleString("en-US")} tokens`,
    "the page shows the same before → after the API reports",
  );

  // The agent page's transcript shows the handoff's three messages beside the
  // history they replaced: the note, the Session state and the instruction to
  // continue, each with its purpose.
  await page.locator('[data-testid="transcript-entry"]').first().waitFor({ timeout: 60_000 });
  const texts = await page.locator('[data-testid="transcript-entry"]').allTextContents();
  assert.equal(
    texts.some((text) => text.includes("[handoff note: written by the Agent before the restart]") && text.includes(NOTE)),
    true,
    "the agent page shows the handoff note entry",
  );
  assert.equal(
    texts.some((text) => text.includes("[session state: reported by the Factory at the handoff]")),
    true,
    "and the Session state entry",
  );
  assert.equal(
    texts.some((text) => text.includes("Continue the task from the handoff note and the session state above.")),
    true,
    "and the instruction to continue",
  );
  assert.equal(
    texts.some((text) => text.includes("· handoff-note")),
    true,
    "the entry's purpose is shown beside it",
  );
  assert.equal(
    texts.some((text) => text.startsWith("Draft. ") || text.includes("Draft. xxxx")),
    true,
    "the history the handoff replaced is still in the transcript",
  );
});
