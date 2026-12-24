/**
 * The Dashboard in a real browser, for `wait` (ticket 25): an Agent that is
 * waiting on the event bus shows as **waiting** on its Session page — the
 * status badge and the active-Agents line — and the page updates live, without
 * a reload and without polling, when the Operator's message wakes it.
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

import { completeSetup, postJson, startDaemonProcess, waitFor } from "./helpers/daemon.ts";
import { waitForStatus, writeScript } from "./helpers/session.ts";

test("an Agent that is waiting shows as waiting on the Session page, and wakes live", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-dashboard-waiting-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        { toolCalls: [{ name: "wait", arguments: { for: ["human_message"] } }] },
        {
          text: "The Operator wrote.",
          toolCalls: [{ name: "submit_result", arguments: { summary: "woke", report: "Woke on the Operator's message." } }],
        },
      ],
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "accepted" } }] }],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());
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

  // Launch a one-shot Session from the form: it opens the worker's transcript.
  await page.getByTestId("nav-launch").click();
  const prompt = page.getByTestId("launch-prompt");
  await prompt.waitFor({ timeout: 60_000 });
  await prompt.fill("Wait for a message from the Operator, then submit.");
  await page.getByTestId("launch-model").fill("faux/m1");
  await page.getByRole("button", { name: "Launch" }).click();
  const transcriptWindow = page.getByTestId("transcript-window");
  await transcriptWindow.waitFor({ timeout: 60_000 });
  const hash = String(await page.evaluate("window.location.hash"));
  const match = /#\/sessions\/([^/]+)/.exec(hash);
  assert.ok(match !== null, `the page is on the Session's transcript: ${hash}`);
  const sessionId = match[1] as string;

  // The Session page of that Session: the task tree carries the Agent's status
  // badge, and it says the worker is waiting.
  await page.goto(`${daemon.url}/#/sessions/${sessionId}`, { waitUntil: "domcontentloaded" });
  const badge = page.getByTestId("agent-status-worker");
  await waitFor("the worker's badge to say waiting", async () => {
    const text = (await badge.textContent().catch(() => null)) ?? null;
    return text !== null && text.trim() === "waiting" ? true : null;
  }, { timeoutMs: 60_000, intervalMs: 100 });
  assert.equal(((await badge.textContent()) ?? "").trim(), "waiting");
  assert.match((await badge.getAttribute("class")) ?? "", /status-waiting/, "the badge has its own waiting style");
  // The overview names the waiting Agent in the Session's Active Agents: a
  // waiting Agent is not "none" — it is waiting.
  await page.goto(`${daemon.url}/#/`, { waitUntil: "domcontentloaded" });
  const active = page.locator(`[data-testid="session"][data-session-id="${sessionId}"] [data-testid="session-active-agents"]`);
  await waitFor("the Active Agents line to name the waiting Agent", async () => {
    const text = (await active.textContent().catch(() => null)) ?? "";
    return /worker \(waiting\)/.test(text) ? true : null;
  }, { timeoutMs: 60_000, intervalMs: 100 });
  await page.goto(`${daemon.url}/#/sessions/${sessionId}`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("agent-status-worker").waitFor({ timeout: 60_000 });

  // The Operator's message wakes it: the badge and the line change live, with
  // no reload — the page follows the Session's events.
  const sent = await postJson(`${daemon.url}/api/sessions/${sessionId}/agents/worker/messages`, daemon.token, {
    text: "Please carry on.",
  });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  await waitFor("the badge to stop saying waiting", async () => {
    const text = (await badge.textContent().catch(() => null)) ?? "";
    return text.trim() !== "waiting" ? true : null;
  }, { timeoutMs: 60_000, intervalMs: 100 });

  // The launch form does not auto-approve the Final approval: the worker
  // submitted and the reviewer accepted, so the Session waits for the Operator.
  const waiting = await waitForStatus(daemon, sessionId, ["completed", "failed", "awaiting_final_approval"]);
  assert.equal(waiting.status, "awaiting_final_approval", `the Session failed: ${waiting.error ?? ""}`);
  assert.equal(
    waiting.agents.find((agent) => agent.slot === "worker")?.status,
    "idle",
    "the worker is idle again after its turn",
  );
  // Give Final approval: the Session completes, and the page's badges follow it.
  const approved = await postJson(`${daemon.url}/api/sessions/${sessionId}/final-approval`, daemon.token, {});
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  await waitFor("the worker's badge to say done", async () => {
    const text = (await badge.textContent().catch(() => null)) ?? "";
    return text.trim() === "done" ? true : null;
  }, { timeoutMs: 60_000, intervalMs: 100 });
  const finished = await waitForStatus(daemon, sessionId, ["completed", "failed"]);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);
  assert.equal(finished.agents.find((agent) => agent.slot === "worker")?.status, "done");
});
