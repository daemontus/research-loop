/**
 * Tree limits and the token budget (ticket 22), end to end: a real daemon,
 * scripted faux turns that report token usage, real rootless Podman Sessions
 * (a Session whose turns only call control tools starts no Container) and the
 * test-only JSONL mail transport — no SMTP server is ever contacted.
 *
 * What this file proves:
 *
 * - the launch validates `limits` and `tokenBudget` before anything exists: a
 *   value that is not a positive whole number is a `400 invalid_request` and
 *   leaves no Session behind; a good launch stores the effective limits on the
 *   Session;
 * - an exhausted token budget **pauses** the Session (`paused: true`,
 *   `pauseReason: "token_budget"`), stops further model requests (the faux
 *   trace), puts a blocked item in the needs-you **inbox**, and emails the
 *   Session's recipients once — with the budget and the tokens used in the
 *   message;
 * - the pause survives a daemon crash and restart, and makes no model request
 *   after it;
 * - raising the budget (`PUT /api/sessions/{id}/budget`) clears the block and
 *   the inbox item, and the Session then goes on to complete; crossing the
 *   raised budget blocks it again, with a second notification;
 * - a Session launched with no token budget never blocks, however many tokens
 *   it spends.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import type { Notification, Session } from "../src/schema.ts";
import {
  getJson,
  postJson,
  putJson,
  removeTestHome,
  startDaemonProcess,
  waitFor,
  type DaemonHandle,
} from "./helpers/daemon.ts";
import { readTrace, sessionOf, waitForStatus, writeScript } from "./helpers/session.ts";

const ALICE = "alice@example.com";

/**
 * A temp directory for one test's faux script and mail file. It is **not**
 * removed by a hook of its own: a test whose daemon has its data directory
 * inside it must stop the daemon first, and remove everything in one hook
 * (removing a directory while a Sandbox view is still mounted fails).
 */
function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * A one-shot script whose every turn reports 60 tokens: the worker submits,
 * the reviewer asks for changes, the worker submits again, the reviewer
 * accepts. Enough turns for a Session to spend 240 tokens.
 */
function budgetScript(): unknown {
  const usage = { input: 40, output: 20 };
  return {
    agents: {
      worker: [
        { text: "submitting", toolCalls: [{ name: "submit_result", arguments: { summary: "first", report: "r" } }], usage },
        { text: "again", toolCalls: [{ name: "submit_result", arguments: { summary: "second", report: "r" } }], usage },
        { text: "and again", toolCalls: [{ name: "submit_result", arguments: { summary: "third", report: "r" } }], usage },
      ],
      reviewer: [
        {
          text: "changes",
          toolCalls: [{ name: "request_result_changes", arguments: { feedback: "not yet", required: ["more"] } }],
          usage,
        },
        { text: "accepted", toolCalls: [{ name: "accept_result", arguments: { feedback: "good" } }], usage },
        { text: "accepted", toolCalls: [{ name: "accept_result", arguments: { feedback: "good" } }], usage },
      ],
    },
  };
}

interface MailLine {
  at: string;
  from: string;
  to: string[];
  subject: string;
  text: string;
}

/** Every email the JSONL transport wrote so far. */
function mails(file: string): MailLine[] {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as MailLine);
}

interface InboxItemView {
  id: string;
  kind: string;
  sessionId: string | null;
  title: string;
  text: string;
}

async function inboxOf(daemon: DaemonHandle): Promise<{ items: InboxItemView[]; count: number }> {
  const response = await getJson(`${daemon.url}/api/inbox`, daemon.token);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body as { items: InboxItemView[]; count: number };
}

async function notificationsOf(daemon: DaemonHandle, sessionId: string): Promise<Notification[]> {
  const response = await getJson(`${daemon.url}/api/notifications?sessionId=${encodeURIComponent(sessionId)}`, daemon.token);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return (response.body as { notifications: Notification[] }).notifications;
}

async function sessionNow(daemon: DaemonHandle, sessionId: string): Promise<Session> {
  const response = await getJson(`${daemon.url}/api/sessions/${sessionId}`, daemon.token);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return sessionOf(response.body);
}

/** Wait until the Session is blocked on its token budget. */
async function waitForBudgetBlock(daemon: DaemonHandle, sessionId: string): Promise<Session> {
  return await waitFor(
    `Session ${sessionId} to be blocked on its token budget`,
    async () => {
      const session = await sessionNow(daemon, sessionId);
      if (session.status === "failed") throw new Error(`the Session failed: ${session.error ?? ""}`);
      return session.paused && session.pauseReason === "token_budget" ? session : null;
    },
    { timeoutMs: 120_000, intervalMs: 50 },
  );
}

test("the launch refuses an unusable limit before anything exists, and stores the effective limits", async (t) => {
  const dir = tempDir("pat-a-mat-limits-api-");
  const scriptFile = writeScript(dir, "faux-script.json", budgetScript());
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(async () => {
    await daemon.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  for (const body of [
    { prompt: "p", model: "faux/m1", limits: { maxDepth: 0 } },
    { prompt: "p", model: "faux/m1", limits: { maxDepth: 1.5 } },
    { prompt: "p", model: "faux/m1", limits: { maxTotalSpawned: -1 } },
    { prompt: "p", model: "faux/m1", limits: { maxReviewRejections: 5000 } },
    { prompt: "p", model: "faux/m1", limits: { maxDepth: "2" } },
    { prompt: "p", model: "faux/m1", limits: { slots: 3 } },
    { prompt: "p", model: "faux/m1", tokenBudget: 0 },
    { prompt: "p", model: "faux/m1", tokenBudget: -10 },
    { prompt: "p", model: "faux/m1", tokenBudget: 1.5 },
    { prompt: "p", model: "faux/m1", tokenBudget: "many" },
  ]) {
    const response = await postJson(`${daemon.url}/api/sessions`, daemon.token, body);
    assert.equal(response.status, 400, `${JSON.stringify(body)} → ${JSON.stringify(response.body)}`);
    const error = (response.body as { error: { code: string; message: string } }).error;
    assert.equal(error.code, "invalid_request");
  }
  const listed = await getJson(`${daemon.url}/api/sessions`, daemon.token);
  assert.deepEqual((listed.body as { sessions: Session[] }).sessions, [], "no Session was created by a refused launch");
  assert.equal(
    fs.existsSync(path.join(daemon.home, "sessions")) ? fs.readdirSync(path.join(daemon.home, "sessions")).length : 0,
    0,
    "and no Sandbox directory was made",
  );

  // A valid launch: the defaults where it names none, `null` for unlimited.
  const defaults = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "defaults",
    model: "faux/m1",
    autoApproveFinal: true,
  });
  assert.equal(defaults.status, 201, JSON.stringify(defaults.body));
  const plain = sessionOf(defaults.body);
  assert.deepEqual(plain.limits, {
    maxDepth: 6,
    maxConcurrentActiveAgents: 16,
    maxTotalSpawned: null,
    maxReviewRejections: null,
  });
  assert.equal(plain.tokenBudget, null);

  const chosen = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "chosen",
    model: "faux/m1",
    autoApproveFinal: true,
    limits: { maxDepth: 2, maxTotalSpawned: null, maxReviewRejections: 3 },
    tokenBudget: 5000,
  });
  assert.equal(chosen.status, 201, JSON.stringify(chosen.body));
  const limited = sessionOf(chosen.body);
  assert.deepEqual(limited.limits, {
    maxDepth: 2,
    maxConcurrentActiveAgents: 16,
    maxTotalSpawned: null,
    maxReviewRejections: 3,
  });
  assert.equal(limited.tokenBudget, 5000);
  // The levels the API reports are the schema's: every Session body checks out.
  await waitForStatus(daemon, limited.id, ["awaiting_final_approval", "completed", "failed"]);
});

test("an exhausted token budget pauses the Session, raises a needs-you item and emails its recipients; raising it lets the Session complete", async (t) => {
  const dir = tempDir("pat-a-mat-budget-e2e-");
  const home = path.join(dir, "home");
  fs.mkdirSync(home, { recursive: true });
  const mailFile = path.join(dir, "mail.jsonl");
  const traceFile = path.join(dir, "trace.jsonl");
  const scriptFile = writeScript(dir, "faux-script.json", budgetScript());
  const env: Record<string, string> = {
    PAT_A_MAT_FAUX_SCRIPT: scriptFile,
    PAT_A_MAT_FAUX_TRACE: traceFile,
    PAT_A_MAT_MAIL_TRANSPORT: `jsonl:${mailFile}`,
  };
  let daemon = await startDaemonProcess({ home, env });
  // One hook, in this order: the daemon stops, its data directory goes (any
  // view a crash left behind is unmounted first), then the temp directory.
  t.after(async () => {
    await daemon.stop();
    removeTestHome(home);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Spend tokens until the budget runs out.",
    model: "faux/m1",
    autoApproveFinal: true,
    recipients: [ALICE],
    tokenBudget: 100,
    limits: { maxDepth: 3 },
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);
  assert.equal(session.tokenBudget, 100);
  assert.equal(session.limits.maxDepth, 3);

  // -- the budget runs out: paused, blocked, notified ------------------------
  const blocked = await waitForBudgetBlock(daemon, session.id);
  assert.equal(blocked.paused, true);
  assert.equal(blocked.pauseReason, "token_budget");
  assert.equal(blocked.status, "worker_working", "the run went back to the worker and stopped at the pause gate");
  assert.ok(blocked.usage.tokens.total >= 100, `the usage crossed the budget: ${blocked.usage.tokens.total}`);
  const used = blocked.usage.tokens.total;

  // The needs-you inbox lists it, with the reason and the numbers.
  const openInbox = await inboxOf(daemon);
  const inboxItem = openInbox.items.find((item) => item.id === `blocked:${session.id}`);
  assert.ok(inboxItem !== undefined, `a blocked inbox item: ${JSON.stringify(openInbox.items.map((item) => item.id))}`);
  assert.equal(inboxItem.kind, "session_blocked");
  assert.match(inboxItem.text, /reached its token budget/);
  assert.match(inboxItem.text, /Raise its token budget to let it carry on, or abort it/);

  // One notification, naming the budget and the tokens used, emailed to the
  // Session's own recipients (not the Owner only).
  const notifications = (await notificationsOf(daemon, session.id)).filter((entry) => entry.kind === "session_blocked");
  assert.equal(notifications.length, 1, JSON.stringify(notifications.map((entry) => entry.kind)));
  assert.match(
    notifications[0]?.message ?? "",
    new RegExp(`has used ${used} tokens, reaching its token budget of 100`),
  );
  await waitFor(
    "the blocked email to be written",
    async () => (mails(mailFile).some((mail) => mail.subject.includes("Session blocked")) ? true : null),
    { timeoutMs: 60_000, intervalMs: 50 },
  );
  const blockMail = mails(mailFile).find((mail) => mail.subject.includes("Session blocked"));
  assert.deepEqual(blockMail?.to, [ALICE], "the blocked email goes to the Session's recipients");
  assert.match(blockMail?.text ?? "", new RegExp(`has used ${used} tokens, reaching its token budget of 100`));
  assert.match(blockMail?.text ?? "", /Why it is blocked\n-----\nthe Session has used 120 tokens, reaching its token budget of 100\n\(token_budget\)/);

  // No further model request while blocked.
  const requestsBlocked = readTrace(traceFile).length;
  assert.equal(requestsBlocked, 2, "two requests were made: the worker's submit and the reviewer's request for changes");
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(readTrace(traceFile).length, requestsBlocked, "no model request is made while the Session is blocked");

  // -- the pause survives a crash and a restart ------------------------------
  await daemon.crash();
  daemon = await startDaemonProcess({ home, env });
  const recovered = await sessionNow(daemon, session.id);
  assert.equal(recovered.paused, true, "the pause is durable");
  assert.equal(recovered.pauseReason, "token_budget");
  assert.equal(recovered.tokenBudget, 100);
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(readTrace(traceFile).length, requestsBlocked, "the recovered Session makes no model request either");
  assert.equal((await sessionNow(daemon, session.id)).paused, true);

  // A blocked Session cannot be resumed until the budget is raised.
  const refusedResume = await postJson(`${daemon.url}/api/sessions/${session.id}/resume`, daemon.token, {});
  assert.equal(refusedResume.status, 409, JSON.stringify(refusedResume.body));
  assert.equal((refusedResume.body as { error: { code: string } }).error.code, "invalid_state");

  // -- raising the budget clears the block and the Session completes ---------
  const raised = await putJson(`${daemon.url}/api/sessions/${session.id}/budget`, daemon.token, { tokenBudget: 1000 });
  assert.equal(raised.status, 200, JSON.stringify(raised.body));
  const afterRaise = sessionOf(raised.body);
  assert.equal(afterRaise.paused, false, "raising the budget above the used total clears the block");
  assert.equal(afterRaise.pauseReason, null);
  assert.equal(afterRaise.tokenBudget, 1000);
  const clearedInbox = await inboxOf(daemon);
  assert.equal(
    clearedInbox.items.some((item) => item.id === `blocked:${session.id}`),
    false,
    "the inbox item clears with the block",
  );
  // Clearing the block let the run carry on by itself: the Operator's resume
  // is not needed for it (and an unblocked Session's resume changes nothing).
  const done = await waitForStatus(daemon, session.id, ["completed", "failed"]);
  assert.equal(done.status, "completed", `the Session did not complete: ${done.error ?? ""}`);
  assert.equal(done.paused, false);
  assert.ok(done.usage.tokens.total >= 180, `it spent the tokens to finish: ${done.usage.tokens.total}`);
  assert.equal(
    (await notificationsOf(daemon, session.id)).filter((entry) => entry.kind === "session_blocked").length,
    1,
    "no second block under the raised budget",
  );
});

test("crossing a raised budget blocks the Session again, and a Session with no budget never blocks", async (t) => {
  const dir = tempDir("pat-a-mat-budget-again-e2e-");
  const traceFile = path.join(dir, "trace.jsonl");
  const scriptFile = writeScript(dir, "faux-script.json", budgetScript());
  const daemon = await startDaemonProcess({
    env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: traceFile },
  });
  t.after(async () => {
    await daemon.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // -- a Session with no token budget: it spends and completes ---------------
  const free = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Spend with no budget.",
    model: "faux/m1",
    autoApproveFinal: true,
  });
  assert.equal(free.status, 201, JSON.stringify(free.body));
  const unbounded = sessionOf(free.body);
  assert.equal(unbounded.tokenBudget, null);
  const unboundedDone = await waitForStatus(daemon, unbounded.id, ["completed", "failed"]);
  assert.equal(unboundedDone.status, "completed", `the unbounded Session failed: ${unboundedDone.error ?? ""}`);
  assert.ok(unboundedDone.usage.tokens.total >= 180, `it really spent tokens: ${unboundedDone.usage.tokens.total}`);
  assert.equal(unboundedDone.paused, false);
  assert.equal(
    (await notificationsOf(daemon, unbounded.id)).filter((entry) => entry.kind === "session_blocked").length,
    0,
    "a Session with no budget is never blocked",
  );

  // -- a budget crossed, raised a little, crossed again ----------------------
  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Spend until the budget runs out, twice.",
    model: "faux/m1",
    autoApproveFinal: true,
    tokenBudget: 100,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);
  const first = await waitForBudgetBlock(daemon, session.id);
  const usedAtFirst = first.usage.tokens.total;
  // Raise it to just above what the Session has used: the next request crosses it.
  const raised = await putJson(`${daemon.url}/api/sessions/${session.id}/budget`, daemon.token, {
    tokenBudget: usedAtFirst + 1,
  });
  assert.equal(raised.status, 200, JSON.stringify(raised.body));
  assert.equal(sessionOf(raised.body).paused, false);
  const second = await waitForBudgetBlock(daemon, session.id);
  assert.ok(second.usage.tokens.total > usedAtFirst, "the Session spent more and was blocked again");
  // Notifications are listed newest first: the second crossing is blocks[0].
  const blocks = (await notificationsOf(daemon, session.id)).filter((entry) => entry.kind === "session_blocked");
  assert.equal(blocks.length, 2, "a second crossing is a second notification, with a key of its own");
  assert.notEqual(blocks[0]?.id, blocks[1]?.id);
  assert.match(blocks[0]?.message ?? "", new RegExp(`reaching its token budget of ${usedAtFirst + 1}`));
  assert.match(blocks[1]?.message ?? "", /reaching its token budget of 100/);
  // Removing the budget lets it finish.
  const removed = await putJson(`${daemon.url}/api/sessions/${session.id}/budget`, daemon.token, { tokenBudget: null });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  const cleared = sessionOf(removed.body);
  assert.equal(cleared.tokenBudget, null);
  assert.equal(cleared.paused, false);
  const done = await waitForStatus(daemon, session.id, ["completed", "failed"]);
  assert.equal(done.status, "completed", `the Session did not complete: ${done.error ?? ""}`);
  assert.equal(
    (await notificationsOf(daemon, session.id)).filter((entry) => entry.kind === "session_blocked").length,
    2,
    "no third block once the budget is gone",
  );
  assert.equal((await inboxOf(daemon)).items.some((item) => item.id === `blocked:${session.id}`), false);
});
