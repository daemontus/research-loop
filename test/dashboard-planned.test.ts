/**
 * The Dashboard's Session page for a planned one-shot Session (ticket 19), in a
 * real browser: the launch form lists `planned-one-shot` beside `one-shot` and
 * shows its two Slots' binding controls, a launch from the form opens the
 * Session page (a planned Session does not skip it the way the one-shot does),
 * and the page's Plan section shows the Plan with a status per task, moving
 * live over the `session` events of the page's WebSocket — from `pending` to
 * `in progress` to `done`, and again after an approved Plan amendment adds a
 * task.
 *
 * The scripted faux turns only call control tools, so no Container starts; the
 * delays keep each phase open long enough for the page to show it.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { chromium } from "playwright";

import { completeSetup, getJson, postJson, startDaemonProcess, waitFor } from "./helpers/daemon.ts";
import { waitForStatus } from "./helpers/session.ts";

const T1 = {
  id: "t1",
  title: "Write notes.txt",
  description: "Create /sandbox/notes.txt with a first line.",
  acceptanceCriteria: ["notes.txt exists in /sandbox"],
};
const T2 = {
  id: "t2",
  title: "Extend notes.txt",
  description: "Append a second line to notes.txt.",
  acceptanceCriteria: ["notes.txt has a second line"],
};
const T3 = {
  id: "t3",
  title: "Check the notes",
  description: "Read notes.txt back and check both lines.",
  acceptanceCriteria: ["the file has two lines"],
};

test("the Dashboard shows a planned one-shot Session's Plan with a status per task, live and after an amendment", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-dashboard-planned-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const scriptFile = path.join(dir, "faux-script.json");
  fs.writeFileSync(
    scriptFile,
    JSON.stringify({
      agents: {
        worker: [
          { toolCalls: [{ name: "begin_plan", arguments: { title: "Ship the notes", summary: "Write and extend notes.txt." } }] },
          { toolCalls: [{ name: "add_plan_tasks", arguments: { tasks: [T1, T2] } }], delayMs: 200 },
          { toolCalls: [{ name: "submit_plan", arguments: {} }] },
          // The Plan is approved: the worker is on t1 (in progress) while this
          // turn waits.
          { toolCalls: [{ name: "complete_task", arguments: { taskId: "t1", summary: "s1", report: "r1" } }], delayMs: 900 },
          // t1 is done and the worker is on t2; it asks for a third task.
          {
            toolCalls: [
              {
                name: "propose_plan_amendment",
                arguments: {
                  reason: "the notes need a check",
                  operations: [
                    {
                      op: "add",
                      taskId: "t3",
                      title: T3.title,
                      description: T3.description,
                      acceptanceCriteria: T3.acceptanceCriteria,
                    },
                  ],
                },
              },
            ],
            delayMs: 900,
          },
          { toolCalls: [{ name: "complete_task", arguments: { taskId: "t2", summary: "s2", report: "r2" } }], delayMs: 900 },
          { toolCalls: [{ name: "complete_task", arguments: { taskId: "t3", summary: "s3", report: "r3" } }], delayMs: 900 },
        ],
        reviewer: [
          { toolCalls: [{ name: "approve_plan", arguments: { feedback: "clear" } }] },
          { toolCalls: [{ name: "approve_task", arguments: { taskId: "t1", feedback: "ok" } }], delayMs: 300 },
          { toolCalls: [{ name: "approve_amendment", arguments: { note: "good idea" } }], delayMs: 300 },
          { toolCalls: [{ name: "approve_task", arguments: { taskId: "t2", feedback: "ok" } }], delayMs: 300 },
          { toolCalls: [{ name: "approve_task", arguments: { taskId: "t3", feedback: "ok" } }], delayMs: 300 },
        ],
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

  // The launch form lists both Workflows, and choosing the planned one shows
  // its two Slots' binding controls.
  await page.getByTestId("nav-launch").click();
  await waitFor("the Workflow select's options", async () =>
    (await page.getByTestId("launch-workflow").locator('option[value="planned-one-shot"]').count()) === 1 ? true : null,
  );
  const workflows = await page
    .getByTestId("launch-workflow")
    .locator("option")
    .evaluateAll((options: Array<{ value: string }>) => options.map((option) => option.value));
  assert.deepEqual(
    // Ticket 33 adds the `epic-issue` Workflow (one issue of an epic, one pull
    // request) to the built-ins the select lists.
    workflows,
    ["one-shot", "planned-one-shot", "multi-task", "planner", "epic-issue"],
    "the select lists the built-in Workflows",
  );
  assert.equal(await page.getByTestId("launch-workflow").inputValue(), "one-shot", "the one-shot stays the default");

  await page.getByTestId("launch-workflow").selectOption("planned-one-shot");
  await page.getByTestId("launch-slot-worker-definition").waitFor({ timeout: 60_000 });
  assert.equal(await page.getByTestId("launch-slot-worker-definition").inputValue(), "worker");
  assert.equal(await page.getByTestId("launch-slot-reviewer-definition").inputValue(), "reviewer");

  // Launch it: a planned Session opens its Session page (it does not skip it
  // the way a one-shot does), and its Plan appears as the worker collects it.
  await page.getByTestId("launch-prompt").fill("Write notes.txt, then extend it.");
  await page.getByTestId("launch-model").fill("faux/m1");
  await page.getByRole("button", { name: "Launch" }).click();
  await page.getByTestId("plan").waitFor({ timeout: 60_000 });
  assert.equal(await page.getByTestId("session-page-skipped-note").count(), 0, "a planned Session does not skip its page");
  assert.equal(await page.getByTestId("plans-empty").count(), 0, "the Plan replaces the Plans empty state");

  const session = await waitFor("the launched Session", async () => {
    const listed = (await getJson(`${daemon.url}/api/sessions`, daemon.token)).body as {
      sessions: Array<{ id: string; prompt: string }>;
    };
    const found = listed.sessions.find((entry) => entry.prompt === "Write notes.txt, then extend it.");
    return found === undefined ? null : found;
  });

  const taskStatus = async (taskId: string): Promise<string | null> =>
    await page.locator(`[data-testid="plan-task"][data-task-id="${taskId}"]`).getAttribute("data-status");

  // t1 is the task the worker is on: `in progress`, with t2 still `pending`.
  await waitFor("task t1 to be in progress", async () => ((await taskStatus("t1")) === "in_progress" ? true : null), {
    timeoutMs: 60_000,
    intervalMs: 50,
  });
  assert.equal(await taskStatus("t2"), "pending");
  assert.equal(await page.getByTestId("plan-title").textContent(), "Ship the notes");
  assert.equal(await page.getByTestId("plan-summary").textContent(), "Write and extend notes.txt.");
  assert.equal(await page.getByTestId("plan-status").textContent(), "approved");
  assert.equal(await page.getByTestId("plan-version").textContent(), "version 1");
  assert.equal(
    await page.locator('[data-testid="plan-task"][data-task-id="t1"] [data-testid="plan-task-status"]').textContent(),
    "in progress",
  );
  assert.equal(
    await page.locator('[data-testid="plan-task"][data-task-id="t1"] [data-testid="plan-task-description"]').textContent(),
    "Create /sandbox/notes.txt with a first line.",
  );
  assert.equal(
    await page.locator('[data-testid="plan-task"][data-task-id="t1"] [data-testid="plan-task-criterion"]').count(),
    1,
    "the task's acceptance criteria are shown",
  );

  // The reviewer approves t1: the page moves it to `done` and the next task to
  // `in progress`, with no reload and no polling.
  await waitFor("task t1 to be done and t2 in progress", async () =>
    (await taskStatus("t1")) === "done" && (await taskStatus("t2")) === "in_progress" ? true : null,
  );
  assert.equal(
    await page.locator('[data-testid="plan-task"][data-task-id="t1"] [data-testid="plan-task-status"]').textContent(),
    "done",
  );
  assert.match((await page.getByTestId("plan-progress").textContent()) ?? "", /1 of 2 tasks done/);

  // The approved amendment adds task t3: the Plan grows, its version goes up
  // and the new task shows as pending.
  await waitFor("the amendment's third task", async () => ((await taskStatus("t3")) === "pending" ? true : null));
  assert.equal(await page.getByTestId("plan-version").textContent(), "version 2");
  assert.equal(
    await page.locator('[data-testid="plan-task"][data-task-id="t3"] [data-testid="plan-task-title"]').textContent(),
    "Check the notes",
  );
  assert.match((await page.getByTestId("plan-progress").textContent()) ?? "", /1 of 3 tasks done/);

  // Every task is approved: the Plan reads all done and the Session waits for
  // the Operator's Final approval.
  await waitFor("every task to be done", async () =>
    (await taskStatus("t1")) === "done" && (await taskStatus("t2")) === "done" && (await taskStatus("t3")) === "done"
      ? true
      : null,
  );
  assert.match((await page.getByTestId("plan-progress").textContent()) ?? "", /3 of 3 tasks done/);
  await waitForStatus(daemon, session.id, ["awaiting_final_approval", "failed"], 60_000);

  // Final approval completes it; the Plan stays as it is.
  const approved = await postJson(`${daemon.url}/api/sessions/${session.id}/final-approval`, daemon.token, {});
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  const finished = await waitForStatus(daemon, session.id, ["completed", "failed"], 60_000);
  assert.equal(finished.status, "completed", `the Session failed: ${finished.error ?? ""}`);
  assert.equal(await page.getByTestId("plan-status").textContent(), "approved");
  assert.equal(await page.getByTestId("plan-task").count(), 3);
  assert.equal(await page.getByTestId("plan-version").textContent(), "version 2");
});
