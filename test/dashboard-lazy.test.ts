/**
 * The three-level lazy Dashboard in a real browser (ticket 11): the factory
 * overview, the Session page (no transcript content) and the Agent transcript
 * page, which a one-shot Session opens directly. The transcript streams live
 * over the page's one WebSocket, and a forced close (a daemon restart) is
 * reconnected and resynced without duplicating or losing entries.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { chromium, type Page } from "playwright";

import { getJson, postJson, removeTestHome, startDaemonProcess, waitFor, completeSetup } from "./helpers/daemon.ts";
import { writeScript } from "./helpers/session.ts";

/**
 * A size as the Dashboard prints it ("12.3 kB", "1.5 GB") agrees with its byte
 * count: the page rounds to one decimal of the unit it chose, so the printed
 * number can differ from the bytes by up to half a tenth of that unit.
 */
function assertSizeText(text: string, bytes: number): void {
  const match = /^([\d.]+) (B|kB|MB|GB|TB)$/.exec(text.trim());
  assert.ok(match !== null, `a size is printed: ${JSON.stringify(text)}`);
  const units: Record<string, number> = { B: 1, kB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 };
  const unit = units[match[2] as string] as number;
  const shown = Number(match[1]) * unit;
  assert.ok(Math.abs(shown - bytes) <= unit * 0.05 + 1, `${text} (${shown} bytes) matches ${bytes} bytes`);
}

async function unlock(page: Page, url: string, token: string): Promise<void> {
  // This test is not about the first-run setup flow (ticket 17): a fresh data
  // directory would land the page on `#/setup`, so the test skips the flow the
  // way an Operator would, through POST /api/setup/complete.
  await completeSetup({ url, token });
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.getByLabel("API token").fill(token);
  await page.getByRole("button", { name: "Unlock" }).click();
  await page.getByTestId("nav-sessions").waitFor({ timeout: 60_000 });
  // The page's one WebSocket is authenticated and live.
  await page.locator('[data-testid="connection-status"][data-status="live"]').waitFor({ timeout: 60_000 });
}

async function launchFromForm(page: Page, prompt: string): Promise<string> {
  await page.getByTestId("nav-launch").click();
  await page.getByTestId("launch-prompt").fill(prompt);
  await page.getByTestId("launch-model").fill("faux/m1");
  await page.getByRole("button", { name: "Launch" }).click();
  // A one-shot Session opens straight to its Agent's transcript.
  await waitFor(
    "the transcript route to open",
    async () => (/#\/sessions\/[^/]+\/agents\/worker$/.test(new URL(page.url()).hash) ? true : null),
    { timeoutMs: 60_000 },
  );
  const match = /#\/sessions\/([^/]+)\/agents\/worker$/.exec(new URL(page.url()).hash);
  assert.ok(match?.[1] !== undefined, `the transcript page is open: ${page.url()}`);
  return match[1];
}

test("a one-shot Session skips the Session page; the overview shows progress, active Agents and placeholders; the Session page's controls work", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-dashboard-lazy-"));
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        {
          text: "Working on the task.",
          delayMs: 700,
          toolCalls: [
            { name: "submit_result", arguments: { summary: "Done.", report: "The worker finished the task.", artifacts: [] } },
          ],
        },
      ],
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "looks right", verification: [] } }] }],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(async () => {
    await daemon.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();

  await unlock(page, daemon.url, daemon.token);
  const sessionId = await launchFromForm(page, "Write notes.txt with a greeting.");

  // The transcript page is live; the Session page was skipped.
  await page.getByTestId("transcript-window").waitFor({ timeout: 60_000 });
  assert.equal(await page.getByTestId("task-tree").count(), 0, "a one-shot Session has no Session page in the flow");
  assert.equal(await page.getByTestId("open-session-page").count(), 0, "and no link to one");
  assert.ok(!page.url().includes(daemon.token), "the token is never in the page URL");

  // The Session reached waiting for Final approval over the live socket, and
  // the worker's entries appeared without a reload.
  await page.getByTestId("give-final-approval").waitFor({ timeout: 60_000 });
  const entries = page.getByTestId("transcript-entry");
  assert.ok((await entries.count()) >= 3, "transcript entries rendered from live events");
  const seqs = (await entries.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-seq")))) as string[];
  assert.equal(new Set(seqs).size, seqs.length, "no transcript entry is rendered twice");

  // The overview lists the Session with its progress, active Agents and the
  // cost and disk placeholders.
  await page.getByTestId("nav-sessions").click();
  const row = page.locator(`[data-testid="session"][data-session-id="${sessionId}"]`);
  await row.waitFor({ timeout: 60_000 });
  assert.match((await row.getByTestId("session-status").textContent()) ?? "", /awaiting final approval/);
  assert.match((await row.getByTestId("session-progress").textContent()) ?? "", /waiting for your Final approval/);
  assert.equal((await row.getByTestId("session-active-agents").textContent())?.trim(), "none");
  // faux/m1 has no price (ticket 13): the cost cell says so instead of
  // inventing a number, and the token count the requests did use is shown.
  assert.equal((await row.getByTestId("session-cost").textContent())?.trim(), "—");
  assert.equal((await row.getByTestId("session-cost-note").textContent())?.trim(), "unpriced");
  assert.match((await row.getByTestId("session-tokens").textContent()) ?? "", /^[\d,]+ tokens$/);
  // The disk cell is real now (ticket 14): the daemon measured this Session's
  // directory, so the cell shows its bytes and the number it prints agrees with
  // the byte count it carries.
  const diskCell = row.getByTestId("session-disk");
  await waitFor("the overview to show the Session's disk use", async () => {
    const raw = await diskCell.getAttribute("data-bytes");
    return raw !== null && raw !== "" && Number(raw) > 0 ? Number(raw) : null;
  });
  // Read the printed size and the byte count in one go, so a refetch between
  // the two can never compare two different renders.
  const [diskText, diskRaw] = (await page.evaluate(
    `(() => {
       const node = document.querySelector('[data-testid="session"][data-session-id="${sessionId}"] [data-testid="session-disk"]');
       return [node.textContent.trim(), node.getAttribute("data-bytes")];
     })()`,
  )) as [string, string];
  const diskBytes = Number(diskRaw);
  assert.ok(diskBytes > 1024, `a real Sandbox takes real room (${String(diskBytes)} bytes)`);
  assertSizeText(diskText, diskBytes);
  assert.match((await row.getByTestId("session-layers-count").textContent()) ?? "", /^(\d+ Layers?|no Layers)$/);
  assert.match((await page.getByTestId("storage-free").textContent()) ?? "", /^[\d.]+ (B|kB|MB|GB|TB) free$/);

  // Opening the one-shot Session from the overview goes straight to its
  // Agent's transcript — no Session page in between.
  await row.getByTestId("open-session").click();
  await page.getByTestId("transcript-window").waitFor({ timeout: 60_000 });
  assert.match(new URL(page.url()).hash, new RegExp(`^#/sessions/${sessionId}/agents/worker$`));
  assert.equal(await page.getByTestId("task-tree").count(), 0, "the Session page was skipped");

  // The Session page still exists for its deep link: task tree, Plans,
  // reviews, statuses and controls — and no transcript content.
  await page.goto(`${daemon.url}/#/sessions/${sessionId}`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("task-tree").waitFor({ timeout: 60_000 });
  assert.equal(await page.getByTestId("task-node").count(), 2, "the tree holds the worker and the reviewer");
  assert.match((await page.getByTestId("agent-status-worker").textContent()) ?? "", /idle|done/);
  assert.equal(await page.getByTestId("agent-link-worker").count(), 1);
  assert.equal(await page.getByTestId("agent-link-reviewer").count(), 1);
  await page.getByTestId("plans").waitFor();
  await page.getByTestId("plans-empty").waitFor();
  await page.getByTestId("reviews").waitFor();
  assert.match((await page.getByTestId("review-summary").textContent()) ?? "", /Final approval/);
  assert.equal(await page.getByTestId("transcript-window").count(), 0, "no transcript content on the Session page");
  assert.equal(await page.getByTestId("transcript-entry").count(), 0, "no transcript entries on the Session page");
  const sessionPageText = (await page.content()) ?? "";
  assert.equal(sessionPageText.includes("Working on the task."), false, "the worker's answer is not on the Session page");
  assert.equal(sessionPageText.includes("characters of system prompt"), false);
  assert.match((await page.getByTestId("session-secrets").textContent()) ?? "", /Secrets granted/);
  assert.equal(await page.getByTestId("session-status").count(), 1, "one status badge on the Session page");

  // The Session page's controls work: Final approval completes the Session
  // over the live socket, without a reload.
  await page.getByTestId("pause-session").click();
  await page.getByTestId("session-paused").waitFor({ timeout: 60_000 });
  await page.getByTestId("resume-session").click();
  await page.getByTestId("pause-session").waitFor({ timeout: 60_000 });
  assert.equal(await page.getByTestId("session-paused").count(), 0);
  await page.getByTestId("give-final-approval").click();
  await page
    .getByTestId("session-status")
    .filter({ hasText: /^completed$/ })
    .waitFor({ timeout: 60_000 });
  assert.equal(await page.getByTestId("give-final-approval").count(), 0, "no approval once completed");
  assert.equal(await page.getByTestId("abort-session").count(), 0, "no Abort once completed");

  // The overview updates live: the same Session row now says completed.
  await page.getByTestId("nav-sessions").click();
  const updated = page.locator(`[data-testid="session"][data-session-id="${sessionId}"]`);
  await updated.waitFor({ timeout: 60_000 });
  await waitFor("the overview row to show completed", async () =>
    /completed/.test((await updated.getByTestId("session-status").textContent()) ?? "") ? true : null,
  );
  assert.match((await updated.getByTestId("session-progress").textContent()) ?? "", /^completed$/);

  // The worker's transcript page is one click from the Session page's tree;
  // the transcript page's Agent tabs switch to the reviewer's transcript.
  await page.goto(`${daemon.url}/#/sessions/${sessionId}`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("agent-link-worker").click();
  await page.getByTestId("transcript-window").waitFor({ timeout: 60_000 });
  assert.match(new URL(page.url()).hash, new RegExp(`^#/sessions/${sessionId}/agents/worker$`));
  await page.getByTestId("agent-link-reviewer").click();
  await page.locator('[data-testid="transcript-window"][data-loaded="true"]').waitFor({ timeout: 60_000 });
  assert.match(new URL(page.url()).hash, new RegExp(`^#/sessions/${sessionId}/agents/reviewer$`));
  await waitFor("the reviewer's transcript to render", async () =>
    (await page.getByTestId("transcript-entry").count()) > 0 ? true : null,
  );
  assert.equal(await page.getByTestId("agent-link-reviewer").getAttribute("data-active"), "true");
});

test("a streaming turn shows partial tokens on the transcript page and replaces them with one final entry", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-dashboard-stream-"));
  const FULL = "Streaming partial tokens arrive in chunks before the final entry.";
  const scriptFile = writeScript(dir, "faux-script.json", {
    tokensPerSecond: 25,
    agents: {
      worker: [
        {
          text: FULL,
          delayMs: 300,
          toolCalls: [
            {
              name: "submit_result",
              arguments: { summary: "Streamed the answer.", report: "The answer streamed.", artifacts: [] },
            },
          ],
        },
      ],
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "ok", verification: [] } }] }],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(async () => {
    await daemon.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();

  await unlock(page, daemon.url, daemon.token);
  const sessionId = await launchFromForm(page, "Stream the answer to me.");
  await page.getByTestId("transcript-window").waitFor({ timeout: 60_000 });

  // Partial tokens arrive before the turn is finalized: the partial row is on
  // screen and is not a transcript entry.
  const partial = page.getByTestId("transcript-partial");
  await partial.waitFor({ timeout: 60_000 });
  const partialText = (await partial.textContent()) ?? "";
  assert.match(partialText, /Streaming/, `the partial text is shown while streaming: ${partialText}`);

  // The finalized entry carries the whole answer and replaces the partial one.
  const finalEntry = page
    .locator('[data-testid="transcript-entry"][data-role="assistant"]')
    .filter({ hasText: FULL });
  await finalEntry.first().waitFor({ timeout: 60_000 });
  await waitFor("the partial row to go once the entry is recorded", async () =>
    (await page.getByTestId("transcript-partial").count()) === 0 ? true : null,
  );
  const matches = await page
    .locator('[data-testid="transcript-entry"]')
    .filter({ hasText: FULL })
    .count();
  assert.equal(matches, 1, "the answer appears exactly once after delta -> entry");

  // Every rendered entry is unique, and the entries came in over the socket
  // (the page was never reloaded).
  const all = page.getByTestId("transcript-entry");
  const seqs = (await all.evaluateAll((nodes) => nodes.map((node) => Number(node.getAttribute("data-seq"))))) as number[];
  assert.equal(new Set(seqs).size, seqs.length, "no entry is duplicated");
  assert.deepEqual([...seqs].sort((a, b) => a - b), seqs, "entries are in order");

  // The JSONL transcript holds the finalized answer once and no partial text.
  const transcriptFile = path.join(daemon.home, "sessions", sessionId, "agents", "worker", "transcript.jsonl");
  const lines = fs.readFileSync(transcriptFile, "utf8").trimEnd().split("\n");
  const holding = lines.filter((line) => line.includes(FULL));
  assert.equal(holding.length, 1, "the finalized answer is one JSONL line");
  assert.equal(lines.some((line) => line.includes('"phase"')), false, "no delta is written to the transcript");
});

test("a forced close (daemon restart) reconnects, resyncs and neither duplicates nor loses transcript entries", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-dashboard-reconnect-"));
  const home = path.join(dir, "home");
  fs.mkdirSync(home, { recursive: true });
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      worker: [
        {
          text: "Running a slow command.",
          toolCalls: [{ name: "bash", arguments: { command: "sleep 5; echo finished" } }],
        },
        {
          text: "Resuming after the restart.",
          toolCalls: [
            {
              name: "submit_result",
              arguments: {
                summary: "Finished after the restart.",
                report: "The worker finished after the daemon restarted.",
                artifacts: [],
              },
            },
          ],
        },
      ],
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "ok", verification: [] } }] }],
    },
  });
  const env = { PAT_A_MAT_FAUX_SCRIPT: scriptFile };
  let daemon = await startDaemonProcess({ home, env });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
  t.after(async () => {
    await browser?.close();
    try {
      await daemon.stop();
    } catch {
      // the daemon this test crashed is already gone
    }
    removeTestHome(home);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Run a slow command and finish.",
    model: "faux/m1",
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const sessionId = (launched.body as { id: string }).id;
  const port = daemon.port;

  browser = await chromium.launch();
  const page = await browser.newPage();
  await page.addInitScript({
    content: `window.localStorage.setItem("pat-a-mat.token", ${JSON.stringify(daemon.token)});`,
  });
  await page.goto(`${daemon.url}/#/sessions/${sessionId}/agents/worker`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("transcript-window").waitFor({ timeout: 60_000 });
  await page.locator('[data-testid="connection-status"][data-status="live"]').waitFor({ timeout: 60_000 });

  // The worker's first turn (a tool call) is on the page before the crash.
  await page
    .locator('[data-testid="transcript-entry"]')
    .filter({ hasText: "Running a slow command." })
    .first()
    .waitFor({ timeout: 60_000 });
  const beforeCrash = (await page.getByTestId("transcript-entry").count()) as number;
  assert.ok(beforeCrash >= 3, `entries rendered before the crash: ${beforeCrash}`);

  // Forced close: kill the daemon. The page notices and starts reconnecting.
  await daemon.crash();
  await waitFor(
    "the connection status to leave live",
    async () => {
      const status = await page.getByTestId("connection-status").getAttribute("data-status");
      return status !== "live" ? String(status) : null;
    },
    { timeoutMs: 60_000, intervalMs: 20 },
  );

  // A new daemon on the same data directory and port recovers the Session:
  // the in-flight tool call becomes an "Interrupted:" result and the worker
  // continues with its second scripted turn.
  daemon = await startDaemonProcess({ home, env, args: ["--port", String(port)] });
  await page.locator('[data-testid="connection-status"][data-status="live"]').waitFor({ timeout: 60_000 });

  // The recovered Session reaches awaiting Final approval over the new socket;
  // the transcript was caught up from the last seq the page held.
  await page.getByTestId("give-final-approval").waitFor({ timeout: 90_000 });
  const window = page.getByTestId("transcript-window");
  await waitFor("the transcript to be caught up after the restart", async () => {
    const last = await window.getAttribute("data-last-seq");
    return last !== null && Number(last) >= 5 ? last : null;
  });

  const rows = page.getByTestId("transcript-entry");
  const seqs = (await rows.evaluateAll((nodes) => nodes.map((node) => Number(node.getAttribute("data-seq"))))) as number[];
  assert.equal(new Set(seqs).size, seqs.length, "no entry is rendered twice after the reconnect");
  assert.deepEqual([...seqs].sort((a, b) => a - b), seqs, "entries stay in order");

  const texts = await rows.allTextContents();
  const joined = texts.join("\n");
  const occurrences = (text: string): number => joined.split(text).length - 1;
  assert.equal(occurrences("Interrupted: the pat-a-mat Factory stopped"), 1, "the interrupted tool call is reported once");
  assert.equal(occurrences("Running a slow command."), 1, "the pre-crash entry was not duplicated");
  assert.equal(occurrences("Resuming after the restart."), 1, "the resumed turn appears once");
  assert.equal(occurrences("Finished after the restart."), 1, "the final result appears once");

  // The API agrees: one gapless transcript holding each entry once.
  const { body } = await getJson(
    `${daemon.url}/api/sessions/${sessionId}/agents/worker/transcript?after=0&limit=500`,
    daemon.token,
  );
  const page_ = body as { entries: Array<{ seq: number }>; total: number };
  assert.deepEqual(
    page_.entries.map((entry) => entry.seq),
    page_.entries.map((_, index) => index + 1),
    "the recovered transcript is gapless",
  );
  assert.equal(
    page_.entries.filter((entry) => JSON.stringify(entry).includes("Interrupted: the pat-a-mat Factory stopped")).length,
    1,
  );
});
