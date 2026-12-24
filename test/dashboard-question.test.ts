/**
 * A blocked Agent's question in the Dashboard: in the needs-you inbox, on the page a
 * one-shot Session opens on, and gone once the Operator has answered.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { chromium } from "playwright";

import { FAUX_SCRIPT_ENV } from "../src/models/faux.ts";
import type { Session } from "../src/schema.ts";
import { completeSetup, postJson, removeTestHome, startDaemonProcess, waitFor } from "./helpers/daemon.ts";
import { writeScript } from "./helpers/session.ts";

test("the reviewer's question is in the inbox and on the Session's page, and an answer clears it", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-dashboard-question-"));
  const home = path.join(dir, "home");
  const submit = { toolCalls: [{ name: "submit_result", arguments: { summary: "s", report: "r" } }] };
  const ask = {
    toolCalls: [
      {
        name: "ask",
        arguments: {
          problem: "The task names a file that is not there.",
          tried: "Searched for it.",
          options: ["Use the gadget", "Drop it"],
          question: "Did you mean the gadget?",
        },
      },
    ],
  };
  const accept = { toolCalls: [{ name: "accept_result", arguments: { feedback: "ok", verification: [] } }] };
  const script = writeScript(dir, "faux.json", { agents: { worker: [submit], reviewer: [ask, accept] } });
  const daemon = await startDaemonProcess({ home, env: { [FAUX_SCRIPT_ENV]: script, PAT_A_MAT_MAIL_TRANSPORT: "none" } });
  t.after(async () => {
    await daemon.stop();
    removeTestHome(home);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await completeSetup(daemon);
  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    workflow: "one-shot",
    prompt: "Fix the widget.",
    model: "faux/m1",
    source: { kind: "empty" },
  });
  assert.ok(launched.status < 300, JSON.stringify(launched.body));
  const { id } = (launched.body as { session?: Session }).session ?? (launched.body as Session);

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1200, height: 1100 } });
  await page.goto(`${daemon.url}/#/inbox`, { waitUntil: "domcontentloaded" });
  await page.getByLabel("API token").fill(daemon.token);
  await page.getByRole("button", { name: "Unlock" }).click();
  await page.getByTestId("inbox-badge").click();
  const item = page.locator('[data-testid="inbox-item"][data-kind="question_asked"]');
  await item.waitFor({ timeout: 60_000 });
  assert.match((await item.textContent()) ?? "", /The reviewer asks: Did you mean the gadget\?/);
  if (process.env.SHOTS !== undefined) await page.screenshot({ path: `${process.env.SHOTS}-inbox.png` });

  await page.goto(`${daemon.url}/#/sessions/${id}/agents/worker`);
  const question = page.getByTestId("session-question");
  await question.waitFor({ timeout: 60_000 });
  assert.match((await question.textContent()) ?? "", /Drop it/);
  if (process.env.SHOTS !== undefined) await page.screenshot({ path: `${process.env.SHOTS}-worker.png` });
  await page.getByTestId("session-question-answer").click();
  await waitFor("the reviewer's own page", async () =>
    (await page.getByTestId("session-question-answer").count()) === 0 ? true : null,
  );
  await page.getByTestId("human-message-text").fill("Yes, the gadget.");
  await page.getByTestId("send-human-message").click();
  await waitFor("the question to go", async () => ((await question.count()) === 0 ? true : null));
});
