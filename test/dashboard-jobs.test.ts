/**
 * The Dashboard in a real browser with a real daemon and a real Container, for
 * background Jobs (ticket 24):
 *
 * - the agent page (the transcript page) shows the Agent's Jobs: a Job started
 *   by `bash` with `background: true` appears there as **running**, with its
 *   id, command, status and "no exit code";
 * - `job.updated` events over the page's one WebSocket update it live: when the
 *   Job ends the row flips to `failed` and shows its exit code, without a
 *   reload and without polling.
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

import { Value } from "typebox/value";

import { Job as JobSchema, type Job } from "../src/schema.ts";
import { completeSetup, getJson, postJson, startDaemonProcess, waitFor } from "./helpers/daemon.ts";
import { waitForStatus, writeScript } from "./helpers/session.ts";

test("the agent page shows an Agent's Jobs and their status changes live", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-dashboard-jobs-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        { toolCalls: [{ name: "bash", arguments: { command: "echo warm" } }] },
        // The Job sleeps for a moment, then fails with exit code 3.
        {
          toolCalls: [
            {
              name: "bash",
              arguments: { command: "sh -c 'sleep 3; exit 3'", background: true },
            },
          ],
        },
        // A foreground command that outlasts the Job, so the Job is over when
        // the next turn ends and the completion message arrives at the boundary.
        { toolCalls: [{ name: "bash", arguments: { command: "sleep 4; echo waited" } }] },
        { text: "Waiting for the job to report." },
        { text: "The job failed with exit code 3." },
        {
          text: "Submitting.",
          toolCalls: [{ name: "submit_result", arguments: { summary: "ran a job", report: "Ran a background Job." } }],
        },
      ],
      reviewer: [{ text: "Accepting.", toolCalls: [{ name: "accept_result", arguments: { feedback: "fine" } }] }],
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

  // Launch a Session from the form; a one-shot Session opens its worker's
  // transcript page (the agent page) straight away.
  await page.getByTestId("nav-launch").click();
  const prompt = page.getByTestId("launch-prompt");
  await prompt.waitFor({ timeout: 60_000 });
  await prompt.fill("Run a background Job.");
  await page.getByTestId("launch-model").fill("faux/m1");
  await page.getByRole("button", { name: "Launch" }).click();

  // The Jobs panel is there from the start, empty, and the Job appears in it
  // while it is still running.
  const jobs = page.getByTestId("jobs");
  await jobs.waitFor({ timeout: 60_000 });
  assert.equal(await jobs.getAttribute("data-count"), "0");
  await page.getByTestId("jobs-empty").waitFor({ timeout: 60_000 });
  await page
    .locator('[data-testid="job"][data-job-id="job-1"][data-status="running"]')
    .waitFor({ timeout: 60_000 });
  const runningRow = page.locator('[data-testid="job"][data-job-id="job-1"]');
  assert.match((await runningRow.getByTestId("job-id").textContent()) ?? "", /job-1/);
  assert.match((await runningRow.getByTestId("job-status").textContent()) ?? "", /running/);
  assert.match((await runningRow.getByTestId("job-exit").textContent()) ?? "", /no exit code/);
  assert.match((await runningRow.getByTestId("job-command").textContent()) ?? "", /sleep 3; exit 3/);
  assert.equal(await jobs.getAttribute("data-count"), "1");

  // When the Job ends, the row flips to failed with its exit code, live.
  await page
    .locator('[data-testid="job"][data-job-id="job-1"][data-status="failed"]')
    .waitFor({ timeout: 60_000 });
  const finishedRow = page.locator('[data-testid="job"][data-job-id="job-1"]');
  assert.match((await finishedRow.getByTestId("job-status").textContent()) ?? "", /failed/);
  assert.match((await finishedRow.getByTestId("job-exit").textContent()) ?? "", /exit 3/);
  assert.equal(await finishedRow.getByTestId("job-exit").getAttribute("data-exit-code"), "3");
  await finishedRow.getByTestId("job-finished").waitFor({ timeout: 60_000 });
  assert.match((await finishedRow.getByTestId("job-started").textContent()) ?? "", /started/);

  // What the page shows is what the API reports. (The launch form's Session
  // waits for Final approval; the worker submitted and the reviewer accepted.)
  const session = await waitForStatus(daemon, await sessionIdOf(page), ["awaiting_final_approval", "failed"]);
  assert.equal(session.status, "awaiting_final_approval", `the Session failed: ${session.error ?? ""}`);
  const apiJobs = (await getJson(`${daemon.url}/api/sessions/${session.id}/agents/worker/jobs`, daemon.token)).body as {
    jobs: Job[];
  };
  assert.equal(apiJobs.jobs.length, 1);
  assert.equal(apiJobs.jobs[0]?.status, "failed");
  assert.equal(apiJobs.jobs[0]?.exitCode, 3);
  assert.equal(apiJobs.jobs[0]?.completionDelivered, true);

  // The Jobs panel survives a reload: the Jobs come from the API, not the socket.
  await page.reload({ waitUntil: "domcontentloaded" });
  await page
    .locator('[data-testid="job"][data-job-id="job-1"][data-status="failed"]')
    .waitFor({ timeout: 60_000 });
  assert.match(
    (await page.locator('[data-testid="job"][data-job-id="job-1"]').getByTestId("job-exit").textContent()) ?? "",
    /exit 3/,
  );
});

/** The Session id in the page's URL fragment (`#/sessions/<id>/agents/worker`). */
async function sessionIdOf(page: { evaluate(expression: string): Promise<unknown> }): Promise<string> {
  const hash = String(await page.evaluate("window.location.hash"));
  const match = /#\/sessions\/([^/]+)/.exec(hash);
  assert.ok(match !== null, `the page is on a Session's transcript: ${hash}`);
  return match[1] as string;
}

/** Assert that a Session's Jobs endpoint answers with the documented list shape. */
test("the Jobs endpoint reports an Agent's Jobs and 404s for an unknown Agent", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-jobs-api-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        { toolCalls: [{ name: "bash", arguments: { command: "sleep 0.2; exit 0", background: true } }] },
        { text: "Started." },
        { text: "Still here." },
        {
          text: "Submitting.",
          toolCalls: [{ name: "submit_result", arguments: { summary: "ran a job", report: "Ran a background Job." } }],
        },
      ],
      reviewer: [{ text: "Accepting.", toolCalls: [{ name: "accept_result", arguments: { feedback: "fine" } }] }],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(() => daemon.stop());
  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Run a background Job.",
    model: "faux/m1",
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = launched.body as { id: string };
  const waiting = await waitFor(
    "the worker's Job to be recorded",
    async () => {
      const { status, body } = await getJson(`${daemon.url}/api/sessions/${session.id}/agents/worker/jobs`, daemon.token);
      if (status !== 200) return null;
      const jobs = (body as { jobs: Job[] }).jobs;
      return jobs.length === 1 ? jobs : null;
    },
    { timeoutMs: 60_000, intervalMs: 100 },
  );
  const job = waiting[0] as Job;
  assert.equal(job.id, "job-1");
  assert.equal(job.sessionId, session.id);
  assert.equal(job.slot, "worker");
  assert.equal(job.logPath, "/scratch/jobs/job-1.log");
  assert.equal(typeof job.startedAt, "string");
  // Every Job the endpoint returns matches the shared schema as JSON.
  assert.ok(Value.Check(JobSchema, job), `a Job body: ${JSON.stringify(job)}`);

  // An unknown Agent is a 404; the reviewer has no Jobs of its own.
  const unknown = await getJson(`${daemon.url}/api/sessions/${session.id}/agents/nobody/jobs`, daemon.token);
  assert.equal(unknown.status, 404, JSON.stringify(unknown.body));
  const reviewer = await getJson(`${daemon.url}/api/sessions/${session.id}/agents/reviewer/jobs`, daemon.token);
  assert.equal(reviewer.status, 200);
  assert.deepEqual(reviewer.body, { jobs: [] });
  await waitForStatus(daemon, session.id, ["completed", "failed"]);
});
