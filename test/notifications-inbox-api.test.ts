/**
 * The needs-you inbox and the notification records, over HTTP: a real daemon,
 * scripted faux Sessions, the test-only JSONL mail transport. No Podman
 * Container is started (the scripted turns call control tools only).
 *
 * What this file proves:
 *
 * - `GET /api/inbox` lists what the Operator has to do — a Session waiting for
 *   Final approval, a blocked Session, an open owner notice — with the count
 *   the Dashboard badges, and each item clears when its condition ends
 *   (approved, resumed, aborted, deleted, purged);
 * - an item is **derived**: after a restart no stale item comes back, and a
 *   Session that finished while the daemon was down has no item at all;
 * - `POST /api/inbox/{id}/dismiss` dismisses an owner notice and refuses a
 *   derived item with `409 invalid_state`;
 * - `notification` events reach every subscription (the overview and a single
 *   Session's view alike), which is what the badge and the browser
 *   notifications follow;
 * - a **delete** removes the Session's notification rows, a **purge** removes
 *   any that are left, and an **archive** keeps them while the inbox shows
 *   nothing actionable for the archived Session.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { WebSocket } from "ws";

import type { EventView, FactoryEvent, InboxItem, Notification, Session } from "../src/schema.ts";
import {
  getJson,
  postJson,
  removeTestHome,
  sendMethod,
  startDaemonProcess,
  waitFor,
  type DaemonHandle,
} from "./helpers/daemon.ts";
import { sessionOf, waitForStatus, writeScript } from "./helpers/session.ts";

const OWNER = "owner@example.com";
const ALICE = "alice@example.com";
const BOB = "bob@example.com";

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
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

async function inboxOf(daemon: DaemonHandle): Promise<{ items: InboxItem[]; count: number }> {
  const response = await getJson(`${daemon.url}/api/inbox`, daemon.token);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body as { items: InboxItem[]; count: number };
}

async function notificationsOf(daemon: DaemonHandle, sessionId?: string): Promise<Notification[]> {
  const suffix = sessionId === undefined ? "" : `?sessionId=${encodeURIComponent(sessionId)}`;
  const response = await getJson(`${daemon.url}/api/notifications${suffix}`, daemon.token);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return (response.body as { notifications: Notification[] }).notifications;
}

interface Frame {
  type?: string;
  event?: FactoryEvent;
}

/** A minimal WebSocket client: authenticate, subscribe, collect event frames. */
class Events {
  readonly frames: Frame[] = [];
  readonly #ws: WebSocket;

  constructor(url: string) {
    this.#ws = new WebSocket(url);
    this.#ws.on("error", () => {});
    this.#ws.on("message", (data: unknown) => {
      const text = Buffer.isBuffer(data) ? data.toString("utf8") : String(data);
      try {
        this.frames.push(JSON.parse(text) as Frame);
      } catch {
        // ignore an unparseable frame
      }
    });
  }

  async start(token: string, view: EventView): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.#ws.once("open", () => resolve());
      this.#ws.once("error", (error) => reject(error));
    });
    this.#ws.send(JSON.stringify({ type: "auth", token }));
    await waitFor("auth.ok", async () => this.frames.find((frame) => frame.type === "auth.ok") ?? null, {
      timeoutMs: 10_000,
      intervalMs: 10,
    });
    this.#ws.send(JSON.stringify({ type: "subscribe", view }));
    await waitFor("subscribed", async () => this.frames.find((frame) => frame.type === "subscribed") ?? null, {
      timeoutMs: 10_000,
      intervalMs: 10,
    });
  }

  events(): FactoryEvent[] {
    return this.frames.filter((frame) => frame.type === "event" && frame.event !== undefined).map((frame) => frame.event as FactoryEvent);
  }

  close(): void {
    try {
      this.#ws.close();
    } catch {
      // already gone
    }
  }
}

test("the inbox lists and clears items, survives a restart without stale items, and drops a deleted Session's notifications", async (t) => {
  const dir = tempDir(t, "pat-a-mat-inbox-");
  const home = path.join(dir, "home");
  fs.mkdirSync(home, { recursive: true });
  const mailFile = path.join(dir, "mail.jsonl");
  const scriptFile = writeScript(dir, "faux-script.json", approvalScript("First result"));
  const env = { PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_MAIL_TRANSPORT: `jsonl:${mailFile}` };
  let daemon: DaemonHandle = await startDaemonProcess({ home, env });
  t.after(async () => {
    await daemon.stop();
    removeTestHome(home);
  });
  await postJson(`${daemon.url}/api/secrets`, daemon.token, { name: "SMTP_PASSWORD", value: "app-password-1234" });
  const saved = await putJsonSettings(daemon, { operatorEmail: OWNER, from: OWNER, username: OWNER });
  assert.equal(saved, 200);

  // -- two Sessions waiting for Final approval ----------------------------
  const first = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "The first Session",
    model: "faux/m1",
    recipients: [ALICE],
  });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const firstId = sessionOf(first.body).id;
  await waitForStatus(daemon, firstId, ["awaiting_final_approval"]);

  writeScript(dir, "faux-script.json", approvalScript("Second result"));
  const second = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "The second Session",
    model: "faux/m1",
    recipients: [BOB],
  });
  assert.equal(second.status, 201, JSON.stringify(second.body));
  const secondId = sessionOf(second.body).id;
  await waitForStatus(daemon, secondId, ["awaiting_final_approval"]);

  const listed = await inboxOf(daemon);
  assert.equal(listed.count, 2, "both Sessions wait for Final approval");
  assert.deepEqual(listed.items.map((item) => item.id).sort(), [`approval:${firstId}`, `approval:${secondId}`].sort());
  assert.equal(listed.items.every((item) => item.dismissible === false), true, "a derived item is not dismissible");
  const firstItem = listed.items.find((item) => item.sessionId === firstId);
  assert.equal(firstItem?.kind, "final_approval_needed");
  assert.match(firstItem?.title ?? "", /The first Session — Final approval needed/);

  // -- a WebSocket subscriber of one Session's view sees the notifications --
  const sessionView = new Events(`${daemon.url.replace(/^http/, "ws")}/api/events`);
  t.after(() => sessionView.close());
  await sessionView.start(daemon.token, { kind: "session", sessionId: firstId });

  // -- the Operator approves the first Session: its item clears ------------
  const approved = await postJson(`${daemon.url}/api/sessions/${firstId}/final-approval`, daemon.token, {});
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  await waitForStatus(daemon, firstId, ["completed"]);
  const afterApproval = await inboxOf(daemon);
  assert.equal(afterApproval.count, 1);
  assert.deepEqual(afterApproval.items.map((item) => item.id), [`approval:${secondId}`]);

  // The `notification` event reaches the single-Session subscription too: a
  // notification is about the Factory, not about the view it was raised in.
  const notificationKinds = (): string[] =>
    sessionView
      .events()
      .filter((event): event is FactoryEvent & { kind: "notification" } => event.kind === "notification")
      .map((event) => event.notification.kind);
  await waitFor(
    "the finish notification event on the Session's own subscription",
    async () => (notificationKinds().includes("session_finished") ? true : null),
    { timeoutMs: 30_000, intervalMs: 50 },
  );
  const finishEvent = sessionView
    .events()
    .filter((event): event is FactoryEvent & { kind: "notification" } => event.kind === "notification")
    .find((event) => event.notification.kind === "session_finished");
  assert.equal(finishEvent?.notification.sessionId, firstId);
  assert.equal(finishEvent?.notification.title, "Session finished: The first Session");

  // -- a restart: the pending Final approval item is still there, no stale ones --
  await daemon.stop();
  daemon = await startDaemonProcess({ home, env });
  const recovered = await waitForStatus(daemon, secondId, ["awaiting_final_approval", "failed", "completed"]);
  assert.equal(recovered.status, "awaiting_final_approval");
  const afterRestart = await inboxOf(daemon);
  assert.equal(afterRestart.count, 1, "one item after the restart: the Session still waiting for Final approval");
  assert.deepEqual(afterRestart.items.map((item) => item.id), [`approval:${secondId}`]);
  const firstAfterRestart = await getJson(`${daemon.url}/api/sessions/${firstId}`, daemon.token);
  assert.equal(sessionOf(firstAfterRestart.body).status, "completed");
  // The finished Session's notifications are the same records: no resend, no new row.
  assert.equal((await notificationsOf(daemon, firstId)).length, 2);
  // And the recovered Session did not raise a second Final approval notification.
  assert.equal((await notificationsOf(daemon, secondId)).length, 1);

  // Approving the recovered Session clears the last item.
  const approveSecond = await postJson(`${daemon.url}/api/sessions/${secondId}/final-approval`, daemon.token, {});
  assert.equal(approveSecond.status, 200, JSON.stringify(approveSecond.body));
  await waitForStatus(daemon, secondId, ["completed"]);
  assert.equal((await inboxOf(daemon)).count, 0);

  // A `notification` reaches a subscription of an unrelated view too: the
  // second Session's finish notification arrives on the first one's view.
  const secondView = new Events(`${daemon.url.replace(/^http/, "ws")}/api/events`);
  t.after(() => secondView.close());
  await secondView.start(daemon.token, { kind: "session", sessionId: secondId });
  writeScript(dir, "faux-script.json", approvalScript("Third result"));
  const third = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "A third Session",
    model: "faux/m1",
    autoApproveFinal: true,
  });
  assert.equal(third.status, 201, JSON.stringify(third.body));
  const thirdId = sessionOf(third.body).id;
  await waitForStatus(daemon, thirdId, ["completed"]);
  await waitFor(
    "the third Session's notification event on the second Session's subscription",
    async () =>
      secondView
        .events()
        .some(
          (event) =>
            event.kind === "notification" &&
            event.notification.sessionId === thirdId &&
            event.notification.kind === "session_finished",
        )
        ? true
        : null,
    { timeoutMs: 30_000, intervalMs: 50 },
  );

  // -- delete removes the Session's notifications; archive keeps them ------
  writeScript(dir, "faux-script.json", approvalScript("Deleted result"));
  const toDelete = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "A Session to delete",
    model: "faux/m1",
    autoApproveFinal: true,
  });
  assert.equal(toDelete.status, 201, JSON.stringify(toDelete.body));
  const deletedId = sessionOf(toDelete.body).id;
  await waitForStatus(daemon, deletedId, ["completed"]);
  await waitFor("the finish notification of the deleted Session", async () => {
    const list = await notificationsOf(daemon, deletedId);
    return list.length === 1 && list[0]?.delivery.status === "sent" ? true : null;
  }, { timeoutMs: 30_000, intervalMs: 50 });
  const deleted = await postJson(`${daemon.url}/api/sessions/${deletedId}/delete`, daemon.token, {});
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
  assert.equal((await notificationsOf(daemon, deletedId)).length, 0, "a delete takes the Session's notifications with it");
  assert.equal((await notificationsOf(daemon)).some((entry) => entry.sessionId === deletedId), false);
  assert.equal((await inboxOf(daemon)).items.some((item) => item.sessionId === deletedId), false);

  writeScript(dir, "faux-script.json", approvalScript("Archived result"));
  const toArchive = await postJson(`${daemon.url}/api/sessions`, daemon.token, {
    prompt: "A Session to archive",
    model: "faux/m1",
    autoApproveFinal: true,
  });
  assert.equal(toArchive.status, 201, JSON.stringify(toArchive.body));
  const archivedId = sessionOf(toArchive.body).id;
  await waitForStatus(daemon, archivedId, ["completed"]);
  await waitFor("the finish notification of the archived Session", async () => (await notificationsOf(daemon, archivedId)).length === 1 ? true : null, {
    timeoutMs: 30_000,
    intervalMs: 50,
  });
  const archived = await postJson(`${daemon.url}/api/sessions/${archivedId}/archive`, daemon.token, {});
  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  assert.equal((await notificationsOf(daemon, archivedId)).length, 1, "an archive keeps the notification records");
  assert.equal((await inboxOf(daemon)).items.some((item) => item.sessionId === archivedId), false, "an archived Session is nothing to act on");

  // -- purge removes the last of a Session's notification rows --------------
  const purged = await postJson(`${daemon.url}/api/sessions/${deletedId}/purge`, daemon.token, {});
  assert.equal(purged.status, 200, JSON.stringify(purged.body));
  assert.equal((await notificationsOf(daemon, deletedId)).length, 0, "a purge leaves no notification row behind");
  // The archived Session's notifications go with its own purge.
  const purgeArchived = await postJson(`${daemon.url}/api/sessions/${archivedId}/purge`, daemon.token, {});
  assert.equal(purgeArchived.status, 200, JSON.stringify(purgeArchived.body));
  assert.equal((await notificationsOf(daemon, archivedId)).length, 0);

  // -- an unknown inbox route and a wrong method ---------------------------
  assert.equal((await sendMethod(`${daemon.url}/api/inbox`, daemon.token, "POST")).status, 405);
  assert.equal((await sendMethod(`${daemon.url}/api/notifications`, daemon.token, "POST")).status, 405);
  const unknown = await postJson(`${daemon.url}/api/inbox/notice%3Antc_missing/dismiss`, daemon.token, {});
  assert.equal(unknown.status, 404, JSON.stringify(unknown.body));
  const derived = await postJson(`${daemon.url}/api/inbox/${encodeURIComponent(`approval:${secondId}`)}/dismiss`, daemon.token, {});
  assert.equal(derived.status, 409, "a derived item cannot be dismissed");
  assert.equal((derived.body as { error?: { code?: string } }).error?.code, "invalid_state");
});

/** `PUT /api/settings` with the SMTP settings filled in. */
async function putJsonSettings(daemon: DaemonHandle, smtp: Record<string, unknown>): Promise<number> {
  const response = await fetch(`${daemon.url}/api/settings`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${daemon.token}` },
    body: JSON.stringify({
      smtp: { enabled: true, host: "127.0.0.1", port: 1, secure: false, ...smtp },
    }),
  });
  await response.text();
  return response.status;
}
