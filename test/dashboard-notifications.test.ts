/**
 * The Dashboard's side of notifications (ticket 15), in a real browser against
 * a real in-process daemon: the settings page, the launch form's recipients,
 * the needs-you inbox, and the **browser notifications**.
 *
 * The browser's own `Notification` class is replaced by a stub through
 * `page.addInitScript`, so the page's calls are recorded instead of reaching
 * the operating system (a browser notification is the browser's job; what this
 * file proves is that the Dashboard asks for the right ones). Permission is
 * granted by the stub the way a browser would answer `requestPermission()`.
 *
 * The mail goes to the test-only JSONL transport (`PAT_A_MAT_MAIL_TRANSPORT`),
 * so no SMTP server is contacted: the Gmail preset's values are asserted on
 * the form, and the settings are then saved pointing at a closed local port
 * (`127.0.0.1:1`), so even a mistake in the transport choice could not reach
 * Gmail. The disk guard is driven by a fake free-space probe, as in
 * `test/disk-guard-e2e.test.ts`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { chromium, type Page } from "playwright";

import { startDaemon } from "../src/daemon/server.ts";
import type { FreeSpaceProbe } from "../src/storage/disk.ts";
import type { InboxResponse, Notification, Settings, SmtpSettings } from "../src/schema.ts";
import { getJson, postJson, putJson, removeTestHome, completeSetup, TEST_DISK_GUARD_ENV } from "./helpers/daemon.ts";
import { writeScript } from "./helpers/session.ts";

const GiB = 1024 ** 3;
const OWNER = "owner@example.com";
const DAVE = "dave@example.com";
const SMTP_PASSWORD = "dashboard-smtp-password-SENTINEL-43210";

/**
 * A temp directory for one test. It is **not** removed by a hook of its own:
 * the daemon's cleanup hook (which closes the daemon and unmounts its views
 * first) removes the whole tree, because a mounted Sandbox view cannot be
 * deleted underneath itself.
 */
function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function fakeProbe(freeBytes: number): FreeSpaceProbe & { set(bytes: number): void } {
  let free = freeBytes;
  return {
    freeBytes: () => free,
    totalBytes: () => 500 * GiB,
    set(bytes: number): void {
      free = bytes;
    },
  };
}

/**
 * The stub the page runs instead of the browser's own `Notification`: it
 * records every notification (and keeps the instance, so a test can click it
 * the way a person would) and answers `requestPermission()` as a browser that
 * was just asked would.
 */
const NOTIFICATION_STUB = `
window.__browserNotifications = [];
window.__notificationInstances = [];
class StubNotification {
  constructor(title, options) {
    this.title = title;
    this.options = options || {};
    this.onclick = null;
    this.closed = false;
    window.__browserNotifications.push({ title: title, body: this.options.body || "", tag: this.options.tag || "" });
    window.__notificationInstances.push(this);
  }
  close() { this.closed = true; }
}
StubNotification.permission = "granted";
StubNotification.requestPermission = function () { return Promise.resolve("granted"); };
window.Notification = StubNotification;
`;

interface BrowserNotification {
  title: string;
  body: string;
  tag: string;
}

/** Every browser notification the stubbed Notification recorded so far. */
async function browserNotifications(page: Page): Promise<BrowserNotification[]> {
  return (await page.evaluate("window.__browserNotifications || []")) as BrowserNotification[];
}

/** Wait until the stubbed Notification holds a notification whose title matches. */
async function waitForBrowserNotification(page: Page, pattern: RegExp): Promise<BrowserNotification> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const found = (await browserNotifications(page)).find((entry) => pattern.test(entry.title));
    if (found !== undefined) return found;
    if (Date.now() > deadline) {
      throw new Error(
        `timed out waiting for a browser notification matching ${String(pattern)}; saw ` +
          JSON.stringify((await browserNotifications(page)).map((entry) => entry.title)),
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Poll until `probe` returns something other than null. */
async function until<T>(what: string, probe: () => Promise<T | null>, timeoutMs = 60_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== null) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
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
  await page.locator('[data-testid="connection-status"][data-status="live"]').waitFor({ timeout: 60_000 });
}

/** The two-turn faux script of a Session that reaches Final approval. */
function approvalScript(summary: string): { agents: Record<string, unknown[]> } {
  return {
    agents: {
      worker: [
        {
          text: "Submitting.",
          toolCalls: [{ name: "submit_result", arguments: { summary, report: `Report: ${summary}`, artifacts: [] } }],
        },
      ],
      reviewer: [
        { text: "Accepted.", toolCalls: [{ name: "accept_result", arguments: { feedback: "ok", verification: [] } }] },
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

function mails(file: string): MailLine[] {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as MailLine);
}

test("the Gmail preset, the write-only SMTP password, the launch recipients, the inbox and browser notifications", async (t) => {
  const dir = tempDir("pat-a-mat-dash-ntf-");
  const home = path.join(dir, "home");
  fs.mkdirSync(home, { recursive: true });
  const mailFile = path.join(dir, "mail.jsonl");
  const scriptFile = writeScript(dir, "faux-script.json", approvalScript("Dashboard result"));
  const token = "pat_dashboard-ntf-token";
  const daemon = await startDaemon({
    home,
    port: 0,
    env: {
      ...process.env,
      ...TEST_DISK_GUARD_ENV,
      PAT_A_MAT_FAUX_SCRIPT: scriptFile,
      PAT_A_MAT_MAIL_TRANSPORT: `jsonl:${mailFile}`,
      PAT_A_MAT_TOKEN: token,
    },
    log: () => {},
  });
  t.after(async () => {
    await daemon.close();
    removeTestHome(home);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.addInitScript({ content: NOTIFICATION_STUB });
  await unlock(page, daemon.url, token);

  // -- the settings page: the Gmail preset and the write-only password ----
  await page.getByTestId("nav-settings").click();
  await page.getByTestId("smtp-operator-email").waitFor({ timeout: 60_000 });
  await page.getByTestId("smtp-operator-email").fill(OWNER);
  await page.getByTestId("gmail-preset").click();
  assert.equal(await page.getByTestId("smtp-host").inputValue(), "smtp.gmail.com", "the preset fills the server");
  assert.equal(await page.getByTestId("smtp-port").inputValue(), "465", "the preset fills the implicit-TLS port");
  assert.equal(await page.getByTestId("smtp-secure").isChecked(), true, "the preset turns implicit TLS on");
  assert.equal(await page.getByTestId("smtp-username").inputValue(), OWNER, "the preset uses the address as the username");
  assert.equal(await page.getByTestId("smtp-from").inputValue(), OWNER, "the preset uses the address as the From");

  // Point the server at a closed local port before saving: no test may ever
  // reach a real SMTP server.
  await page.getByTestId("smtp-host").fill("127.0.0.1");
  await page.getByTestId("smtp-port").fill("1");
  await page.getByTestId("smtp-secure").uncheck();
  await page.getByTestId("smtp-enabled").check();
  assert.equal(await page.getByTestId("smtp-password").inputValue(), "", "the password field starts empty");
  await page.getByTestId("smtp-password").fill(SMTP_PASSWORD);
  await page.getByTestId("save-settings").click();
  await page.getByTestId("settings-saved").waitFor({ timeout: 60_000 });

  // The password is gone from the page — write-only — and a Secret is stored.
  assert.equal(await page.getByTestId("smtp-password").inputValue(), "", "the password field is cleared on save");
  assert.equal(await page.getByTestId("smtp-password").getAttribute("data-has-password"), "true");
  const settings = (await getJson(`${daemon.url}/api/settings`, token)).body as Settings;
  assert.equal(JSON.stringify(settings).includes(SMTP_PASSWORD), false, "no API response carries the password");
  assert.equal(settings.smtp.enabled, true);
  assert.equal(settings.smtp.host, "127.0.0.1");
  assert.equal(settings.smtp.port, 1);
  assert.equal(settings.smtp.secure, false);
  assert.equal(settings.smtp.operatorEmail, OWNER);
  assert.equal(settings.smtp.hasPassword, true, "only that a password is stored is reported");
  const secrets = (await getJson(`${daemon.url}/api/secrets`, token)).body as { secrets: Array<{ name: string }> };
  assert.equal(secrets.secrets.some((entry) => entry.name === "SMTP_PASSWORD"), true);
  assert.equal(JSON.stringify(secrets).includes(SMTP_PASSWORD), false);
  // A reload shows the stored settings and still no password.
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByTestId("smtp-operator-email").waitFor({ timeout: 60_000 });
  await page.getByTestId("smtp-host").fill("127.0.0.1"); // the reload lands on the overview; go back to settings
  await page.goto(`${daemon.url}/#/settings`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("smtp-operator-email").waitFor({ timeout: 60_000 });
  assert.equal(await page.getByTestId("smtp-password").inputValue(), "", "the password is never shown again");
  assert.equal(await page.getByTestId("smtp-operator-email").inputValue(), OWNER);

  // -- the inbox page: turn browser notifications on ------------------------
  await page.getByTestId("nav-inbox").click();
  await page.getByTestId("inbox-empty").waitFor({ timeout: 60_000 });
  assert.equal(await page.getByTestId("inbox-count").textContent(), "Nothing needs you");
  await page.getByTestId("enable-browser-notifications").click();
  await page.locator('[data-testid="browser-notifications-status"][data-state="on"]').waitFor({ timeout: 60_000 });

  // -- the launch form: the recipients field, defaulting to the Operator -----
  await page.getByTestId("nav-sessions").click();
  await page.getByTestId("nav-launch").click();
  const prompt = page.getByTestId("launch-prompt");
  await prompt.waitFor({ timeout: 60_000 });
  // The launch form reads the setting when it opens: wait for it to arrive.
  await until("the recipients placeholder to show the Operator's address", async () =>
    (await page.getByTestId("launch-recipients").getAttribute("placeholder")) === OWNER ? true : null,
  );
  assert.equal((await page.getByTestId("launch-recipients-default").textContent()) ?? "", OWNER);
  assert.equal(await page.getByTestId("smtp-password").count(), 0, "the settings password is not on the overview");

  await prompt.fill("Dashboard notifications run");
  await page.getByTestId("launch-model").fill("faux/m1");
  await page.getByTestId("launch-recipients").fill(DAVE);
  await page.getByRole("button", { name: "Launch" }).click();

  // The one-shot Session opens its transcript page; the Session waits for
  // Final approval, and a browser notification says so.
  await page
    .getByTestId("session-status")
    .filter({ hasText: /awaiting final approval/i })
    .first()
    .waitFor({ timeout: 60_000 });
  const approvalNote = await waitForBrowserNotification(page, /^Final approval needed: Dashboard notifications run$/);
  assert.match(approvalNote.body, /waiting for your Final approval/);
  assert.notEqual(approvalNote.tag, "", "the notification's id is the tag, so the browser can replace it");

  // Clicking the notification opens the Session it is about and closes it.
  const sessionId = (await page.url()).split("/agents/")[0]?.split("/sessions/")[1] ?? "";
  assert.notEqual(sessionId, "", `the transcript page's URL names the Session (${page.url()})`);
  await page.evaluate(`window.location.hash = "#/sessions"`);
  await page.evaluate(
    `(() => { const instance = window.__notificationInstances.find((entry) => entry.title === ${JSON.stringify(approvalNote.title)});
       if (instance && typeof instance.onclick === "function") instance.onclick(); })()`,
  );
  await until("the notification's click to open its Session", async () =>
    (await page.url()).includes(`#/sessions/${sessionId}`) ? true : null,
  );
  assert.equal(
    (await page.evaluate(
      `(() => { const instance = window.__notificationInstances.find((entry) => entry.title === ${JSON.stringify(approvalNote.title)});
         return instance ? instance.closed === true : false; })()`,
    )) as boolean,
    true,
    "the notification closes itself once it was clicked",
  );
  await page.getByTestId("session-status").first().waitFor({ timeout: 60_000 });

  // The header badge counts it, and the Session's recipients are shown.
  await until("the inbox badge to show one item", async () =>
    (await page.getByTestId("inbox-badge").getAttribute("data-count")) === "1" ? true : null,
  );
  assert.equal(await page.getByTestId("session-recipient").first().textContent(), DAVE);

  // The Final approval email went to exactly the Session's recipient.
  await until("the Final approval email", async () =>
    mails(mailFile).some((mail) => mail.subject.includes("Final approval needed")) ? true : null,
  );
  const approvalMail = mails(mailFile).find((mail) => mail.subject.includes("Final approval needed"));
  assert.deepEqual(approvalMail?.to, [DAVE], "exactly the launch's recipient, not the Operator");
  assert.match(approvalMail?.text ?? "", /Summary: Dashboard result/);

  // -- the inbox: give Final approval from the inbox item -------------------
  await page.getByTestId("inbox-badge").click();
  await page.getByTestId("inbox-item").waitFor({ timeout: 60_000 });
  assert.equal((await page.getByTestId("inbox-count").textContent()) ?? "", "1 item needs you");
  assert.equal(await page.getByTestId("inbox-item").getAttribute("data-kind"), "final_approval_needed");
  assert.match((await page.getByTestId("inbox-item-title").textContent()) ?? "", /Final approval needed/);
  await page.getByTestId("inbox-give-final-approval").click();
  await page.getByTestId("inbox-empty").waitFor({ timeout: 60_000 });
  assert.equal(await page.getByTestId("inbox-count").textContent(), "Nothing needs you");
  const finishNote = await waitForBrowserNotification(page, /^Session finished: Dashboard notifications run$/);
  assert.match(finishNote.body, /completed/);
  await until("the inbox badge to go back to zero", async () =>
    (await page.getByTestId("inbox-badge").getAttribute("data-count")) === "0" ? true : null,
  );
  await until("the Session finished email", async () =>
    mails(mailFile).some((mail) => mail.subject.includes("Session finished")) ? true : null,
  );
  const finishMail = mails(mailFile).find((mail) => mail.subject.includes("Session finished"));
  assert.deepEqual(finishMail?.to, [DAVE]);
  assert.match(finishMail?.text ?? "", /Summary: Dashboard result/);
  assert.equal(
    mails(mailFile).some((mail) => mail.to.includes(OWNER)),
    false,
    "no owner copy of a Session's notifications",
  );

  // -- a failed Session: its own browser notification ------------------------
  writeScript(dir, "faux-script.json", { agents: { worker: [], reviewer: [] } });
  const failing = await postJson(`${daemon.url}/api/sessions`, token, {
    prompt: "A Session that fails in the Dashboard",
    model: "faux/m1",
  });
  assert.equal(failing.status, 201, JSON.stringify(failing.body));
  const failedNote = await waitForBrowserNotification(page, /^Session failed: A Session that fails in the Dashboard$/);
  assert.match(failedNote.body, /failed/);

  // Every browser notification is recorded, and none carries the password.
  assert.equal(JSON.stringify(await browserNotifications(page)).includes(SMTP_PASSWORD), false);
  assert.equal(fs.readFileSync(mailFile, "utf8").includes(SMTP_PASSWORD), false);
});

test("the disk guard and crash notices reach the Owner only, and the inbox clears a blocked Session when it is resumed", async (t) => {
  const dir = tempDir("pat-a-mat-dash-guard-");
  const home = path.join(dir, "home");
  fs.mkdirSync(home, { recursive: true });
  const mailFile = path.join(dir, "mail.jsonl");
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      // A slow first turn: the Session is still working when the guard crosses.
      worker: [
        { text: "Thinking about it.", delayMs: 2_000 },
        {
          text: "Submitting.",
          toolCalls: [{ name: "submit_result", arguments: { summary: "Resumed and done", report: "Done after resuming." } }],
        },
      ],
      reviewer: [
        { text: "Accepted.", toolCalls: [{ name: "accept_result", arguments: { feedback: "ok", verification: [] } }] },
      ],
    },
  });
  const traceFile = path.join(dir, "faux-trace.jsonl");
  const token = "pat_dashboard-guard-token";
  const probe = fakeProbe(50 * GiB);
  const daemon = await startDaemon({
    home,
    port: 0,
    // No TEST_DISK_GUARD_ENV here: this daemon is handed a fake free-space
    // probe, so the guard compares against the real threshold the test sets.
    env: {
      ...process.env,
      PAT_A_MAT_FAUX_SCRIPT: scriptFile,
      PAT_A_MAT_FAUX_TRACE: traceFile,
      PAT_A_MAT_MAIL_TRANSPORT: `jsonl:${mailFile}`,
      PAT_A_MAT_TOKEN: token,
    },
    log: () => {},
    freeSpace: probe,
    diskGuardIntervalMs: 150,
  });
  t.after(async () => {
    await daemon.close();
    removeTestHome(home);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  // The notification settings: the Owner's address and the test fake transport.
  const saved = await putJson(`${daemon.url}/api/settings`, token, {
    smtp: { enabled: true, host: "127.0.0.1", port: 1, secure: false, from: OWNER, username: OWNER, operatorEmail: OWNER },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal((saved.body as { smtp: SmtpSettings }).smtp.operatorEmail, OWNER);

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.addInitScript({ content: NOTIFICATION_STUB });
  await unlock(page, daemon.url, token);
  await page.getByTestId("nav-inbox").click();
  await page.getByTestId("enable-browser-notifications").click();
  await page.locator('[data-testid="browser-notifications-status"][data-state="on"]').waitFor({ timeout: 60_000 });

  // A Session that is still working: its recipients are the Owner's default.
  const launched = await postJson(`${daemon.url}/api/sessions`, token, {
    prompt: "A Session the disk guard will block",
    model: "faux/m1",
  });
  assert.equal(launched.status, 201, JSON.stringify(launched.body));
  const sessionId = (launched.body as { id: string }).id;
  await until("the Session to be working", async () => {
    const session = (await getJson(`${daemon.url}/api/sessions/${sessionId}`, token)).body as { status: string };
    return session.status === "worker_working" ? true : null;
  });

  // The threshold is crossed: the guard pauses the working Session.
  probe.set(1 * GiB);
  const blocked = await until("the Session to be paused by the disk guard", async () => {
    const response = await getJson(`${daemon.url}/api/sessions/${sessionId}`, token);
    const session = response.body as { paused: boolean; pauseReason: string | null };
    return session.paused && session.pauseReason === "disk_guard" ? session : null;
  });
  assert.equal(blocked.pauseReason, "disk_guard");

  // The inbox: the disk guard's own notice and the blocked Session.
  const diskGuardNote = await waitForBrowserNotification(page, /^Free disk space is below the threshold$/);
  assert.match(diskGuardNote.body, /below the threshold/);
  const blockedNote = await waitForBrowserNotification(page, /^Session blocked: A Session the disk guard will block$/);
  assert.match(blockedNote.body, /disk guard/);
  await until("both inbox items", async () => {
    const inbox = (await getJson(`${daemon.url}/api/inbox`, token)).body as InboxResponse;
    const kinds = inbox.items.map((item) => item.kind).sort();
    return kinds.length === 2 && kinds[0] === "disk_guard" && kinds[1] === "session_blocked" ? inbox : null;
  });
  await page.getByTestId("inbox-item").first().waitFor({ timeout: 60_000 });
  assert.equal(await page.getByTestId("inbox-item").count(), 2);
  assert.equal((await page.getByTestId("inbox-count").textContent()) ?? "", "2 items need you");

  // The disk guard notifies the Owner only — never a Session's recipients.
  await until("the disk guard email", async () =>
    mails(mailFile).some((mail) => mail.subject.includes("Free disk space is below the threshold")) ? true : null,
  );
  const guardMail = mails(mailFile).find((mail) => mail.subject.includes("Free disk space is below the threshold"));
  assert.deepEqual(guardMail?.to, [OWNER], "the disk guard's notice goes to the Owner only");
  const blockedMail = mails(mailFile).find((mail) => mail.subject.includes("Session blocked"));
  assert.deepEqual(blockedMail?.to, [OWNER], "a disk-guard block notifies the Owner only");
  assert.match(guardMail?.text ?? "", /Nothing resumes on its own/);

  // The Owner dismisses the disk guard's notice: it leaves the inbox.
  const guardItem = page.locator('[data-testid="inbox-item"][data-kind="disk_guard"]');
  await guardItem.getByTestId("inbox-dismiss").click();
  await until("the disk guard item to leave the inbox", async () => {
    const inbox = (await getJson(`${daemon.url}/api/inbox`, token)).body as InboxResponse;
    return inbox.items.length === 1 && inbox.items[0]?.kind === "session_blocked" ? true : null;
  });
  await until("the inbox page to show only the blocked Session", async () =>
    (await page.getByTestId("inbox-item").count()) === 1 ? true : null,
  );
  assert.equal(await page.getByTestId("inbox-item").getAttribute("data-kind"), "session_blocked");

  // Resuming the Session clears the blocked item; the Session carries on.
  const resumed = await postJson(`${daemon.url}/api/sessions/${sessionId}/resume`, token, {});
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  await page.getByTestId("inbox-empty").waitFor({ timeout: 60_000 });
  assert.equal(await page.getByTestId("inbox-count").textContent(), "Nothing needs you");
  let current = "";
  await until("the resumed Session to finish", async () => {
    const session = (await getJson(`${daemon.url}/api/sessions/${sessionId}`, token)).body as { status: string };
    current = session.status;
    return session.status === "awaiting_final_approval" || session.status === "failed" ? true : null;
  });
  assert.equal(current, "awaiting_final_approval", "the resumed Session carried on to Final approval");
  const resumedApproval = await waitForBrowserNotification(page, /^Final approval needed: A Session the disk guard will block$/);
  assert.match(resumedApproval.body, /Final approval/);

  // -- a crash notice (raised through the Factory: the unclean-shutdown
  //    detection itself is tested against a real SIGKILL in the e2e file) ----
  daemon.factory.raiseCrashNotice({ startedAt: new Date().toISOString(), pid: 4242 });
  const crashNote = await waitForBrowserNotification(page, /^The Factory stopped unexpectedly$/);
  assert.match(crashNote.body, /did not shut down cleanly/);
  const crashItem = page.locator('[data-testid="inbox-item"][data-kind="crash"]');
  await crashItem.waitFor({ timeout: 60_000 });
  await crashItem.getByTestId("inbox-dismiss").click();
  await until("the crash item to leave the inbox", async () => {
    const inbox = (await getJson(`${daemon.url}/api/inbox`, token)).body as InboxResponse;
    return inbox.items.every((item) => item.kind !== "crash") ? true : null;
  });
  // The crash notice is an owner-only notification with an owner-only email.
  await until("the crash email", async () =>
    mails(mailFile).some((mail) => mail.subject.includes("stopped unexpectedly")) ? true : null,
  );
  const crashMail = mails(mailFile).find((mail) => mail.subject.includes("stopped unexpectedly"));
  assert.deepEqual(crashMail?.to, [OWNER], "the crash notice goes to the Owner only");
  const notifications = (await getJson(`${daemon.url}/api/notifications`, token)).body as {
    notifications: Notification[];
  };
  const crash = notifications.notifications.find((entry) => entry.kind === "crash");
  assert.equal(crash?.sessionId, null);
  assert.deepEqual(crash?.delivery.recipients, [OWNER]);
  assert.equal(fs.readFileSync(mailFile, "utf8").includes(SMTP_PASSWORD), false);
});
