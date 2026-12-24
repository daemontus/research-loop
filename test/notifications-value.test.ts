/**
 * Notifications (ticket 15) at their own seams: the text a notification says,
 * the mail seam, the dedupe and the recipients — with no daemon and no SMTP
 * server.
 *
 * What this file proves:
 *
 * - a Session's title, which comes from its prompt, cannot inject a mail
 *   header: a prompt whose first line holds a newline and a forged `Bcc:` comes
 *   out as one line, and an address that is not a plain address is refused
 *   (`400 invalid_recipient`) before anything is created;
 * - the email carries the summary and the accepted result inline, inside the
 *   documented bound, and a Secret's value is redacted out of it;
 * - the transport resolution: the test-only `jsonl:` fake is chosen when it is
 *   selected, the SMTP settings need a password or the delivery is recorded as
 *   `skipped` (never attempted), and an unrecognised selection is no transport;
 * - one notification per transition: raising the same transition twice stores
 *   one record and sends one email;
 * - a failed transport is recorded as `failed` with its error and never fails
 *   the Session; a Session with no recipients is `skipped` with the reason;
 * - the needs-you inbox lists Final approvals, blocked Sessions and open owner
 *   notices, and clears them when the Session is approved, resumed or deleted.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { pauseAdvice, pauseLabel, pauseWhy } from "../src/notifications/pause-text.ts";
import { FactoryStore } from "../src/daemon/store.ts";
import { FactoryError } from "../src/errors.ts";
import {
  EMAIL_PATTERN,
  MAX_RESULT_REPORT_LENGTH,
  acceptedResultFromTranscript,
  approvalItemId,
  blockedItemId,
  clipText,
  emailAddressProblem,
  emailSubject,
  emailText,
  noticeItemId,
  notificationTitle,
  oneLine,
  resultFromHandoff,
  type AcceptedResult,
} from "../src/notifications/content.ts";
import {
  JsonlMailTransport,
  MAIL_TRANSPORT_ENV,
  RecordingMailTransport,
  SmtpMailTransport,
  resolveMailTransport,
  smtpConfigProblem,
} from "../src/notifications/mail.ts";
import { normalizeEmailRecipients, recipientsProblem } from "../src/notifications/recipients.ts";
import { NotificationService, toNotification } from "../src/notifications/service.ts";
import { readRunningMarker, removeRunningMarker, writeRunningMarker } from "../src/daemon/running-marker.ts";
import { DEFAULT_SMTP_SETTINGS, SettingsService } from "../src/settings.ts";
import { SecretsService } from "../src/secrets/service.ts";
import { SecretFile } from "../src/secrets/secrets-file.ts";
import { Factory } from "../src/sessions/manager.ts";
import { SMTP_PASSWORD_SECRET, type SmtpSettings } from "../src/schema.ts";

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function smtp(overrides: Partial<SmtpSettings> = {}): SmtpSettings {
  return {
    ...DEFAULT_SMTP_SETTINGS,
    enabled: true,
    host: "smtp.gmail.com",
    port: 465,
    secure: true,
    username: "operator@example.com",
    from: "operator@example.com",
    operatorEmail: "operator@example.com",
    ...overrides,
  };
}

const RESULT: AcceptedResult = {
  summary: "Wrote the report and verified it",
  report: "Wrote report.md with 12 findings.\nVerified the links with bash.",
  artifacts: ["report.md"],
};

test("a Session's title cannot inject a mail header, and an address that is not a plain address is refused", () => {
  // The prompt's first line holds a newline and a forged header attempt.
  const prompt = "Fix the parser\r\nBcc: attacker@evil.example\r\nCc: other@evil.example";
  const subject = emailSubject({
    kind: "final_approval_needed",
    title: prompt,
    sessionId: "ses_abc123",
    status: "awaiting_final_approval",
  });
  assert.equal(/[\r\n]/.test(subject), false, "the subject is one line");
  assert.equal(subject.includes("Bcc: attacker@evil.example"), true, "the text itself is part of the title");
  assert.equal(/\bBcc:/.test(subject.replace(/^\[pat-a-mat\] /, "")), true);
  // One line only: the forged header cannot start a new header because the
  // newline that would end the Subject line is gone.
  assert.equal(subject.split("\n").length, 1);
  assert.ok(subject.length <= 200);
  // A NUL and other control characters go too.
  assert.equal(oneLine("a\u0000b\u0007c\n\nd", 100), "a b c d");
  assert.equal(oneLine("x".repeat(300), 200).length, 200);
  // Title and message are one-liners as well.
  assert.equal(/[\r\n]/.test(notificationTitle({ kind: "session_finished", title: prompt })), false);

  // The recipients: a plain address only.
  assert.equal(emailAddressProblem("someone@example.com"), null);
  assert.equal(emailAddressProblem("first.last+tag@sub.example.co.uk"), null);
  for (const bad of [
    "Bcc: attacker@evil.example",
    "someone@example.com, attacker@evil.example",
    "Someone <someone@example.com>",
    "someone@example.com\nBcc: x@y.example",
    "someone@example.com\r\n",
    "not-an-address",
    "someone@localhost",
    "",
    "someone@example.com;other@example.com",
  ]) {
    assert.notEqual(emailAddressProblem(bad), null, `${JSON.stringify(bad)} is not a plain address`);
    assert.equal(EMAIL_PATTERN.test(bad), false);
  }
  assert.notEqual(recipientsProblem(["a@example.com", "bad"]), null);
  assert.notEqual(recipientsProblem(Array.from({ length: 21 }, (_, i) => `a${i}@example.com`)), null);
  assert.equal(recipientsProblem(["a@example.com", "b@example.com"]), null);
});

test("recipients resolve to the launch's list, or to the Operator's address, or to none", () => {
  assert.deepEqual(normalizeEmailRecipients(undefined, "op@example.com"), ["op@example.com"]);
  assert.deepEqual(normalizeEmailRecipients([], "op@example.com"), ["op@example.com"]);
  assert.deepEqual(normalizeEmailRecipients(undefined, ""), [], "no Operator address and no list: no recipients");
  assert.deepEqual(normalizeEmailRecipients(["a@example.com", "b@example.com"], "op@example.com"), [
    "a@example.com",
    "b@example.com",
  ]);
  assert.deepEqual(
    normalizeEmailRecipients(["a@example.com", "A@Example.com", "b@example.com"], "op@example.com"),
    ["a@example.com", "b@example.com"],
    "duplicates are dropped, order is kept",
  );
  // A bad address is a 400 invalid_recipient before anything is created.
  for (const bad of [["a@example.com", "Bcc: attacker@evil.example"], ["not-an-address"], "someone@example.com"]) {
    assert.throws(
      () => normalizeEmailRecipients(bad, "op@example.com"),
      (error: unknown) => {
        assert.ok(error instanceof FactoryError);
        assert.equal(error.status, 400);
        assert.equal(error.code, "invalid_recipient");
        return true;
      },
      `${JSON.stringify(bad)} is refused`,
    );
  }
});

test("the email carries the summary and the accepted result inline, inside the documented bound", () => {
  const subject = emailSubject({
    kind: "session_finished",
    title: "Fix the parser",
    sessionId: "ses_abc123",
  });
  assert.equal(subject, "[pat-a-mat] Session finished: Fix the parser (ses_abc123)");
  const text = emailText({
    kind: "session_finished",
    title: "Fix the parser",
    sessionId: "ses_abc123",
    status: "completed",
    model: "faux/m1",
    environment: "default",
    usage: {
      requests: 2,
      unpricedRequests: 0,
      tokens: { input: 1200, output: 300, cacheRead: 0, cacheWrite: 0, total: 1500 },
      costMicros: 50_000,
    },
    createdAt: "2026-01-01T00:00:00.000Z",
    result: RESULT,
  });
  assert.match(text, /Session:  ses_abc123/);
  assert.match(text, /Title:    Fix the parser/);
  assert.match(text, /Status:   completed/);
  assert.match(text, /Usage:    2 requests, 1,500 tokens, \$0\.05\./);
  assert.match(text, /Summary: Wrote the report and verified it/);
  assert.match(text, /Wrote report\.md with 12 findings\.\nVerified the links with bash\./);
  assert.match(text, /Artifacts:\n {2}- report\.md/);
  assert.ok(text.length < 4000, `a short result makes a short email (${text.length} characters)`);

  // A huge report is cut at the documented bound and the cut is marked.
  const huge = emailText({
    kind: "final_approval_needed",
    title: "A big one",
    sessionId: "ses_big",
    result: { ...RESULT, report: "y".repeat(MAX_RESULT_REPORT_LENGTH * 3) },
  });
  assert.ok(huge.length < MAX_RESULT_REPORT_LENGTH + 2000, `the bound holds (${huge.length} characters)`);
  assert.equal(huge.includes("…"), true, "the cut is marked");
  assert.equal(clipText("z".repeat(50), 10).length, 10);

  // A failed Session puts the error inline instead of a result.
  const failed = emailText({
    kind: "session_failed",
    title: "Fix the parser",
    sessionId: "ses_fail",
    status: "failed",
    reason: "the reviewer asked for changes 25 times",
    result: null,
  });
  assert.match(failed, /Error\n-----\nthe reviewer asked for changes 25 times/);
  assert.match(failed, /No result was submitted for this Session\./);
  // The kind-specific subject names the kind.
  assert.equal(
    emailSubject({ kind: "session_failed", title: "Fix the parser", sessionId: "ses_fail" }),
    "[pat-a-mat] Session failed: Fix the parser (ses_fail)",
  );
  assert.equal(
    emailSubject({ kind: "disk_guard", sessionId: null }),
    "[pat-a-mat] Free disk space is below the threshold",
  );
});

test("the accepted result comes from submit_result, in hand or read back from the transcript", (t) => {
  const fromHandoff = resultFromHandoff({ summary: "did it", report: "report text", artifacts: ["a.md", "", 7] });
  assert.deepEqual(fromHandoff, { summary: "did it", report: "report text", artifacts: ["a.md"] });
  assert.equal(resultFromHandoff({}).summary, "(no summary given)");

  // A transcript holding a submit_result call: the last one wins.
  const file = path.join(tempDir(t, "pat-a-mat-ntf-transcript-"), "transcript.jsonl");
  const lines = [
    { seq: 1, id: "e1", at: "t", sessionId: "s", agentId: "a", slot: "worker", role: "system", source: "system", message: {} },
    {
      seq: 2,
      id: "e2",
      at: "t",
      sessionId: "s",
      agentId: "a",
      slot: "worker",
      role: "assistant",
      source: "agent",
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", id: "c1", name: "submit_result", arguments: { summary: "first", report: "one", artifacts: [] } },
        ],
      },
    },
    {
      seq: 3,
      id: "e3",
      at: "t",
      sessionId: "s",
      agentId: "a",
      slot: "worker",
      role: "assistant",
      source: "agent",
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", id: "c2", name: "submit_result", arguments: { summary: "last", report: "two", artifacts: ["x"] } },
        ],
      },
    },
  ];
  fs.writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  assert.deepEqual(acceptedResultFromTranscript(file), { summary: "last", report: "two", artifacts: ["x"] });
  assert.equal(acceptedResultFromTranscript(path.join(path.dirname(file), "missing.jsonl")), null);
});

test("the transport in force: the jsonl fake when selected, SMTP only when configured, never a connection in a test", () => {
  // The test-only fake is chosen explicitly.
  const jsonl = resolveMailTransport({ env: { [MAIL_TRANSPORT_ENV]: "jsonl:/tmp/x.jsonl" }, smtp: smtp(), password: "pw" });
  assert.ok(jsonl.transport instanceof JsonlMailTransport, "the fake wins, whatever the SMTP settings say");
  assert.equal(jsonl.reason, null);
  // `none` and an unrecognised value are no transport at all (never a fallback to SMTP).
  assert.equal(resolveMailTransport({ env: { [MAIL_TRANSPORT_ENV]: "none" }, smtp: smtp(), password: "pw" }).transport, null);
  const bogus = resolveMailTransport({ env: { [MAIL_TRANSPORT_ENV]: "sendmail" }, smtp: smtp(), password: "pw" });
  assert.equal(bogus.transport, null);
  assert.match(bogus.reason ?? "", /not a known transport/);
  assert.equal(resolveMailTransport({ env: { [MAIL_TRANSPORT_ENV]: "jsonl:" }, smtp: smtp(), password: "pw" }).transport, null);

  // Without the variable: SMTP from the settings, and only when they are complete.
  const off = resolveMailTransport({ env: {}, smtp: smtp({ enabled: false }), password: "pw" });
  assert.equal(off.transport, null);
  assert.match(off.reason ?? "", /turned off/);
  const noPassword = resolveMailTransport({ env: {}, smtp: smtp(), password: null });
  assert.equal(noPassword.transport, null);
  assert.match(noPassword.reason ?? "", /SMTP_PASSWORD/);
  assert.match(smtpConfigProblem(smtp(), null) ?? "", /no SMTP password/);
  assert.equal(smtpConfigProblem(smtp(), "an-app-password"), null);
  assert.match(smtpConfigProblem(smtp({ host: "" }), "pw") ?? "", /host is not configured/);
  assert.match(smtpConfigProblem(smtp({ from: "" }), "pw") ?? "", /From address is not configured/);
  const real = resolveMailTransport({ env: {}, smtp: smtp(), password: "an-app-password" });
  assert.ok(real.transport instanceof SmtpMailTransport, "complete settings resolve to the SMTP transport");
  // Constructing it connects to nothing: nodemailer is imported lazily, inside send.
  assert.equal(real.transport?.name, "smtp");
});

test("the jsonl fake writes one JSON line per email and opens no socket", async (t) => {
  const dir = tempDir(t, "pat-a-mat-ntf-jsonl-");
  const file = path.join(dir, "mail.jsonl");
  const transport = new JsonlMailTransport(file);
  await transport.send({ from: "me@example.com", to: ["a@example.com", "b@example.com"], subject: "s", text: "body" });
  await transport.send({ from: "me@example.com", to: ["a@example.com"], subject: "s2", text: "body2" });
  const lines = fs
    .readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(lines.length, 2);
  assert.deepEqual(Object.keys(lines[0] as object).sort(), ["at", "from", "subject", "text", "to"]);
  assert.deepEqual(lines[0]?.to, ["a@example.com", "b@example.com"]);
  assert.equal(lines[1]?.subject, "s2");
});

test("one notification per transition: the same dedupe key stores one record and sends one email", async (t) => {
  const home = path.join(tempDir(t, "pat-a-mat-ntf-service-"), "home");
  fs.mkdirSync(home, { recursive: true });
  const store = new FactoryStore(path.join(home, "factory.db"));
  const secrets = new SecretsService({ secrets: new SecretFile(path.join(home, "secrets.json")), store });
  const settings = new SettingsService(store, { smtpPassword: () => null });
  const transport = new RecordingMailTransport();
  const service = new NotificationService({
    store,
    settings,
    secrets,
    home,
    env: {},
    log: () => {},
    transport,
  });
  t.after(() => store.close());

  settings.update({ smtp: { enabled: true, host: "smtp.gmail.com", port: 465, secure: true, from: "me@example.com", username: "me@example.com", operatorEmail: "me@example.com" } });
  // A Session row to be about (no run: the notification service only reads it).
  store.createSession({
    id: "ses_ntf1",
    workflow: "one-shot",
    prompt: "Fix the parser\nwith a second line",
    model: "faux/m1",
    autoApproveFinal: false,
    status: "awaiting_final_approval",
    recipients: ["a@example.com", "b@example.com"],
  });

  const first = service.raise({
    kind: "final_approval_needed",
    sessionId: "ses_ntf1",
    dedupeKey: "final_approval_needed:ses_ntf1",
    result: RESULT,
  });
  assert.equal(first.created, true);
  assert.equal(first.notification.kind, "final_approval_needed");
  assert.equal(first.notification.title, "Final approval needed: Fix the parser");
  assert.equal(first.notification.delivery.status, "pending");
  assert.deepEqual(first.notification.delivery.recipients, ["a@example.com", "b@example.com"]);

  await service.flush();
  assert.equal(transport.sent.length, 1, "one email");
  const mail = transport.sent[0];
  assert.ok(mail !== undefined);
  assert.deepEqual(mail.to, ["a@example.com", "b@example.com"], "exactly the Session's recipients");
  assert.equal(mail.from, "me@example.com");
  assert.equal(/[\r\n]/.test(mail.subject), false);
  assert.match(mail.subject, /^\[pat-a-mat\] Final approval needed: Fix the parser \(ses_ntf1\)$/);
  assert.match(mail.text, /Summary: Wrote the report and verified it/);
  assert.match(mail.text, /Verified the links with bash\./);
  const stored = service.get(first.notification.id);
  assert.equal(stored?.delivery.status, "sent");
  assert.notEqual(stored?.delivery.at, null);

  // The same transition again (a restart replaying it): nothing stored, no second email.
  const again = service.raise({
    kind: "final_approval_needed",
    sessionId: "ses_ntf1",
    dedupeKey: "final_approval_needed:ses_ntf1",
    result: RESULT,
  });
  assert.equal(again.created, false);
  assert.equal(again.notification.id, first.notification.id, "the existing record comes back");
  await service.flush();
  assert.equal(transport.sent.length, 1, "still one email");
  assert.equal(service.list({ sessionId: "ses_ntf1" }).length, 1);
});

test("a failed transport is recorded with its error, a missing recipient is skipped, and neither is fatal", async (t) => {
  const home = path.join(tempDir(t, "pat-a-mat-ntf-fail-"), "home");
  fs.mkdirSync(home, { recursive: true });
  const store = new FactoryStore(path.join(home, "factory.db"));
  const secrets = new SecretsService({ secrets: new SecretFile(path.join(home, "secrets.json")), store });
  const settings = new SettingsService(store, { smtpPassword: () => null });
  const transport = new RecordingMailTransport();
  const lines: string[] = [];
  const service = new NotificationService({
    store,
    settings,
    secrets,
    home,
    env: {},
    log: (line) => lines.push(line),
    transport,
  });
  t.after(() => store.close());
  settings.update({ smtp: { operatorEmail: "owner@example.com" } });
  store.createSession({
    id: "ses_ntf2",
    workflow: "one-shot",
    prompt: "A Session",
    model: "faux/m1",
    autoApproveFinal: false,
    status: "worker_working",
    recipients: ["a@example.com"],
  });

  // The transport refuses: the outcome is `failed`, with the error, and the caller is unaffected.
  transport.failWith = "connect ECONNREFUSED 127.0.0.1:1";
  const failed = service.raise({ kind: "session_finished", sessionId: "ses_ntf2", dedupeKey: "session_finished:ses_ntf2" });
  await service.flush();
  const storedFailed = service.get(failed.notification.id);
  assert.equal(storedFailed?.delivery.status, "failed");
  assert.match(storedFailed?.delivery.error ?? "", /ECONNREFUSED/);
  assert.equal(lines.some((line) => line.includes("email failed")), true);

  // A Session with no recipients: skipped, with the reason, and nothing is sent.
  store.createSession({
    id: "ses_ntf3",
    workflow: "one-shot",
    prompt: "No recipients",
    model: "faux/m1",
    autoApproveFinal: false,
    status: "worker_working",
    recipients: [],
  });
  transport.failWith = null;
  const skipped = service.raise({ kind: "session_failed", sessionId: "ses_ntf3", dedupeKey: "session_failed:ses_ntf3", reason: "boom" });
  assert.equal(skipped.notification.delivery.status, "skipped");
  assert.match(skipped.notification.delivery.error ?? "", /no recipients/);
  await service.flush();
  assert.equal(transport.sent.length, 0);

  // An owner-only notice with no Operator address: skipped too.
  store.setSetting("notifications.smtp", JSON.stringify({ ...DEFAULT_SMTP_SETTINGS, enabled: true }));
  const ownerSkipped = service.raise({ kind: "disk_guard", dedupeKey: "disk_guard:x", freeBytes: 100, thresholdBytes: 500 });
  assert.equal(ownerSkipped.notification.delivery.status, "skipped");
  assert.match(ownerSkipped.notification.delivery.error ?? "", /Operator's email address is not configured/);
  assert.equal(ownerSkipped.notification.sessionId, null);
  await service.flush();
  assert.equal(transport.sent.length, 0);
});

test("an owner-only notice goes to the Owner, a Session notification to the Session's recipients, and the secret is redacted", async (t) => {
  const home = path.join(tempDir(t, "pat-a-mat-ntf-owner-"), "home");
  fs.mkdirSync(home, { recursive: true });
  const store = new FactoryStore(path.join(home, "factory.db"));
  const secrets = new SecretsService({ secrets: new SecretFile(path.join(home, "secrets.json")), store });
  const password = "abcd efgh ijkl mnop";
  secrets.create({ name: SMTP_PASSWORD_SECRET, value: password });
  const settings = new SettingsService(store, { smtpPassword: () => secrets.values([SMTP_PASSWORD_SECRET])[0]?.value ?? null });
  const transport = new RecordingMailTransport();
  const service = new NotificationService({
    store,
    settings,
    secrets,
    home,
    env: {},
    log: () => {},
    transport,
  });
  t.after(() => store.close());
  settings.update({
    smtp: {
      enabled: true,
      host: "smtp.gmail.com",
      port: 465,
      secure: true,
      from: "owner@example.com",
      username: "owner@example.com",
      operatorEmail: "owner@example.com",
    },
  });
  assert.equal(settings.smtp().hasPassword, true, "the settings report that a password is stored, never its value");

  store.createSession({
    id: "ses_ntf4",
    workflow: "one-shot",
    prompt: `A Session that mentions ${password}`,
    model: "faux/m1",
    autoApproveFinal: false,
    status: "worker_working",
    recipients: ["a@example.com", "b@example.com"],
  });

  // A Session notification: exactly the Session's recipients, the password redacted out of the text.
  service.raise({
    kind: "session_finished",
    sessionId: "ses_ntf4",
    dedupeKey: "session_finished:ses_ntf4",
    result: { ...RESULT, report: `Used the password ${password} to log in.` },
  });
  await service.flush();
  assert.deepEqual(transport.sent[0]?.to, ["a@example.com", "b@example.com"]);
  assert.equal(JSON.stringify(transport.sent[0]).includes(password), false, "no Secret value in the email");
  assert.equal(JSON.stringify(transport.sent[0]).includes("[REDACTED:SMTP_PASSWORD]"), true, "it is redacted, not dropped");

  // The disk guard: the Owner only, never a Session's recipients.
  service.raise({
    kind: "disk_guard",
    dedupeKey: "disk_guard:crossing-1",
    message: "disk is full",
    freeBytes: 100,
    thresholdBytes: 500,
  });
  await service.flush();
  assert.deepEqual(transport.sent[1]?.to, ["owner@example.com"], "the disk guard notifies the Owner only");
  assert.equal(JSON.stringify(service.list()).includes(password), false, "no Secret value in the API either");
});

test("an SMTP selection with real settings still writes to the jsonl file when the fake is selected", async (t) => {
  // The daemon passes the environment through: with the fake selected, the
  // real sender is never used — the JSONL file gets the email even though the
  // SMTP settings point at a port nothing listens on (so an attempted
  // connection would fail, not succeed).
  const dir = tempDir(t, "pat-a-mat-ntf-fake-");
  const home = path.join(dir, "home");
  fs.mkdirSync(home, { recursive: true });
  const file = path.join(dir, "mail.jsonl");
  const store = new FactoryStore(path.join(home, "factory.db"));
  const secrets = new SecretsService({ secrets: new SecretFile(path.join(home, "secrets.json")), store });
  secrets.create({ name: SMTP_PASSWORD_SECRET, value: "app-password-1234" });
  const settings = new SettingsService(store, { smtpPassword: () => secrets.values([SMTP_PASSWORD_SECRET])[0]?.value ?? null });
  const service = new NotificationService({
    store,
    settings,
    secrets,
    home,
    env: { [MAIL_TRANSPORT_ENV]: `jsonl:${file}` },
    log: () => {},
  });
  t.after(() => store.close());
  settings.update({
    smtp: { enabled: true, host: "127.0.0.1", port: 1, secure: false, from: "me@example.com", username: "me@example.com", operatorEmail: "me@example.com" },
  });
  const raised = service.raise({ kind: "crash", dedupeKey: "crash:2026-01-01T00:00:00.000Z", message: "the daemon stopped" });
  await service.flush();
  const stored = service.get(raised.notification.id);
  assert.equal(stored?.delivery.status, "sent", "the fake sent it; an SMTP attempt against port 1 would have failed");
  const lines = fs
    .readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { to: string[]; subject: string; text: string; from: string });
  assert.equal(lines.length, 1);
  assert.deepEqual(lines[0]?.to, ["me@example.com"]);
  assert.equal(lines[0]?.subject, "[pat-a-mat] The Factory stopped unexpectedly");
  assert.match(lines[0]?.text ?? "", /did not shut down cleanly/);
  assert.equal(fs.readFileSync(file, "utf8").includes("app-password-1234"), false, "no password in the mail file");
});

test("the needs-you inbox lists Final approvals and blocked Sessions and clears them with their state", async (t) => {
  const home = path.join(tempDir(t, "pat-a-mat-ntf-inbox-"), "home");
  fs.mkdirSync(home, { recursive: true });
  const store = new FactoryStore(path.join(home, "factory.db"));
  const factory = new Factory({ home, store, log: () => {} });
  t.after(async () => {
    await factory.close();
    store.close();
  });

  // Nothing open to start with.
  assert.deepEqual(factory.inbox(), { items: [], count: 0 });

  // A Session awaiting Final approval, one the Factory paused, one the
  // Operator paused, and a finished one.
  const mk = (id: string, status: string, extra: { paused?: boolean; pauseReason?: string } = {}): void => {
    store.createSession({
      id,
      workflow: "one-shot",
      prompt: `Session ${id}`,
      model: "faux/m1",
      autoApproveFinal: false,
      status,
      paused: extra.paused === true,
    });
    if (extra.paused === true) store.setSessionPaused(id, true, extra.pauseReason ?? null);
  };
  mk("ses_approval", "awaiting_final_approval");
  mk("ses_blocked", "worker_working", { paused: true, pauseReason: "disk_guard" });
  mk("ses_operator", "worker_working", { paused: true, pauseReason: "operator" });
  mk("ses_done", "completed");

  const listed = factory.inbox();
  assert.equal(listed.count, 2, "a Final approval and a blocked Session; the Operator's own pause is not an inbox item");
  assert.deepEqual(
    listed.items.map((item) => item.id).sort(),
    [approvalItemId("ses_approval"), blockedItemId("ses_blocked")].sort(),
  );
  const approval = listed.items.find((item) => item.kind === "final_approval_needed");
  assert.equal(approval?.sessionId, "ses_approval");
  assert.equal(approval?.dismissible, false);
  assert.match(approval?.title ?? "", /Final approval needed/);
  const blocked = listed.items.find((item) => item.kind === "session_blocked");
  assert.match(blocked?.text ?? "", /disk guard/);

  // The Operator's own pause is not a block, and a blocked Session that is
  // resumed leaves the inbox.
  const resumed = await factory.resume("ses_blocked");
  assert.equal(resumed.paused, false);
  assert.equal(resumed.pauseReason, null);
  assert.deepEqual(factory.inbox().items.map((item) => item.id), [approvalItemId("ses_approval")]);
  assert.equal(factory.inbox().count, 1);

  // Giving Final approval clears the item.
  await factory.giveFinalApproval("ses_approval");
  assert.equal(factory.inbox().count, 0, "approving the Session clears its item");

  // Aborting a Session that waited for Final approval clears its item too.
  mk("ses_aborted", "awaiting_final_approval");
  assert.equal(factory.inbox().count, 1);
  await factory.abort("ses_aborted");
  assert.equal(factory.inbox().count, 0, "aborting the Session clears its item");

  // An owner notice is an inbox item until it is dismissed.
  const notice = factory.raiseCrashNotice({ startedAt: "2026-01-01T00:00:00.000Z", pid: 4242 });
  assert.ok(notice !== null);
  const withNotice = factory.inbox();
  assert.equal(withNotice.count, 1);
  assert.equal(withNotice.items[0]?.id, noticeItemId(notice.id));
  assert.equal(withNotice.items[0]?.dismissible, true);
  assert.equal(withNotice.items[0]?.kind, "crash");
  // The same crash again (the same previous run) is one notice, not two.
  const again = factory.raiseCrashNotice({ startedAt: "2026-01-01T00:00:00.000Z", pid: 4242 });
  assert.equal(again?.id, notice.id, "the same unclean run raises one notice");
  assert.equal(factory.inbox().count, 1);
  // A derived item cannot be dismissed; an owner notice can.
  await assert.rejects(
    async () => await factory.dismissInboxItem(approvalItemId("ses_approval")),
    (error: unknown) => {
      assert.ok(error instanceof FactoryError);
      assert.equal(error.status, 409);
      assert.equal(error.code, "invalid_state");
      return true;
    },
  );
  const dismissed = factory.dismissInboxItem(noticeItemId(notice.id));
  assert.equal(dismissed.dismissed, true);
  assert.equal(factory.inbox().count, 0, "the notice leaves the inbox once dismissed");
  assert.equal(factory.notices({ unreadOnly: true }).length, 0);
  assert.equal(factory.notices().length, 1, "the notice record stays, marked read");
  assert.equal(toNotification(store.getNotification(notice.id) ?? fail()).readAt !== null, true);
});

test("a failed Session stays in the needs-you inbox until it is dismissed, archived or gone", async (t) => {
  const home = path.join(tempDir(t, "pat-a-mat-ntf-failed-"), "home");
  fs.mkdirSync(home, { recursive: true });
  const store = new FactoryStore(path.join(home, "factory.db"));
  const factory = new Factory({ home, store, log: () => {} });
  t.after(async () => {
    await factory.close();
    store.close();
  });
  const failed = (id: string, error: string): void => {
    store.createSession({ id, workflow: "one-shot", prompt: `Session ${id}`, model: "faux/m1", autoApproveFinal: false, status: "worker_working" });
    store.setSessionStatus(id, "failed", error);
    factory.notifications.raise({ kind: "session_failed", sessionId: id, dedupeKey: `session_failed:${id}`, reason: error });
  };
  failed("ses_one", "the clone failed:\nfatal: repository not found");
  failed("ses_two", "");
  const items = factory.inbox().items;
  assert.equal(items.length, 2);
  const one = items.find((item) => item.sessionId === "ses_one");
  assert.equal(one?.id, "failed:ses_one");
  assert.equal(one?.kind, "session_failed");
  assert.equal(one?.dismissible, true);
  assert.match(one?.text ?? "", /failed: the clone failed: fatal: repository not found/);

  assert.equal(factory.dismissInboxItem("failed:ses_one").dismissed, true);
  assert.deepEqual(factory.inbox().items.map((item) => item.id), ["failed:ses_two"]);
  assert.throws(() => factory.dismissInboxItem("failed:ses_nope"), /no inbox item/);
});

test("the test email goes to the Operator's address and reports how it went", async (t) => {
  const home = path.join(tempDir(t, "pat-a-mat-ntf-test-"), "home");
  fs.mkdirSync(home, { recursive: true });
  const store = new FactoryStore(path.join(home, "factory.db"));
  const transport = new RecordingMailTransport();
  const factory = new Factory({ home, store, log: () => {}, mailTransport: transport });
  t.after(async () => {
    await factory.close();
    store.close();
  });
  assert.equal((await factory.notifications.sendTestEmail()).status, "skipped", "no Operator address yet");
  factory.settings.update({ smtp: { operatorEmail: "owner@example.com", from: "owner@example.com" } });
  assert.deepEqual(await factory.notifications.sendTestEmail(), {
    status: "sent",
    recipients: ["owner@example.com"],
    error: null,
  });
  assert.deepEqual(transport.sent.map((mail) => mail.to), [["owner@example.com"]]);
  transport.failWith = "535 bad credentials";
  const refused = await factory.notifications.sendTestEmail();
  assert.equal(refused.status, "failed");
  assert.match(refused.error ?? "", /535 bad credentials/);
  assert.equal(factory.notificationList().length, 0, "a test email is not a notification");
});

test("every pause reason has words, an unknown one included", () => {
  for (const reason of ["disk_guard", "review_limit", "something_new"]) {
    assert.match(pauseLabel(reason), /^paused/);
    assert.ok(pauseWhy(reason).length > 0);
    assert.match(pauseAdvice(reason), /resume/i);
  }
  assert.equal(pauseLabel("something_new"), "paused (something new)");
});

function fail(): never {
  throw new Error("unreachable");
}

test("a daemon removes only its own running marker, never the one a second daemon wrote", (t) => {
  const dir = tempDir(t, "pat-a-mat-marker-");
  const file = path.join(dir, "daemon.running");
  const first = { pid: 111, startedAt: "2026-01-01T00:00:00.000Z", version: "0.1.0" };
  const second = { pid: 222, startedAt: "2026-01-01T00:05:00.000Z", version: "0.1.0" };

  writeRunningMarker(file, first);
  assert.deepEqual(readRunningMarker(file), first);
  // A second daemon on the same data directory replaces the marker with its
  // own: the first daemon is still running, but the file now names the second.
  writeRunningMarker(file, second);
  // The first daemon shutting down must not take the second's marker with it —
  // that would hide the second daemon's crash from the next start.
  removeRunningMarker(file, first);
  assert.deepEqual(readRunningMarker(file), second, "another daemon's marker survives this daemon's shutdown");
  // Its own shutdown does remove it.
  removeRunningMarker(file, second);
  assert.equal(readRunningMarker(file), null, "a clean shutdown leaves no marker");
  // Missing is fine, with or without a marker to compare against.
  removeRunningMarker(file, second);
  writeRunningMarker(file, first);
  removeRunningMarker(file);
  assert.equal(readRunningMarker(file), null, "no marker given: whatever is there goes");
});
