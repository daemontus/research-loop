/**
 * The live WebSocket (`/api/events`, ticket 11) against a real daemon and real
 * Sessions (faux Provider, real rootless Podman): the token travels in the
 * first frame (never in the URL), a client subscribed to one view receives
 * only that view's events, and a streaming turn delivers partial tokens and
 * then the finalized entry.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { WebSocket } from "ws";

import type {
  EventView,
  FactoryEvent,
  NotificationEvent,
  Session,
  SessionEvent,
  TranscriptDeltaEvent,
  TranscriptEntryEvent,
} from "../src/schema.ts";
import { getJson, postJson, startDaemonProcess, waitFor, type DaemonHandle } from "./helpers/daemon.ts";
import { waitForStatus, writeScript } from "./helpers/session.ts";

type Frame = Record<string, unknown> & { type?: string };

/**
 * Is this raw frame a `notification` event (ticket 15)? Notifications reach the
 * `inbox` view and nobody else: a client subscribed to one Session's transcript
 * or to the overview must not receive news about another Session.
 */
function isNotificationFrame(frame: string): boolean {
  try {
    const parsed = JSON.parse(frame) as { type?: string; event?: { kind?: string } };
    return parsed.type === "event" && parsed.event?.kind === "notification";
  } catch {
    return false;
  }
}

/** One WebSocket client: records every raw frame, every parsed frame and its close code. */
class WsClient {
  readonly ws: WebSocket;
  readonly raw: string[] = [];
  readonly frames: Frame[] = [];
  readonly closes: Array<{ code: number; reason: string }> = [];
  readonly opened: Promise<void>;

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.opened = new Promise((resolve, reject) => {
      this.ws.once("open", () => resolve());
      this.ws.once("error", (error) => reject(error));
    });
    // Keep an error listener so a close after a refusal never throws unhandled.
    this.ws.on("error", () => {});
    this.ws.on("message", (data: unknown) => {
      const text = Buffer.isBuffer(data) ? data.toString("utf8") : String(data);
      this.raw.push(text);
      try {
        this.frames.push(JSON.parse(text) as Frame);
      } catch {
        this.frames.push({ type: "(unparseable)" });
      }
    });
    this.ws.on("close", (code: number, reason: Buffer) => {
      this.closes.push({ code, reason: reason.toString("utf8") });
    });
  }

  send(frame: unknown): void {
    this.ws.send(JSON.stringify(frame));
  }

  async auth(token: string): Promise<void> {
    await this.opened;
    this.send({ type: "auth", token });
    await this.waitFor((frame) => frame.type === "auth.ok");
  }

  async subscribe(view: EventView): Promise<void> {
    this.send({ type: "subscribe", view });
    await this.waitFor(
      (frame) => frame.type === "subscribed" && JSON.stringify(frame.view) === JSON.stringify(view),
    );
  }

  /** Every event frame the server sent, in order. */
  events(): FactoryEvent[] {
    return this.frames.filter((frame) => frame.type === "event").map((frame) => frame.event as FactoryEvent);
  }

  /** The `seq` of every event frame. */
  seqs(): number[] {
    return this.frames.filter((frame) => frame.type === "event").map((frame) => frame.seq as number);
  }

  async waitFor(predicate: (frame: Frame) => boolean, what = "a frame", timeoutMs = 30_000): Promise<Frame> {
    return await waitFor(
      what,
      async () => this.frames.find((frame) => predicate(frame)) ?? null,
      { timeoutMs, intervalMs: 10 },
    );
  }

  async waitEvent(predicate: (event: FactoryEvent) => boolean, what = "an event", timeoutMs = 30_000): Promise<FactoryEvent> {
    return await waitFor(
      what,
      async () => this.events().find((event) => predicate(event)) ?? null,
      { timeoutMs, intervalMs: 10 },
    );
  }

  async waitClosed(timeoutMs = 10_000): Promise<{ code: number; reason: string }> {
    return await waitFor("the socket to close", async () => this.closes[0] ?? null, { timeoutMs, intervalMs: 10 });
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // already closed
    }
  }
}

function wsUrl(daemon: DaemonHandle, query = ""): string {
  return `ws://127.0.0.1:${daemon.port}/api/events${query}`;
}

async function launch(daemon: DaemonHandle, prompt: string): Promise<Session> {
  const response = await postJson(`${daemon.url}/api/sessions`, daemon.token, { prompt, model: "faux/m1" });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body as Session;
}

/** One script that gives two Sessions time to stream while the test subscribes. */
function slowStreamingScript(dir: string): string {
  return writeScript(dir, "faux-script.json", {
    tokensPerSecond: 60,
    agents: {
      worker: [
        {
          text: "The worker streams its answer in chunks for every subscribed client.",
          delayMs: 700,
          toolCalls: [
            {
              name: "submit_result",
              arguments: { summary: "Reported the streamed answer.", report: "Everything went well.", artifacts: [] },
            },
          ],
        },
      ],
      reviewer: [
        {
          text: "Accepted.",
          toolCalls: [{ name: "accept_result", arguments: { feedback: "looks right", verification: [] } }],
        },
      ],
    },
  });
}

// ---------------------------------------------------------------------------
// auth
// ---------------------------------------------------------------------------

test("the event endpoint upgrades only, and a socket must authenticate in its first frame", async (t) => {
  const daemon = await startDaemonProcess({ env: {} });
  const scriptDir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-ws-"));
  t.after(async () => {
    await daemon.stop();
    fs.rmSync(scriptDir, { recursive: true, force: true });
  });

  // A plain HTTP GET is not the event stream: no token is 401 like every API
  // route, a token is a 426 that says to upgrade.
  const noToken = await getJson(`${daemon.url}/api/events`, undefined);
  assert.equal(noToken.status, 401);
  const plain = await getJson(`${daemon.url}/api/events`, daemon.token);
  assert.equal(plain.status, 426);
  assert.equal((plain.body as { error: { code: string } }).error.code, "upgrade_required");
  assert.equal(plain.headers.get("upgrade"), "websocket");

  // The token is never accepted in the URL: a query token alone gets nowhere.
  const queryToken = new WsClient(wsUrl(daemon, `?token=${encodeURIComponent(daemon.token)}`));
  await queryToken.opened;
  queryToken.send({ type: "subscribe", view: { kind: "overview" } });
  const queryError = await queryToken.waitFor((frame) => frame.type === "error", "an auth error frame");
  assert.equal(queryError.code, "unauthorized");
  assert.equal((await queryToken.waitClosed()).code, 4401, "closed 4401 without subscribing");

  // A wrong token is refused with 4401 and no subscription.
  const wrong = new WsClient(wsUrl(daemon));
  await wrong.opened;
  wrong.send({ type: "auth", token: "pat_not-the-token" });
  const wrongError = await wrong.waitFor((frame) => frame.type === "error", "an auth error frame");
  assert.equal(wrongError.code, "unauthorized");
  assert.equal((await wrong.waitClosed()).code, 4401);
  assert.equal(wrong.frames.some((frame) => frame.type === "auth.ok"), false);

  // No auth frame at all: closed with 4401 after the 5 s timeout.
  const silent = new WsClient(wsUrl(daemon));
  await silent.opened;
  const silentClosed = await silent.waitClosed(10_000);
  assert.equal(silentClosed.code, 4401, "a silent socket is closed after the auth timeout");
  assert.equal(
    silent.frames.some((frame) => frame.type === "error" && frame.code === "unauthorized"),
    true,
  );

  // A valid auth frame lets it subscribe; unknown views are an error.
  const good = new WsClient(wsUrl(daemon));
  await good.auth(daemon.token);
  good.send({ type: "subscribe", view: { kind: "session", sessionId: "ses_missing" } });
  const notFound = await good.waitFor((frame) => frame.type === "error", "a not_found error frame");
  assert.equal(notFound.code, "not_found");
  good.send({ type: "subscribe", view: { kind: "overview" } });
  const ack = await good.waitFor((frame) => frame.type === "subscribed", "the subscribe ack");
  assert.deepEqual(ack.view, { kind: "overview" });
  good.close();
});

// ---------------------------------------------------------------------------
// subscription scoping (the acceptance criterion)
// ---------------------------------------------------------------------------

test("a client subscribed to one Agent receives no events from other Sessions", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-ws-scope-"));
  const scriptFile = slowStreamingScript(dir);
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  const clients: WsClient[] = [];
  t.after(async () => {
    for (const client of clients) client.close();
    await daemon.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Two Sessions run at the same time with slow, streaming turns so every
  // client is subscribed before the interesting events happen.
  const sessionA = await launch(daemon, "Session A: the first Session.");
  const sessionB = await launch(daemon, "Session B: the second Session.");
  assert.notEqual(sessionA.id, sessionB.id);

  const clientA = new WsClient(wsUrl(daemon));
  const clientB = new WsClient(wsUrl(daemon));
  const overview = new WsClient(wsUrl(daemon));
  const sessionViewA = new WsClient(wsUrl(daemon));
  const inboxClient = new WsClient(wsUrl(daemon));
  clients.push(clientA, clientB, overview, sessionViewA, inboxClient);
  await Promise.all([
    clientA.auth(daemon.token),
    clientB.auth(daemon.token),
    overview.auth(daemon.token),
    sessionViewA.auth(daemon.token),
    inboxClient.auth(daemon.token),
  ]);
  await clientA.subscribe({ kind: "transcript", sessionId: sessionA.id, slot: "worker" });
  await clientB.subscribe({ kind: "transcript", sessionId: sessionB.id, slot: "worker" });
  await overview.subscribe({ kind: "overview" });
  await sessionViewA.subscribe({ kind: "session", sessionId: sessionA.id });
  await inboxClient.subscribe({ kind: "inbox" });

  await waitForStatus(daemon, sessionA.id, ["awaiting_final_approval"], 90_000);
  await waitForStatus(daemon, sessionB.id, ["awaiting_final_approval"], 90_000);

  // --- the client subscribed to Session A's worker: its own events, none of B's
  const eventsA = clientA.events();
  const entriesA = eventsA.filter((event): event is TranscriptEntryEvent => event.kind === "transcript.entry");
  assert.ok(entriesA.length >= 1, `client A received its Agent's transcript entries: ${eventsA.length} events`);
  assert.equal(
    entriesA.every((event) => event.sessionId === sessionA.id && event.slot === "worker"),
    true,
    "every transcript.entry is the subscribed Session and Slot",
  );
  assert.equal(
    entriesA.some((event) => event.entry.role === "assistant" && JSON.stringify(event.entry.message).includes("streams its answer")),
    true,
    "the streamed answer arrived as a finalized entry",
  );
  const deltasA = eventsA.filter((event): event is TranscriptDeltaEvent => event.kind === "transcript.delta");
  assert.ok(deltasA.length >= 1, "client A received partial tokens");
  assert.equal(
    deltasA.every((event) => event.sessionId === sessionA.id && event.slot === "worker"),
    true,
  );
  const sessionEventsA = eventsA.filter((event): event is SessionEvent => event.kind === "session");
  assert.ok(sessionEventsA.length >= 1, "client A received its Session's status changes");
  assert.equal(
    sessionEventsA.every((event) => event.session.id === sessionA.id),
    true,
  );
  // Raw frames: not one frame mentions the other Session — ids, entries,
  // notifications or anything else (this is asserted on the socket's own
  // bytes, not the UI). Notifications reach the `inbox` view only, so a client
  // subscribed to Session A's transcript learns nothing about Session B.
  assert.equal(
    clientA.raw.filter((frame) => frame.includes(sessionB.id)).length,
    0,
    "no raw frame of client A carries Session B's id",
  );
  assert.equal(
    clientA.raw.filter((frame) => isNotificationFrame(frame)).length,
    0,
    "notifications are not broadcast to a transcript subscription",
  );
  assert.equal(
    eventsA.some((event) => event.kind === "transcript.entry" && event.slot === "reviewer"),
    false,
    "the reviewer's transcript is a different view",
  );

  // --- the inbox subscriber: what the Dashboard's badge and the inbox page
  // follow. It is the view that receives notifications (ticket 15), including
  // the ones about both Sessions — asserted here so the isolation above is not
  // vacuous.
  const inboxRaw = inboxClient.raw.filter((frame) => isNotificationFrame(frame));
  const inboxNotifications = inboxClient
    .events()
    .filter((event): event is NotificationEvent => event.kind === "notification");
  assert.ok(inboxNotifications.length >= 2, `the inbox view received the notifications: ${inboxNotifications.length}`);
  assert.deepEqual(
    [...new Set(inboxNotifications.map((event) => event.notification.sessionId))].sort(),
    [sessionA.id, sessionB.id].sort(),
    "the inbox view hears about every Session",
  );
  for (const frame of inboxRaw) {
    const notification = (JSON.parse(frame) as { event: { notification: Record<string, unknown> } }).event.notification;
    assert.deepEqual(
      Object.keys(notification).sort(),
      ["createdAt", "delivery", "id", "kind", "message", "readAt", "sessionId", "title"],
      "a notification carries the notification record and no transcript content",
    );
  }
  const notificationB = inboxNotifications.find((event) => event.notification.sessionId === sessionB.id);
  assert.ok(notificationB !== undefined, "Session B's notification reached the inbox view");
  assert.equal(notificationB.notification.kind, "final_approval_needed");
  assert.equal(notificationB.notification.title, "Final approval needed: Session B: the second Session.");
  assert.equal(
    inboxNotifications.some((event) => event.notification.kind === "final_approval_needed" && event.notification.sessionId === sessionA.id),
    true,
    "and Session A's",
  );
  // The inbox view carries the Factory's news and the Session records that can
  // open or clear an inbox item — never transcript content.
  assert.equal(
    inboxClient
      .events()
      .some((event) => event.kind === "transcript.entry" || event.kind === "transcript.delta"),
    false,
    "the inbox subscription never receives transcript content",
  );
  assert.equal(
    inboxClient.events().every((event) => ["notification", "notice", "session", "session.removed"].includes(event.kind)),
    true,
    "the inbox subscription receives notifications, notices and Session records only",
  );

  // --- the control client on Session B: non-vacuous, and nothing from A
  const eventsB = clientB.events();
  assert.ok(eventsB.some((event) => event.kind === "transcript.entry" && event.sessionId === sessionB.id), "client B got B's entries");
  assert.equal(
    clientB.raw.filter((frame) => frame.includes(sessionA.id)).length,
    0,
    "no raw frame of client B carries Session A's id",
  );

  // --- the overview subscriber: Sessions change, no transcript content
  const eventsOverview = overview.events();
  const overviewIds = new Set(
    eventsOverview.filter((event): event is SessionEvent => event.kind === "session").map((event) => event.session.id),
  );
  assert.equal(overviewIds.has(sessionA.id), true, "the overview hears about Session A");
  assert.equal(overviewIds.has(sessionB.id), true, "the overview hears about Session B");
  assert.equal(
    eventsOverview.some((event) => event.kind !== "session"),
    false,
    "the overview subscription receives Session records and nothing else: no transcript, no notifications",
  );

  // --- the session-page subscriber: only its Session's records, no transcript
  const eventsSessionA = sessionViewA.events();
  assert.ok(eventsSessionA.length >= 1, "the session view received events");
  assert.equal(
    eventsSessionA.every((event) => event.kind === "session"),
    true,
    "the session view receives its Session's records alone: notifications go to the inbox view",
  );
  assert.equal(
    eventsSessionA
      .filter((event): event is SessionEvent => event.kind === "session")
      .every((event) => event.session.id === sessionA.id),
    true,
  );
  assert.equal(
    sessionViewA.raw.filter((frame) => frame.includes(sessionB.id)).length,
    0,
    "the session view of A never sees B",
  );

  // Every connection numbers its event frames from 1 without a gap.
  for (const client of [clientA, clientB, overview, sessionViewA, inboxClient]) {
    assert.deepEqual(
      client.seqs(),
      client.seqs().map((_, index) => index + 1),
      "event frames are numbered gaplessly per connection",
    );
  }

  // Unsubscribing stops delivery to that client while the control subscriber
  // of the same Session still receives the event.
  clientA.send({ type: "unsubscribe", view: { kind: "transcript", sessionId: sessionA.id, slot: "worker" } });
  await clientA.waitFor((frame) => frame.type === "unsubscribed", "the unsubscribe ack");
  const beforeA = clientA.events().length;
  const beforeSessionView = sessionViewA.events().length;
  const approval = await postJson(`${daemon.url}/api/sessions/${sessionA.id}/final-approval`, daemon.token, {});
  assert.equal(approval.status, 200, JSON.stringify(approval.body));
  await sessionViewA.waitEvent(
    (event) => event.kind === "session" && event.session.id === sessionA.id && event.session.status === "completed",
    "the completed Session on the session view (the control)",
  );
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(clientA.events().length, beforeA, "the unsubscribed client received nothing after the unsubscribe");
  assert.ok(sessionViewA.events().length > beforeSessionView, "the control subscriber did receive the event");
});

// ---------------------------------------------------------------------------
// partial tokens then the finalized entry
// ---------------------------------------------------------------------------

test("a streaming turn sends partial tokens and then one finalized entry, and the JSONL holds only the entry", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-ws-stream-"));
  const FULL = "Partial tokens stream to subscribers before the final entry.";
  const scriptFile = writeScript(dir, "faux-script.json", {
    tokensPerSecond: 45,
    agents: {
      worker: [
        {
          text: FULL,
          delayMs: 900,
          toolCalls: [
            { name: "submit_result", arguments: { summary: "Streamed.", report: "Streamed report.", artifacts: [] } },
          ],
        },
      ],
      reviewer: [{ toolCalls: [{ name: "accept_result", arguments: { feedback: "ok", verification: [] } }] }],
    },
  });
  const daemon = await startDaemonProcess({ env: { PAT_A_MAT_FAUX_SCRIPT: scriptFile } });
  const clients: WsClient[] = [];
  t.after(async () => {
    for (const client of clients) client.close();
    await daemon.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const session = await launch(daemon, "Stream the answer.");
  const client = new WsClient(wsUrl(daemon));
  clients.push(client);
  await client.auth(daemon.token);
  await client.subscribe({ kind: "transcript", sessionId: session.id, slot: "worker" });

  await waitForStatus(daemon, session.id, ["awaiting_final_approval"], 90_000);

  const events = client.events();
  const deltas = events.filter((event): event is TranscriptDeltaEvent => event.kind === "transcript.delta");
  assert.ok(deltas.length >= 2, `partial tokens arrived as several deltas: ${deltas.length}`);
  assert.equal(deltas[0]?.phase, "start", "the stream opens with a start");
  const textDeltas = deltas.filter((delta) => delta.phase === "delta" && delta.field === "text");
  assert.ok(textDeltas.length >= 2, "the text arrived in chunks");
  const streamed = textDeltas.map((delta) => delta.text ?? "").join("");
  assert.equal(streamed, FULL, "the deltas concatenate to the whole answer");

  // The finalized assistant entry comes after every delta, exactly once.
  const rawTypes = client.frames
    .filter((frame) => frame.type === "event")
    .map((frame) => {
      const event = frame.event as FactoryEvent;
      return event.kind === "transcript.delta" ? `delta:${event.phase}` : `${event.kind}:${JSON.stringify(event).includes(FULL) ? "full" : "other"}`;
    });
  const firstDelta = rawTypes.findIndex((type) => type.startsWith("delta:"));
  const finalEntry = rawTypes.findIndex((type) => type === "transcript.entry:full");
  assert.ok(firstDelta >= 0 && finalEntry > firstDelta, `deltas precede the final entry: ${rawTypes.join(" ")}`);
  const fullEntries = events.filter(
    (event): event is TranscriptEntryEvent =>
      event.kind === "transcript.entry" && JSON.stringify(event.entry.message).includes(FULL),
  );
  assert.equal(fullEntries.length, 1, "the streamed answer is finalized exactly once");
  assert.equal(fullEntries[0]?.entry.role, "assistant");

  // The JSONL transcript holds the finalized entry once and no partial token.
  const transcriptFile = path.join(daemon.home, "sessions", session.id, "agents", "worker", "transcript.jsonl");
  const lines = fs
    .readFileSync(transcriptFile, "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as { seq: number; role: string; message: unknown });
  const storedAssistant = lines.filter((line) => line.role === "assistant" && JSON.stringify(line.message).includes(FULL));
  assert.equal(storedAssistant.length, 1, "the assistant message is one stored entry");
  assert.equal(storedAssistant[0]?.seq, (fullEntries[0] as TranscriptEntryEvent).entry.seq);
  assert.equal(
    lines.some((line) => JSON.stringify(line).includes('"phase"')),
    false,
    "no delta record is written to the JSONL transcript",
  );
  for (const delta of textDeltas) {
    const chunk = delta.text ?? "";
    if (chunk.length === 0 || chunk === FULL) continue;
    if (chunk.length < 4) continue; // a short chunk can occur inside other words
    assert.equal(
      lines.some((line) => JSON.stringify(line.message).includes(`"text":"${chunk}"`)),
      false,
      `a partial chunk is not stored as a message: ${chunk}`,
    );
  }
});
