/**
 * Usage and cost on the Dashboard (ticket 13), in a real browser: the overview
 * shows a Session's estimated cost (no placeholder any more), the Session page
 * shows the Session's total and each Agent's, and the Usage page shows the
 * totals per UTC day and per Provider. The price is entered on the Providers
 * page, and editing it there leaves the recorded totals alone.
 *
 * Two Sessions on the faux Provider, each two requests, tokens scripted so the
 * costs are worked out by hand:
 *
 *   price of faux/m1:  $3 in, $15 out, $0.30 cache read, $3.75 cache write per million tokens
 *   worker:   1000 in, 100 out  = 3000 + 1500 = 4500 µUSD = $0.0045
 *   reviewer:  200 in,  10 out  =  600 +  150 =  750 µUSD = $0.00075
 *   one Session: 5250 µUSD = $0.00525, 1310 tokens, 2 requests
 *
 * The first Session runs while faux/m1 has **no price**: the Dashboard shows an
 * em dash and the word "unpriced" next to the tokens the requests did use, and
 * never a made-up number. Then the model is priced and a second Session runs
 * while the Usage page is open: the page updates live over its WebSocket, and
 * the first Session stays unpriced ($0.00525 over 2 of the 4 requests).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { chromium, type Page } from "playwright";

import { getJson, postJson, putJson, startDaemonProcess, waitFor, completeSetup } from "./helpers/daemon.ts";
import { sessionOf, waitForStatus, writeScript } from "./helpers/session.ts";

async function unlock(page: Page, url: string, token: string): Promise<void> {
  // This test is not about the first-run setup flow (ticket 17): a fresh data
  // directory would land the page on `#/setup`, so the test skips the flow the
  // way an Operator would, through POST /api/setup/complete.
  await completeSetup({ url, token });
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.getByLabel("API token").fill(token);
  await page.getByRole("button", { name: "Unlock" }).click();
  await page.getByTestId("launch-prompt").waitFor({ timeout: 60_000 });
  await page.locator('[data-testid="connection-status"][data-status="live"]').waitFor({ timeout: 60_000 });
}

test("the overview, the Session page and the Usage page show the estimated cost; a price edit on the Providers page leaves recorded totals alone", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-dashboard-usage-"));
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        {
          text: "Done.",
          usage: { input: 1000, output: 100 },
          toolCalls: [
            { name: "submit_result", arguments: { summary: "done", report: "The worker is done.", artifacts: [] } },
          ],
        },
      ],
      reviewer: [
        {
          text: "Accepted.",
          usage: { input: 200, output: 10 },
          toolCalls: [{ name: "accept_result", arguments: { feedback: "ok", verification: [] } }],
        },
      ],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(async () => {
    await daemon.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const launchFaux = async (prompt: string): Promise<string> => {
    const response = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
      prompt,
      model: "faux/m1",
      autoApproveFinal: true,
    });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    const sessionId = sessionOf(response.body).id;
    await waitForStatus(daemon, sessionId, ["completed"]);
    return sessionId;
  };

  // 1. A Session while faux/m1 has no price at all.
  const unpricedId = await launchFaux("Finish the task on an unpriced model.");
  const unpriced = sessionOf((await getJson(`${daemon.url}/api/sessions/${unpricedId}`, daemon.token)).body);
  assert.deepEqual(unpriced.usage, {
    requests: 2,
    unpricedRequests: 2,
    tokens: { input: 1200, output: 110, cacheRead: 0, cacheWrite: 0, total: 1310 },
    costMicros: 0,
  });

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await unlock(page, daemon.url, daemon.token);

  // -- the overview, unpriced ---------------------------------------------
  const unpricedRow = page.locator(`[data-testid="session"][data-session-id="${unpricedId}"]`);
  await unpricedRow.waitFor({ timeout: 60_000 });
  assert.equal((await unpricedRow.getByTestId("session-cost").textContent())?.trim(), "—");
  assert.equal((await unpricedRow.getByTestId("session-cost-note").textContent())?.trim(), "unpriced");
  assert.equal((await unpricedRow.getByTestId("session-tokens").textContent())?.trim(), "1,310 tokens");
  assert.equal((await page.getByTestId("sessions-total-cost").textContent())?.trim(), "—");

  // -- the Session page, unpriced -----------------------------------------
  await page.goto(`${daemon.url}/#/sessions/${unpricedId}`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("session-usage").waitFor({ timeout: 60_000 });
  assert.equal((await page.getByTestId("session-usage-cost").textContent())?.trim(), "—");
  assert.match((await page.getByTestId("session-usage-cost-note").textContent()) ?? "", /\(unpriced\)/);
  assert.equal((await page.getByTestId("session-usage-tokens").textContent())?.trim(), "1,310 tokens");
  assert.equal(
    (await page.locator('[data-testid="agent-usage"][data-slot="worker"]').getByTestId("agent-usage-cost").textContent())?.trim(),
    "—",
  );

  // -- the Usage page, unpriced -------------------------------------------
  await page.getByTestId("nav-usage").click();
  await page.getByTestId("usage-total").waitFor({ timeout: 60_000 });
  assert.equal((await page.getByTestId("usage-total-requests").textContent())?.trim(), "2 requests");
  assert.equal((await page.getByTestId("usage-total-cost").textContent())?.trim(), "—");
  assert.match((await page.getByTestId("usage-total-cost-note").textContent()) ?? "", /\(unpriced\)/);
  const today = new Date().toISOString().slice(0, 10);
  const day = page.locator(`[data-testid="usage-day"][data-day="${today}"]`);
  await day.waitFor({ timeout: 60_000 });
  assert.equal((await day.getByTestId("usage-day-cost").textContent())?.trim(), "— (unpriced)");
  assert.equal((await day.getByTestId("usage-day-tokens").textContent())?.trim(), "1,310 tokens");

  // 2. The Operator prices faux/m1: the Providers page lists no model for the
  // faux Provider until one is priced, so the first price goes in through the
  // API (the page edits it below).
  const priced = await putJson(`${daemon.url}/api/providers/faux/models/m1`, daemon.token, {
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  });
  assert.equal(priced.status, 200, JSON.stringify(priced.body));

  // A second Session runs while the Usage page is open in the browser: the
  // page follows its WebSocket and shows the new cost with no reload.
  const sessionId = await launchFaux("Finish the task on a priced model.");
  await waitFor(
    "the Usage page to show the first priced cost",
    async () =>
      (await page.getByTestId("usage-total-cost").textContent())?.trim() === "$0.00525" ? true : null,
    { timeoutMs: 60_000, intervalMs: 100 },
  );
  assert.equal((await page.getByTestId("usage-total-requests").textContent())?.trim(), "4 requests");
  assert.equal((await page.getByTestId("usage-total-tokens").textContent())?.trim(), "2,620 tokens");
  assert.match(
    (await page.getByTestId("usage-total-cost-note").textContent()) ?? "",
    /\(2 unpriced requests not included\)/,
    "the first Session's requests add no cost and the page says so",
  );

  // The day and the Provider roll up both Sessions: the priced one's cost, the
  // unpriced one's tokens.
  assert.equal((await day.getByTestId("usage-day-cost").textContent())?.trim(), "$0.00525 (2 unpriced requests not included)");
  assert.equal((await day.getByTestId("usage-day-tokens").textContent())?.trim(), "2,620 tokens");
  const providerRow = page.locator('[data-testid="usage-provider"][data-provider="faux"]');
  assert.match((await providerRow.getByTestId("usage-provider-cost").textContent()) ?? "", /^\$0\.00525/);
  assert.match((await providerRow.getByTestId("usage-provider-requests").textContent()) ?? "", /4 requests/);
  const sessionRow = page.locator(`[data-testid="usage-session"][data-session="${sessionId}"]`);
  assert.equal((await sessionRow.getByTestId("usage-session-cost").textContent())?.trim(), "$0.00525");
  const agentRow = page.locator(`[data-testid="usage-agent"][data-session="${sessionId}"][data-slot="worker"]`);
  assert.equal((await agentRow.getByTestId("usage-agent-cost").textContent())?.trim(), "$0.0045");
  const unpricedSessionRow = page.locator(`[data-testid="usage-session"][data-session="${unpricedId}"]`);
  assert.equal((await unpricedSessionRow.getByTestId("usage-session-cost").textContent())?.trim(), "— (unpriced)");

  // -- the overview: the priced Session's cost ----------------------------
  await page.getByTestId("nav-sessions").click();
  const row = page.locator(`[data-testid="session"][data-session-id="${sessionId}"]`);
  await row.waitFor({ timeout: 60_000 });
  assert.equal((await row.getByTestId("session-cost").textContent())?.trim(), "$0.00525");
  assert.equal((await row.getByTestId("session-tokens").textContent())?.trim(), "1,310 tokens");
  assert.equal(await row.getByTestId("session-cost-note").count(), 0, "every request of this Session was priced");
  assert.equal((await page.getByTestId("sessions-total-cost").textContent())?.trim(), "$0.00525");
  assert.equal((await page.getByTestId("sessions-total-tokens").textContent())?.trim(), "2,620 tokens");
  assert.match((await page.getByTestId("sessions-usage-total").textContent()) ?? "", /4 requests/);

  // -- the Session page: the total and each Agent's -----------------------
  await page.goto(`${daemon.url}/#/sessions/${sessionId}`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("session-usage").waitFor({ timeout: 60_000 });
  assert.equal((await page.getByTestId("session-usage-cost").textContent())?.trim(), "$0.00525");
  assert.equal((await page.getByTestId("session-usage-tokens").textContent())?.trim(), "1,310 tokens");
  assert.match((await page.getByTestId("session-usage-breakdown").textContent()) ?? "", /in 1,200 · out 110/);
  const worker = page.locator('[data-testid="agent-usage"][data-slot="worker"]');
  const reviewer = page.locator('[data-testid="agent-usage"][data-slot="reviewer"]');
  assert.equal((await worker.getByTestId("agent-usage-cost").textContent())?.trim(), "$0.0045");
  assert.match((await worker.getByTestId("agent-usage-tokens").textContent()) ?? "", /1,100 tokens · 1 request/);
  assert.equal((await reviewer.getByTestId("agent-usage-cost").textContent())?.trim(), "$0.00075");
  assert.match((await reviewer.getByTestId("agent-usage-tokens").textContent()) ?? "", /210 tokens · 1 request/);

  // -- the Providers page: edit the price there ---------------------------
  await page.getByTestId("nav-providers").click();
  const faux = page.locator('[data-testid="provider"][data-provider-id="faux"]');
  await faux.waitFor({ timeout: 60_000 });
  await faux.getByRole("button", { name: "Edit" }).click();
  const editor = page.locator('[data-testid="provider-editor"][data-provider-id="faux"]');
  await editor.waitFor({ timeout: 60_000 });
  const model = editor.locator('[data-testid="provider-model"][data-model-id="m1"]');
  await model.waitFor({ timeout: 60_000 });
  assert.match((await model.getByTestId("model-price").textContent()) ?? "", /in 3 · out 15 · cache read 0\.3/);
  await model.getByRole("button", { name: "Edit" }).click();
  assert.equal(await model.getByTestId("model-price-input").inputValue(), "3");
  await model.getByTestId("model-price-input").fill("6");
  await model.getByTestId("save-model-metadata").click();
  await waitFor("the pinned price to be shown", async () =>
    /in 6 · out 15/.test((await model.getByTestId("model-price").textContent()) ?? "") ? true : null,
  );
  const stored = (await getJson(`${daemon.url}/api/providers/faux`, daemon.token)).body as {
    models: Array<{ id: string; cost: { input: number; output: number } | null; overrides: string[] }>;
  };
  const storedModel = stored.models.find((entry) => entry.id === "m1");
  assert.equal(storedModel?.cost?.input, 6);
  assert.equal(storedModel?.cost?.output, 15);
  assert.ok(storedModel?.overrides.includes("cost"), `the price is pinned: ${JSON.stringify(storedModel?.overrides)}`);

  // The recorded totals are history: the price edit changed none of them.
  await page.getByTestId("nav-usage").click();
  await page.getByTestId("usage-total").waitFor({ timeout: 60_000 });
  assert.equal((await page.getByTestId("usage-total-cost").textContent())?.trim(), "$0.00525");
  await page.getByTestId("nav-sessions").click();
  const afterEdit = page.locator(`[data-testid="session"][data-session-id="${sessionId}"]`);
  await afterEdit.waitFor({ timeout: 60_000 });
  assert.equal((await afterEdit.getByTestId("session-cost").textContent())?.trim(), "$0.00525");
});
