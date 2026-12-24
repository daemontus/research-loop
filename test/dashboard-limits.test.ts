/**
 * Tree limits and the token budget (ticket 22) in a real browser: the launch
 * form's **advanced options** set a Session's limits and its token budget, the
 * Session page shows the limits, the budget, the tokens used and why the
 * Session is blocked, and the raise-budget control on that page clears the
 * block so the Session carries on to completion.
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

import { getJson, startDaemonProcess, completeSetup, waitFor } from "./helpers/daemon.ts";
import { sessionOf, writeScript } from "./helpers/session.ts";

/**
 * A multi-task Session whose orchestrator submits at once, reporting 60
 * tokens: with a budget of 60 the Session is blocked before the reviewer's
 * request. The reviewer accepts as soon as it may.
 */
const SCRIPT = {
  agents: {
    orchestrator: [
      {
        text: "Submitting the result.",
        usage: { input: 40, output: 20 },
        toolCalls: [
          { name: "submit_result", arguments: { summary: "done", report: "The work is done.", artifacts: [] } },
        ],
      },
    ],
    reviewer: [
      {
        text: "Accepting.",
        // Scripted usage, as the orchestrator's is: without it the faux
        // Provider reports pi-ai's estimate for the whole prompt, which would
        // exhaust the raised budget too.
        usage: { input: 40, output: 20 },
        toolCalls: [{ name: "accept_result", arguments: { feedback: "accepted", verification: [] } }],
      },
    ],
  },
};

test("the launch form's advanced options set the limits and the budget, and the Session page raises the budget", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-dashboard-limits-"));
  const scriptFile = writeScript(dir, "faux-script.json", SCRIPT);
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

  const page = await browser.newPage();
  await completeSetup(daemon);
  await page.goto(daemon.url, { waitUntil: "domcontentloaded" });
  await page.getByLabel("API token").fill(daemon.token);
  await page.getByRole("button", { name: "Unlock" }).click();
  await page.getByTestId("nav-launch").click();
  const prompt = page.getByTestId("launch-prompt");
  await prompt.waitFor({ timeout: 60_000 });
  await prompt.fill("Run a multi-task Session with limits and a token budget.");
  await page.getByTestId("launch-model").fill("faux/m1");
  await page.getByTestId("launch-workflow").selectOption("multi-task");

  // The advanced options are a collapsed panel of the launch form, with a
  // field per limit whose placeholder is the daemon's default, an "unlimited"
  // checkbox each, and the token budget (ticket 22).
  await page.getByTestId("launch-advanced").locator("summary").click();
  assert.equal(await page.getByTestId("launch-max-depth").getAttribute("placeholder"), "6");
  assert.equal(await page.getByTestId("launch-max-active").getAttribute("placeholder"), "16");
  assert.equal(await page.getByTestId("launch-max-total").getAttribute("placeholder"), "unlimited");
  assert.equal(await page.getByTestId("launch-max-review").getAttribute("placeholder"), "unlimited");
  assert.equal(await page.getByTestId("launch-token-budget").getAttribute("placeholder"), "no budget");
  for (const id of [
    "launch-max-depth-unlimited",
    "launch-max-active-unlimited",
    "launch-max-total-unlimited",
    "launch-max-review-unlimited",
  ]) {
    assert.equal(await page.getByTestId(id).count(), 1, `${id} is in the advanced options`);
  }
  // Ticking "unlimited" disables that limit's number field.
  await page.getByTestId("launch-max-total-unlimited").check();
  assert.equal(await page.getByTestId("launch-max-total").isDisabled(), true);
  await page.getByTestId("launch-max-total-unlimited").uncheck();

  // Set a limit and a budget for this launch: depth 2, 60 tokens.
  await page.getByTestId("launch-max-depth").fill("2");
  await page.getByTestId("launch-token-budget").fill("60");
  await page.getByRole("button", { name: "Launch" }).click();

  // The Session page opens (a multi-task Session is not one of the one-shot
  // ones that skip to a transcript) and lists the limits, the budget, the
  // tokens used and why it is blocked.
  await page.getByTestId("session-limits").waitFor({ timeout: 60_000 });
  const limitOf = async (id: string): Promise<{ value: string | null; text: string }> => {
    const item = page.locator(`[data-testid="session-limit"][data-limit="${id}"]`);
    return {
      value: await item.getAttribute("data-value"),
      text: ((await item.getByTestId("session-limit-value").textContent()) ?? "").trim(),
    };
  };
  assert.deepEqual(await limitOf("maxDepth"), { value: "2", text: "2" }, "the launch's maxDepth is on the Session page");
  assert.deepEqual(await limitOf("maxConcurrentActiveAgents"), { value: "16", text: "16" });
  assert.deepEqual(await limitOf("maxTotalSpawned"), { value: "unlimited", text: "unlimited" });
  assert.deepEqual(await limitOf("maxReviewRejections"), { value: "unlimited", text: "unlimited" });
  assert.equal(await page.getByTestId("session-token-budget").getAttribute("data-budget"), "60");
  assert.match((await page.getByTestId("session-token-budget").textContent()) ?? "", /60 tokens/);

  // The budget runs out at the orchestrator's first response: the Session is
  // blocked, and the page says why.
  const blockedReason = page.getByTestId("session-blocked-reason");
  await blockedReason.waitFor({ timeout: 60_000 });
  assert.equal(await blockedReason.getAttribute("data-reason"), "token_budget");
  assert.match((await blockedReason.textContent()) ?? "", /reached its token budget/);
  await page.getByTestId("session-paused").waitFor({ timeout: 60_000 });
  assert.match((await page.getByTestId("session-paused").textContent()) ?? "", /paused by the token budget/);
  await waitFor(
    "the Session page to show the tokens used",
    async () => {
      const text = (await page.getByTestId("session-tokens-used").textContent()) ?? "";
      return /tokens used so far/.test(text) && !/^0 tokens/.test(text.trim()) ? true : null;
    },
    { timeoutMs: 60_000, intervalMs: 100 },
  );
  assert.match((await page.getByTestId("session-tokens-used").textContent()) ?? "", /tokens used so far/);

  // Raising the budget from the Session page clears the block and the Session
  // carries on: the reviewer's request goes through and it accepts.
  await page.getByTestId("raise-budget-input").fill("1000");
  await page.getByTestId("raise-budget").click();
  await waitFor(
    "the Session page to show the raised budget and the cleared block",
    async () => {
      if ((await page.getByTestId("session-token-budget").getAttribute("data-budget")) !== "1000") return null;
      return (await page.getByTestId("session-paused").count()) === 0 ? true : null;
    },
    { timeoutMs: 60_000, intervalMs: 100 },
  );
  assert.match((await page.getByTestId("session-token-budget").textContent()) ?? "", /1,000 tokens/);
  assert.equal(await blockedReason.count(), 0, "the blocked note is gone with the block");

  // The Session reaches Final approval (the launch form does not auto-approve
  // it), and the Operator's approval completes it.
  await page.getByTestId("give-final-approval").waitFor({ timeout: 60_000 });
  await page.getByTestId("give-final-approval").click();
  await page
    .getByTestId("session-status")
    .filter({ hasText: /\bcompleted\b/ })
    .first()
    .waitFor({ timeout: 60_000 });

  // The daemon's record agrees with the page.
  const response = await getJson(`${daemon.url}/api/sessions`, daemon.token);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const sessions = (response.body as { sessions: unknown[] }).sessions.map(sessionOf);
  assert.equal(sessions.length, 1);
  const session = sessions[0];
  assert.equal(session?.status, "completed");
  assert.equal(session?.limits.maxDepth, 2);
  assert.equal(session?.tokenBudget, 1000);
  assert.equal(session?.paused, false);
  assert.ok((session?.usage.tokens.total ?? 0) >= 60);
  assert.ok(!page.url().includes(daemon.token), "the token is never in the page URL");
});
