/**
 * Notifications (ticket 15), end to end: a real daemon, scripted faux turns,
 * real rootless Podman Sessions (the control-tool-only ones start no
 * Container), and the **test-only** JSONL mail transport — no SMTP server is
 * ever contacted.
 *
 * What this file proves:
 *
 * - **Final approval needed** and **Session finished** email **exactly** the
 *   Session's recipients — the addresses given at launch, no owner copy, no
 *   other address — with the summary and the worker's accepted result inline;
 * - a Session launched with no recipients emails the Operator (the default),
 *   and a failed Session emails its recipients with the error inline;
 * - a Session's title comes from its prompt, so a prompt whose first line
 *   holds a forged `Bcc:` produces a one-line subject and no extra recipient;
 * - the recipients are persisted on the Session and survive a restart, and a
 *   restart **does not resend** any notification that was already sent;
 * - the disk guard's notice and the crash notice go to the **Owner only**,
 *   and both are inbox items;
 * - the SMTP password (a named Secret) never appears in an API response, in
 *   the daemon log, in the transcripts or in the mail file;
 * - an SMTP configuration that cannot send records a `skipped` delivery with
 *   the reason and never attempts a connection (the configured port is 1), and
 *   a missing password is `skipped` too.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { SMTP_PASSWORD_SECRET, type Notification, type Session } from "../src/schema.ts";
import {
  getJson,
  postJson,
  putJson,
  removeTestHome,
  startDaemonProcess,
  waitFor,
  type DaemonHandle,
} from "./helpers/daemon.ts";
import { sessionOf, waitForPause,
  waitForStatus,
  writeScript,
} from "./helpers/session.ts";

/** The SMTP app password: a sentinel that must never leave the secrets file. */
const SMTP_PASSWORD = "ses-smtp-app-password-SENTINEL-98765";
const OWNER = "owner@example.com";
const ALICE = "alice@example.com";
const BOB = "bob@example.com";
const CAROL = "carol@example.com";

/** The prompt's first line holds a forged header: the subject must still be one line. */
const INJECTION_PROMPT = "Fix the parser Bcc: attacker@evil.example\r\nAnd add a test.";

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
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

/** Wait until an email matching the predicate has been written. */
async function waitForMail(file: string, what: string, predicate: (mail: MailLine) => boolean): Promise<MailLine> {
  return await waitFor(
    what,
    async () => mails(file).find(predicate) ?? null,
    { timeoutMs: 60_000, intervalMs: 50 },
  );
}

/** The notifications the daemon recorded for one Session. */
async function notificationsOf(daemon: DaemonHandle, sessionId: string): Promise<Notification[]> {
  const response = await getJson(`${daemon.url}/api/notifications?sessionId=${encodeURIComponent(sessionId)}`, daemon.token);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return (response.body as { notifications: Notification[] }).notifications;
}

interface InboxItemView {
  id: string;
  kind: string;
  sessionId: string | null;
  title: string;
  text: string;
  dismissible: boolean;
}

async function inboxOf(daemon: DaemonHandle): Promise<{ items: InboxItemView[]; count: number }> {
  const response = await getJson(`${daemon.url}/api/inbox`, daemon.token);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body as { items: InboxItemView[]; count: number };
}

/** Configure the notification settings and store the SMTP password Secret. */
async function configureMail(daemon: DaemonHandle): Promise<void> {
  const secret = await postJson(`${daemon.url}/api/secrets`, daemon.token, {
    name: SMTP_PASSWORD_SECRET,
    value: SMTP_PASSWORD,
  });
  assert.equal(secret.status, 201, JSON.stringify(secret.body));
  const saved = await putJson(`${daemon.url}/api/settings`, daemon.token, {
    smtp: {
      enabled: true,
      host: "127.0.0.1",
      port: 1,
      secure: false,
      username: OWNER,
      from: OWNER,
      operatorEmail: OWNER,
    },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const settings = saved.body as { smtp: { hasPassword: boolean; operatorEmail: string } };
  assert.equal(settings.smtp.hasPassword, true, "the settings say a password is stored, never its value");
  assert.equal(settings.smtp.operatorEmail, OWNER);
  assert.equal(JSON.stringify(saved.body).includes(SMTP_PASSWORD), false, "no password in the settings response");
}

/** The two-turn faux script of a Session that reaches Final approval. */
function approvalScript(summary: string, report: string): { agents: Record<string, unknown[]> } {
  return {
    agents: {
      worker: [
        {
          text: "Submitting.",
          toolCalls: [{ name: "submit_result", arguments: { summary, report, artifacts: ["notes.txt"] } }],
        },
      ],
      reviewer: [
        { text: "Accepted.", toolCalls: [{ name: "accept_result", arguments: { feedback: "ok", verification: [] } }] },
      ],
    },
  };
}

test("final approval and finish events email exactly the Session's recipients, with the summary and result inline", async (t) => {
  const dir = tempDir(t, "pat-a-mat-ntf-e2e-");
  const home = path.join(dir, "home");
  fs.mkdirSync(home, { recursive: true });
  const mailFile = path.join(dir, "mail.jsonl");
  const scriptFile = writeScript(dir, "faux-script.json", approvalScript("Wrote notes.txt", "One greeting, verified by reading it back."));
  const daemon = await startDaemonProcess({
    home,
    env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_MAIL_TRANSPORT: `jsonl:${mailFile}` },
  });
  t.after(async () => {
    await daemon.stop();
    removeTestHome(home);
  });
  await configureMail(daemon);

  // -- a Session with its own recipients ----------------------------------
  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: INJECTION_PROMPT,
    model: "faux/m1",
    recipients: [ALICE, BOB],
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);
  assert.deepEqual(session.recipients, [ALICE, BOB], "the Session records the recipients it was launched with");

  const awaiting = await waitForStatus(daemon, session.id, ["awaiting_final_approval", "failed"]);
  assert.equal(awaiting.status, "awaiting_final_approval", `the Session failed: ${awaiting.error ?? ""}`);

  // The Final approval email: one, to exactly [alice, bob], summary and result inline.
  const approvalMail = await waitForMail(
    mailFile,
    "the Final approval email",
    (mail) => mail.subject.includes("Final approval needed"),
  );
  assert.deepEqual(approvalMail.to, [ALICE, BOB], "exactly the Session's recipients: no owner copy, no attacker");
  assert.equal(approvalMail.from, OWNER);
  assert.equal(/[\r\n]/.test(approvalMail.subject), false, "the subject is one line, whatever the prompt said");
  assert.match(approvalMail.subject, /^\[pat-a-mat\] Final approval needed: Fix the parser Bcc: attacker@evil\.example /);
  assert.match(approvalMail.subject, new RegExp(`\\(${session.id}\\)$`));
  assert.match(approvalMail.text, /Status: {3}awaiting final approval/);
  assert.match(approvalMail.text, /Summary: Wrote notes\.txt/);
  assert.match(approvalMail.text, /One greeting, verified by reading it back\./);
  assert.match(approvalMail.text, /- notes\.txt/);
  const afterApproval = mails(mailFile);
  assert.equal(
    afterApproval.filter((mail) => mail.subject.includes("Final approval needed")).length,
    1,
    "one Final approval email per Session, however often the transition replays",
  );
  assert.equal(
    afterApproval.some((mail) => mail.to.includes("attacker@evil.example")),
    false,
    "the forged Bcc never becomes a recipient",
  );

  const approvalNotifications = await notificationsOf(daemon, session.id);
  assert.equal(approvalNotifications.length, 1, "one notification for the transition");
  assert.equal(approvalNotifications[0]?.kind, "final_approval_needed");
  await waitFor(
    "the notification's delivery to settle as sent",
    async () => {
      const list = await notificationsOf(daemon, session.id);
      return list[0]?.delivery.status === "sent" ? true : null;
    },
    { timeoutMs: 30_000, intervalMs: 50 },
  );

  // The inbox lists it, and giving Final approval clears it.
  const openInbox = await inboxOf(daemon);
  assert.equal(openInbox.count, 1);
  assert.equal(openInbox.items[0]?.kind, "final_approval_needed");
  assert.equal(openInbox.items[0]?.sessionId, session.id);

  const approved = await postJson(`${daemon.url}/api/sessions/${session.id}/final-approval`, daemon.token, {});
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  await waitForStatus(daemon, session.id, ["completed"]);

  const finishMail = await waitForMail(mailFile, "the Session finished email", (mail) =>
    mail.subject.includes("Session finished"),
  );
  assert.deepEqual(finishMail.to, [ALICE, BOB], "the finish email goes to the same recipients");
  assert.match(finishMail.subject, /^\[pat-a-mat\] Session finished: Fix the parser Bcc: attacker@evil\.example /);
  assert.match(finishMail.text, /Status: {3}completed/);
  assert.match(finishMail.text, /Summary: Wrote notes\.txt/);
  assert.match(finishMail.text, /One greeting, verified by reading it back\./);
  assert.equal(
    mails(mailFile).filter((mail) => mail.subject.includes("Session finished")).length,
    1,
    "one finish email",
  );
  assert.equal((await inboxOf(daemon)).count, 0, "approving the Session cleared its inbox item");

  const finalNotifications = await notificationsOf(daemon, session.id);
  assert.deepEqual(
    finalNotifications.map((entry) => entry.kind).sort(),
    ["final_approval_needed", "session_finished"],
  );
  assert.equal(finalNotifications.every((entry) => entry.delivery.status === "sent"), true);
  assert.deepEqual(finalNotifications[0]?.delivery.recipients, [ALICE, BOB]);

  // -- a Session with no recipients: the Operator's address is the default --
  writeScript(dir, "faux-script.json", approvalScript("Default recipients", "The Operator hears about this one."));
  const defaulted = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "A Session with no recipients",
    model: "faux/m1",
    autoApproveFinal: true,
  });
  assert.equal(defaulted.status, 201, JSON.stringify(defaulted.body));
  const defaultSession = sessionOf(defaulted.body);
  assert.deepEqual(defaultSession.recipients, [OWNER], "no list given: the Operator's address");
  await waitForStatus(daemon, defaultSession.id, ["completed", "failed"]);
  const defaultMail = await waitForMail(mailFile, "the default-recipient finish email", (mail) =>
    mail.subject.includes("A Session with no recipients"),
  );
  assert.deepEqual(defaultMail.to, [OWNER]);
  assert.match(defaultMail.text, /Summary: Default recipients/);

  // -- a Session its Provider fails: its recipients hear what it said ------------
  writeScript(dir, "faux-script.json", { agents: { worker: [], reviewer: [] } });
  const failing = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "A Session that fails",
    model: "faux/m1",
    recipients: [CAROL],
  });
  assert.equal(failing.status, 201, JSON.stringify(failing.body));
  const failedSession = sessionOf(failing.body);
  await waitForPause(daemon, failedSession.id, "provider_unavailable");
  const failedMail = await waitForMail(mailFile, "the blocked-Session email", (mail) =>
    mail.subject.includes("Session blocked"),
  );
  assert.deepEqual(failedMail.to, [CAROL]);
  assert.match(failedMail.text, /No more faux responses queued/);
  const failedNotifications = await notificationsOf(daemon, failedSession.id);
  assert.deepEqual(failedNotifications.map((entry) => entry.kind), ["session_blocked"]);
  // A paused Session keeps its Sandbox mounted: end it before the test's folder goes.
  const aborted = await postJson(`${daemon.url}/api/sessions/${failedSession.id}/abort`, daemon.token, {});
  assert.equal(aborted.status, 200, JSON.stringify(aborted.body));

  // -- invalid recipients are refused before anything is created -----------
  const badRecipients = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Should not launch",
    model: "faux/m1",
    recipients: [ALICE, "Bcc: attacker@evil.example"],
  });
  assert.equal(badRecipients.status, 400, JSON.stringify(badRecipients.body));
  assert.equal((badRecipients.body as { error?: { code?: string } }).error?.code, "invalid_recipient");
  assert.match(
    JSON.stringify(badRecipients.body),
    /not a plain email address/,
    "the refusal says what was wrong, without echoing an address into anything",
  );
  const sessionsAfter = (await getJson(`${daemon.url}/api/sessions`, daemon.token)).body as { sessions: Session[] };
  assert.equal(sessionsAfter.sessions.some((entry) => entry.prompt === "Should not launch"), false);

  // -- the SMTP password never appears in an API response or the log ------
  for (const route of ["/api/settings", "/api/secrets", "/api/inbox", "/api/notifications", "/api/notices", "/api/sessions"]) {
    const response = await getJson(`${daemon.url}${route}`, daemon.token);
    assert.equal(response.status, 200, `${route} answers`);
    assert.equal(
      JSON.stringify(response.body).includes(SMTP_PASSWORD),
      false,
      `${route} carries no SMTP password`,
    );
  }
  assert.equal(daemon.output().includes(SMTP_PASSWORD), false, "the daemon log carries no SMTP password");
  assert.equal(fs.readFileSync(mailFile, "utf8").includes(SMTP_PASSWORD), false, "no email carries the password");
  // ...and the secrets file (0600) is the one place it is stored.
  const secretsFile = path.join(home, "secrets.json");
  assert.equal(fs.readFileSync(secretsFile, "utf8").includes(SMTP_PASSWORD), true);
  assert.equal(fs.statSync(secretsFile).mode & 0o777, 0o600);
  const transcriptDir = path.join(home, "sessions", session.id);
  const transcriptFiles = fs.existsSync(transcriptDir) ? fs.readdirSync(transcriptDir, { recursive: true }) : [];
  for (const entry of transcriptFiles) {
    const full = path.join(transcriptDir, String(entry));
    if (!fs.statSync(full).isFile()) continue;
    assert.equal(
      fs.readFileSync(full, "utf8").includes(SMTP_PASSWORD),
      false,
      `no file of the Session carries the password (${String(entry)})`,
    );
  }

  // -- a restart does not resend anything that was already sent ------------
  const before = mails(mailFile).length;
  const beforePasswords = await notificationsOf(daemon, session.id);
  await daemon.stop();
  const restarted = await startDaemonProcess({
    home,
    env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_MAIL_TRANSPORT: `jsonl:${mailFile}` },
  });
  t.after(async () => {
    await restarted.stop();
  });
  // Nothing is running, so nothing is recovered: the notifications are the same
  // records and no email is sent again.
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(mails(mailFile).length, before, "a restart sends no notification again");
  const afterPasswords = await notificationsOf(restarted, session.id);
  assert.deepEqual(
    afterPasswords.map((entry) => [entry.id, entry.kind, entry.delivery.status]),
    beforePasswords.map((entry) => [entry.id, entry.kind, entry.delivery.status]),
  );
  assert.equal(
    (await getJson(`${restarted.url}/api/notices`, restarted.token)).body !== null &&
      ((await getJson(`${restarted.url}/api/notices`, restarted.token)).body as { notices: unknown[] }).notices.length,
    0,
    "a clean shutdown and restart raise no crash notice",
  );
  const restartedSettings = (await getJson(`${restarted.url}/api/settings`, restarted.token)).body as {
    smtp: { operatorEmail: string; enabled: boolean; hasPassword: boolean };
  };
  assert.equal(restartedSettings.smtp.operatorEmail, OWNER);
  assert.equal(restartedSettings.smtp.enabled, true);
  assert.equal(restartedSettings.smtp.hasPassword, true);
});

test("no transport: the delivery is recorded as skipped, never attempted, and the Session is unaffected", async (t) => {
  const dir = tempDir(t, "pat-a-mat-ntf-skip-");
  const home = path.join(dir, "home");
  fs.mkdirSync(home, { recursive: true });
  const mailFile = path.join(dir, "mail.jsonl");
  const scriptFile = writeScript(dir, "faux-script.json", approvalScript("Nothing sent", "Nothing was emailed."));
  // `PAT_A_MAT_MAIL_TRANSPORT=none`: no transport at all.
  const daemon = await startDaemonProcess({
    home,
    env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_MAIL_TRANSPORT: "none" },
  });
  t.after(async () => {
    await daemon.stop();
    removeTestHome(home);
  });
  await configureMail(daemon);

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "No transport is configured",
    model: "faux/m1",
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);
  const finished = await waitForStatus(daemon, session.id, ["completed", "failed"]);
  assert.equal(finished.status, "completed", "the Session completes whatever the mail transport does");
  const listed = await notificationsOf(daemon, session.id);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.kind, "session_finished");
  assert.equal(listed[0]?.delivery.status, "skipped");
  assert.match(listed[0]?.delivery.error ?? "", /no mail transport|none/i);
  assert.deepEqual(listed[0]?.delivery.recipients, [OWNER], "the recipients are still recorded");
  assert.equal(fs.existsSync(mailFile), false);
  assert.equal(daemon.output().includes(SMTP_PASSWORD), false);
});

test("SMTP settings without a password record a skipped delivery and never attempt a connection", async (t) => {
  const dir = tempDir(t, "pat-a-mat-ntf-nopw-");
  const home = path.join(dir, "home");
  fs.mkdirSync(home, { recursive: true });
  const scriptFile = writeScript(dir, "faux-script.json", approvalScript("No password", "No email went out."));
  // No PAT_A_MAT_MAIL_TRANSPORT at all: the real transport is resolved from
  // the settings, which name a port nothing listens on — so an attempted
  // connection would be recorded as `failed`, not `skipped`.
  const daemon = await startDaemonProcess({ home, env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  t.after(async () => {
    await daemon.stop();
    removeTestHome(home);
  });
  const saved = await putJson(`${daemon.url}/api/settings`, daemon.token, {
    smtp: { enabled: true, host: "127.0.0.1", port: 1, secure: false, username: OWNER, from: OWNER, operatorEmail: OWNER },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal((saved.body as { smtp: { hasPassword: boolean } }).smtp.hasPassword, false, "no password is stored yet");

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "No SMTP password",
    model: "faux/m1",
    autoApproveFinal: true,
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);
  await waitForStatus(daemon, session.id, ["completed", "failed"]);
  const listed = await notificationsOf(daemon, session.id);
  assert.equal(listed[0]?.delivery.status, "skipped", "no connection was attempted: the password is missing");
  assert.match(listed[0]?.delivery.error ?? "", /SMTP_PASSWORD/);
});

test("the crash notice goes to the Owner only, once per unclean run, while a clean restart raises none", async (t) => {
  const dir = tempDir(t, "pat-a-mat-ntf-crash-");
  const home = path.join(dir, "home");
  fs.mkdirSync(home, { recursive: true });
  const mailFile = path.join(dir, "mail.jsonl");
  const env = { PAT_A_MAT_MAIL_TRANSPORT: `jsonl:${mailFile}` };

  // 1. A first start on a fresh data directory: no crash notice.
  const first = await startDaemonProcess({ home, env });
  await configureMail(first);
  assert.equal(((await getJson(`${first.url}/api/notices`, first.token)).body as { notices: unknown[] }).notices.length, 0);
  assert.equal((await inboxOf(first)).count, 0);
  // A clean SIGTERM shutdown...
  await first.stop();
  // ...and the restart after it: still no crash notice, no email.
  const second = await startDaemonProcess({ home, env });
  t.after(async () => {
    await second.stop();
    removeTestHome(home);
  });
  assert.equal(
    ((await getJson(`${second.url}/api/notices`, second.token)).body as { notices: unknown[] }).notices.length,
    0,
    "a clean shutdown leaves no running marker, so the restart is not a crash",
  );
  assert.equal(mails(mailFile).length, 0);

  // 2. SIGKILL: the marker is left behind, and the next start raises one notice.
  await second.crash();
  const third = await startDaemonProcess({ home, env });
  t.after(async () => {
    await third.stop();
  });
  const notices = (await getJson(`${third.url}/api/notices`, third.token)).body as {
    notices: Array<{ id: string; kind: string; title: string; sessionId: string | null; message: string }>;
  };
  assert.equal(notices.notices.length, 1, "one crash notice for the one unclean run");
  const crash = notices.notices[0];
  assert.ok(crash !== undefined);
  assert.equal(crash.kind, "crash");
  assert.equal(crash.sessionId, null, "the crash notice is about the Factory, not one Session");
  assert.match(crash.title, /stopped unexpectedly/i);
  assert.match(crash.message, /did not shut down cleanly/);
  const inbox = await inboxOf(third);
  assert.equal(inbox.count, 1);
  assert.equal(inbox.items[0]?.kind, "crash");
  assert.equal(inbox.items[0]?.dismissible, true);

  // The crash email: the Owner's address only.
  const crashMail = await waitForMail(mailFile, "the crash email", (mail) =>
    mail.subject.includes("stopped unexpectedly"),
  );
  assert.deepEqual(crashMail.to, [OWNER], "the crash notice goes to the Owner only");
  assert.equal(mails(mailFile).filter((mail) => mail.subject.includes("stopped unexpectedly")).length, 1);
  await waitFor(
    "the crash notification's delivery to settle",
    async () => {
      const list = (await getJson(`${third.url}/api/notifications`, third.token)).body as {
        notifications: Notification[];
      };
      const entry = list.notifications.find((candidate) => candidate.kind === "crash");
      return entry?.delivery.status === "sent" ? true : null;
    },
    { timeoutMs: 30_000, intervalMs: 50 },
  );

  // The Operator dismisses it from the inbox.
  const dismissed = await postJson(
    `${third.url}/api/inbox/${encodeURIComponent(inbox.items[0]?.id ?? "")}/dismiss`,
    third.token,
    {},
  );
  assert.equal(dismissed.status, 200, JSON.stringify(dismissed.body));
  assert.equal((await inboxOf(third)).count, 0);
  const afterDismiss = (await getJson(`${third.url}/api/notices`, third.token)).body as {
    notices: Array<{ readAt: string | null }>;
  };
  assert.notEqual(afterDismiss.notices[0]?.readAt, null, "the notice is marked read");

  // 3. A clean shutdown and another start: the crash notice is not raised again.
  const sentBefore = mails(mailFile).length;
  await third.stop();
  const fourth = await startDaemonProcess({ home, env });
  t.after(async () => {
    await fourth.stop();
  });
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(mails(mailFile).length, sentBefore, "no second crash email");
  const noticesAgain = (await getJson(`${fourth.url}/api/notices`, fourth.token)).body as {
    notices: Array<{ id: string; kind: string }>;
  };
  assert.equal(noticesAgain.notices.length, 1, "still the one crash notice from the one unclean run");
  assert.equal((await inboxOf(fourth)).count, 0, "and it stays dismissed");
});

test("a crash while a Session waits for Final approval recovers it without a second email", async (t) => {
  const dir = tempDir(t, "pat-a-mat-ntf-resume-");
  const home = path.join(dir, "home");
  fs.mkdirSync(home, { recursive: true });
  const mailFile = path.join(dir, "mail.jsonl");
  const scriptFile = writeScript(
    dir,
    "faux-script.json",
    approvalScript("Recovered result", "The report of the recovered Session."),
  );
  const env = { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_MAIL_TRANSPORT: `jsonl:${mailFile}` };
  const daemon = await startDaemonProcess({ home, env });
  t.after(async () => {
    await daemon.stop();
    removeTestHome(home);
  });
  await configureMail(daemon);

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "Wait for Final approval across a crash",
    model: "faux/m1",
    recipients: [ALICE, BOB],
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);
  const awaiting = await waitForStatus(daemon, session.id, ["awaiting_final_approval", "failed"]);
  assert.equal(awaiting.status, "awaiting_final_approval", `the Session failed: ${awaiting.error ?? ""}`);
  await waitForMail(mailFile, "the Final approval email", (mail) => mail.subject.includes("Final approval needed"));
  await waitFor(
    "the notification's delivery to settle before the crash",
    async () => {
      const list = await notificationsOf(daemon, session.id);
      return list[0]?.delivery.status === "sent" ? true : null;
    },
    { timeoutMs: 30_000, intervalMs: 50 },
  );

  // The daemon is killed while the Session waits; its calibration run replays
  // the transcript into `awaiting_final_approval` again.
  await daemon.crash();
  const restarted = await startDaemonProcess({ home, env });
  t.after(async () => {
    await restarted.stop();
  });
  const recovered = await waitForStatus(restarted, session.id, ["awaiting_final_approval", "failed", "completed"]);
  assert.equal(recovered.status, "awaiting_final_approval", `the recovered Session failed: ${recovered.error ?? ""}`);
  // Give any (wrong) second email time to be written.
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  assert.equal(
    mails(mailFile).filter((mail) => mail.subject.includes("Final approval needed")).length,
    1,
    "the recovery into awaiting_final_approval sends no second Final approval email",
  );
  const recoveredNotifications = await notificationsOf(restarted, session.id);
  assert.deepEqual(
    recoveredNotifications.map((entry) => entry.kind),
    ["final_approval_needed"],
    "one notification for the one transition",
  );
  assert.equal(recoveredNotifications[0]?.delivery.status, "sent");
  // The crash itself is one owner-only notice, with its own email.
  const crashMails = mails(mailFile).filter((mail) => mail.subject.includes("stopped unexpectedly"));
  assert.equal(crashMails.length, 1, "one crash notice for the unclean run");
  assert.deepEqual(crashMails[0]?.to, [OWNER], "the crash notice goes to the Owner only");
  const inbox = await inboxOf(restarted);
  assert.deepEqual(
    inbox.items.map((item) => item.kind).sort(),
    ["crash", "final_approval_needed"],
    "the inbox holds the Final approval item and the crash notice",
  );
  assert.equal(inbox.count, 2);

  // Approving the recovered Session sends exactly one finish email.
  const approved = await postJson(`${restarted.url}/api/sessions/${session.id}/final-approval`, restarted.token, {});
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  await waitForStatus(restarted, session.id, ["completed"]);
  const finishMail = await waitForMail(mailFile, "the finish email", (mail) => mail.subject.includes("Session finished"));
  assert.deepEqual(finishMail.to, [ALICE, BOB]);
  assert.match(finishMail.text, /Summary: Recovered result/);
  assert.equal(mails(mailFile).filter((mail) => mail.subject.includes("Session finished")).length, 1);
});

test("a crash mid-Session resumes it and notifies once for the transition it reaches", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-ntf-mid-"));
  const home = path.join(dir, "home");
  fs.mkdirSync(home, { recursive: true });
  const mailFile = path.join(dir, "mail.jsonl");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      // A slow first turn: the Session is still working when it is paused and
      // the daemon is killed.
      worker: [
        { text: "Thinking about it.", delayMs: 1_500 },
        {
          text: "Submitting.",
          toolCalls: [{ name: "submit_result", arguments: { summary: "Worked across a crash", report: "Done after the crash." } }],
        },
      ],
      reviewer: [
        { text: "Accepted.", toolCalls: [{ name: "accept_result", arguments: { feedback: "ok", verification: [] } }] },
      ],
    },
  });
  const env = { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_MAIL_TRANSPORT: `jsonl:${mailFile}` };
  // One cleanup hook for everything (the daemons, then the data directory with
  // its views unmounted, then the temp tree): a mounted Sandbox view cannot be
  // deleted underneath itself.
  const handles: DaemonHandle[] = [];
  t.after(async () => {
    for (const handle of handles) await handle.stop();
    removeTestHome(home);
    removeTestHome(dir);
  });
  const start = async (): Promise<DaemonHandle> => {
    const handle = await startDaemonProcess({ home, env });
    handles.push(handle);
    return handle;
  };
  const daemon = await start();
  await configureMail(daemon);

  const launched = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "A Session crashed in the middle",
    model: "faux/m1",
    recipients: [CAROL],
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const session = sessionOf(launched.body);
  await waitForStatus(daemon, session.id, ["worker_working"]);
  // Pause while it works, so nothing moves while the daemon is dead.
  const paused = await postJson(`${daemon.url}/api/sessions/${session.id}/pause`, daemon.token, {});
  assert.equal(paused.status, 200, JSON.stringify(paused.body));
  assert.equal(sessionOf(paused.body).pauseReason, "operator", "the Operator's own pause is recorded as such");
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  assert.equal(mails(mailFile).length, 0, "no notification yet: the Session has not reached a transition");
  assert.equal((await inboxOf(daemon)).count, 0, "an Operator's own pause is not a blocked Session");

  // The daemon dies; the restart recovers the paused Session where it stopped.
  await daemon.crash();
  const restarted = await start();
  await waitFor(
    "the recovered Session to be back in the store",
    async () => ((await getJson(`${restarted.url}/api/sessions/${session.id}`, restarted.token)).status === 200 ? true : null),
    { timeoutMs: 30_000, intervalMs: 100 },
  );
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(
    mails(mailFile).filter((mail) => mail.subject.includes("Final approval needed")).length,
    0,
    "a recovered paused Session notifies nobody until it reaches a transition",
  );

  // Resuming carries on to Final approval: exactly one email, to its recipients.
  const resumed = await postJson(`${restarted.url}/api/sessions/${session.id}/resume`, restarted.token, {});
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  const awaiting = await waitForStatus(restarted, session.id, ["awaiting_final_approval", "failed"]);
  assert.equal(awaiting.status, "awaiting_final_approval", `the resumed Session failed: ${awaiting.error ?? ""}`);
  const mail = await waitForMail(mailFile, "the Final approval email", (candidate) =>
    candidate.subject.includes("Final approval needed"),
  );
  assert.deepEqual(mail.to, [CAROL], "exactly the Session's recipient");
  assert.match(mail.text, /Summary: Worked across a crash/);
  await new Promise((resolve) => setTimeout(resolve, 800));
  assert.equal(
    mails(mailFile).filter((candidate) => candidate.subject.includes("Final approval needed")).length,
    1,
    "one Final approval email across the crash and the recovery",
  );
  const notifications = await notificationsOf(restarted, session.id);
  assert.deepEqual(notifications.map((entry) => entry.kind), ["final_approval_needed"]);
  // The crash itself raised its own single owner-only notice.
  assert.equal(mails(mailFile).filter((candidate) => candidate.subject.includes("stopped unexpectedly")).length, 1);
});
