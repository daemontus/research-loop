/**
 * The disk guard end to end (ticket 14), with a **fake free-space probe**, real
 * rootless Podman Containers and scripted faux turns: one in-process daemon,
 * two real Sessions, the API, a WebSocket client and a browser.
 *
 * Three Sessions run: two stop at `awaiting_final_approval` (non-terminal) and
 * one completes (terminal). Then the probe reports 1 GiB free, below the
 * 10 GiB default threshold, and the guard's own timer notices:
 *
 * - **both** non-terminal Sessions are paused (API `paused: true`, the badge in
 *   the Dashboard), the completed one is left alone;
 * - the owner is notified: a durable notice from `GET /api/notices`, a `notice`
 *   event on the WebSocket, and the Dashboard's banner — which the Operator
 *   dismisses;
 * - a new launch is refused with `409 disk_guard_active`;
 * - a human message to the paused Session makes no model request: the faux
 *   trace does not grow;
 * - when free space recovers the guard clears itself and **resumes nothing**;
 *   the Operator resumes the Session, and the message it was sent is delivered.
 *
 * Nothing here is faked except free space and the model: the Sessions run real
 * Containers and real Sandboxes, and the pause is checked through the API, the
 * events and the faux request trace.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { chromium, type Page } from "playwright";
import { WebSocket } from "ws";

import { startDaemon } from "../src/daemon/server.ts";
import type { EventView, FactoryEvent, OwnerNotice, Session } from "../src/schema.ts";
import type { FreeSpaceProbe } from "../src/storage/disk.ts";
import { getJson, postJson, removeTestHome, waitFor, completeSetup } from "./helpers/daemon.ts";
import { readTrace, sessionOf, settle, writeScript } from "./helpers/session.ts";

const GiB = 1024 ** 3;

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

type Frame = Record<string, unknown> & { type?: string };

function viewMatches(actual: unknown, wanted: EventView): boolean {
  return JSON.stringify(actual) === JSON.stringify(wanted);
}

/** A minimal WebSocket client: authenticate, subscribe, collect event frames. */
class Events {
  readonly frames: Frame[] = [];
  #ws: WebSocket;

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
  }

  /** Subscribe to one more view on the same connection, and wait for its ack. */
  async subscribe(view: EventView): Promise<void> {
    this.#ws.send(JSON.stringify({ type: "subscribe", view }));
    await waitFor(
      `the subscribed ack for the ${view.kind} view`,
      async () =>
        this.frames.find((frame) => frame.type === "subscribed" && viewMatches(frame.view, view)) ? true : null,
      { timeoutMs: 10_000, intervalMs: 10 },
    );
  }

  events(): FactoryEvent[] {
    return this.frames.filter((frame) => frame.type === "event").map((frame) => frame.event as FactoryEvent);
  }

  close(): void {
    try {
      this.#ws.close();
    } catch {
      // already gone
    }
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
  await page.getByTestId("launch-prompt").waitFor({ timeout: 20_000 });
  await page.locator('[data-testid="connection-status"][data-status="live"]').waitFor({ timeout: 20_000 });
}

test("crossing the threshold pauses the running Session, leaves the finished one alone, notifies the owner and refuses new launches", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-a-mat-guard-e2e-"));
  const home = path.join(dir, "home");
  fs.mkdirSync(home, { recursive: true });
  const scriptFile = writeScript(dir, "faux-script.json", {
    agents: {
      // The worker submits the result, then answers the Operator's human
      // messages with one text-only turn each (the second one only after the
      // Session is resumed).
      worker: [
        {
          text: "Submitting.",
          usage: { input: 1000, output: 100 },
          toolCalls: [{ name: "submit_result", arguments: { summary: "done", report: "Done.", artifacts: [] } }],
        },
        { text: "Noted, thank you." },
        { text: "Noted as well." },
      ],
      // The reviewer starts a real Container with list_dir, then accepts.
      reviewer: [
        { text: "Looking around.", toolCalls: [{ name: "list_dir", arguments: { path: "." } }] },
        {
          text: "Accepted.",
          usage: { input: 200, output: 10 },
          toolCalls: [{ name: "accept_result", arguments: { feedback: "ok", verification: [] } }],
        },
      ],
    },
  });
  const traceFile = path.join(dir, "faux-trace.jsonl");
  const token = "pat_guard-e2e-token";
  const probe = fakeProbe(50 * GiB);
  const daemon = await startDaemon({
    home,
    port: 0,
    env: { ...process.env, PAT_A_MAT_FAUX_SCRIPT: scriptFile, PAT_A_MAT_FAUX_TRACE: traceFile, PAT_A_MAT_TOKEN: token },
    log: () => {},
    freeSpace: probe,
    diskGuardIntervalMs: 150,
  });
  t.after(async () => {
    await daemon.close();
    removeTestHome(home);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const url = (route: string): string => `${daemon.url}${route}`;
  const sessionAt = async (id: string): Promise<Session> => {
    const response = await getJson(url(`/api/sessions/${id}`), token);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return sessionOf(response.body);
  };
  const waitStatus = (id: string, statuses: string[]): Promise<Session> =>
    waitFor(
      `Session ${id} to be ${statuses.join(" or ")}`,
      async () => {
        const session = await sessionAt(id);
        return statuses.includes(session.status) ? session : null;
      },
      { timeoutMs: 90_000 },
    );

  assert.equal(daemon.factory.diskGuard.armed, true, "the daemon's guard loop is running");
  assert.equal(daemon.factory.diskGuard.active, false);

  // -- two real Sessions ---------------------------------------------------
  const waiting = await postJson(url("/api/sessions"), token, {
    prompt: "Wait for the Operator's sign-off.",
    model: "faux/m1",
  });
  assert.equal(waiting.status, 201, JSON.stringify(waiting.body));
  const waitingId = sessionOf(waiting.body).id;
  await waitStatus(waitingId, ["awaiting_final_approval"]);

  // A second non-terminal Session: the guard must pause **all** of them.
  const waiting2 = await postJson(url("/api/sessions"), token, {
    prompt: "Wait for the Operator's sign-off too.",
    model: "faux/m1",
  });
  assert.equal(waiting2.status, 201, JSON.stringify(waiting2.body));
  const waiting2Id = sessionOf(waiting2.body).id;
  await waitStatus(waiting2Id, ["awaiting_final_approval"]);

  const finished = await postJson(url("/api/sessions"), token, {
    prompt: "Finish at once.",
    model: "faux/m1",
    autoApproveFinal: true,
  });
  assert.equal(finished.status, 201, JSON.stringify(finished.body));
  const finishedId = sessionOf(finished.body).id;
  await waitStatus(finishedId, ["completed"]);

  // -- the disk numbers before anything happens ---------------------------
  const storageBefore = (await getJson(url("/api/storage"), token)).body as {
    filesystem: { freeBytes: number; totalBytes: number };
    guard: { active: boolean; thresholdBytes: number; activatedAt: string | null };
    sessions: Array<{ sessionId: string; archived: boolean; totalBytes: number; layers: Array<{ id: string; kind: string; inStack: boolean; bytes: number }> }>;
  };
  assert.equal(storageBefore.filesystem.freeBytes, 50 * GiB, "the report reads the probe");
  assert.equal(storageBefore.filesystem.totalBytes, 500 * GiB);
  assert.equal(storageBefore.guard.active, false);
  assert.equal(storageBefore.guard.thresholdBytes, 10 * GiB, "the default threshold is 10 GiB");
  assert.equal(storageBefore.guard.activatedAt, null);
  const waitingStorage = storageBefore.sessions.find((entry) => entry.sessionId === waitingId);
  assert.ok(waitingStorage !== undefined, "the running Session is listed with its disk use");
  assert.ok(waitingStorage.layers.length >= 2, "its base Layer and the integrated Checkpoint are both Layers");
  assert.ok(waitingStorage.layers.every((layer) => layer.inStack), "both are part of its stack");
  assert.ok(waitingStorage.totalBytes > 0);
  const finishedStorage = storageBefore.sessions.find((entry) => entry.sessionId === finishedId);
  assert.ok(finishedStorage !== undefined);
  assert.equal(finishedStorage.layers.length, 1, "a completed Session's Sandbox is one flattened Layer");
  assert.equal(finishedStorage.layers[0]?.kind, "flattened");

  // -- the browser, open before anything crosses --------------------------
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await unlock(page, daemon.url, token);
  const waitingRow = page.locator(`[data-testid="session"][data-session-id="${waitingId}"]`);
  await waitingRow.waitFor({ timeout: 30_000 });
  assert.match((await page.getByTestId("storage-free").textContent()) ?? "", /^50\.0 GB free$/);
  assert.equal((await page.getByTestId("disk-guard-banner").count()), 0, "no guard banner before the crossing");
  const diskCell = waitingRow.getByTestId("session-disk");
  const diskBytes = Number(await diskCell.getAttribute("data-bytes"));
  assert.ok(diskBytes > 0, `the overview shows the Session's real disk use (${String(diskBytes)} bytes)`);
  assert.match((await diskCell.textContent()) ?? "", /^[\d.]+ (B|kB|MB|GB)$/);
  assert.equal((await waitingRow.getByTestId("session-paused").count()), 0, "the Session is not paused yet");

  // -- a WebSocket client watching the factory overview and the inbox -----
  // Two subscriptions on the one connection, as the Dashboard has: the
  // overview for the Sessions, the `inbox` view for the Factory's own news —
  // the disk guard's notice reaches the inbox view and no other (R1).
  const events = new Events(`${daemon.url.replace(/^http/, "ws")}/api/events`);
  t.after(() => events.close());
  await events.start(token, { kind: "overview" });
  await events.subscribe({ kind: "inbox" });

  // -- a human message works while the guard is quiet ---------------------
  const requestsBefore = readTrace(traceFile).length;
  const firstMessage = await postJson(url(`/api/sessions/${waitingId}/agents/worker/messages`), token, {
    text: "Please note this.",
  });
  assert.equal(firstMessage.status, 201, JSON.stringify(firstMessage.body));
  await waitFor(
    "the worker to answer the human message",
    async () =>
      (readTrace(traceFile).length > requestsBefore &&
        (
          (await getJson(url(`/api/sessions/${waitingId}/agents/worker/messages`), token)).body as {
            messages: Array<{ deliveredAt: string | null }>;
          }
        ).messages.every((message) => message.deliveredAt !== null)) === true
        ? true
        : null,
    { timeoutMs: 60_000 },
  );
  assert.equal((await sessionAt(waitingId)).status, "awaiting_final_approval", "a human turn does not move the Session");

  // -- the threshold is crossed --------------------------------------------
  probe.set(1 * GiB);
  await waitFor(
    "the disk guard to pause the running Session",
    async () => ((await sessionAt(waitingId)).paused ? true : null),
    { timeoutMs: 30_000, intervalMs: 100 },
  );
  const afterCrossing = (await getJson(url("/api/storage"), token)).body as typeof storageBefore;
  assert.equal(afterCrossing.guard.active, true);
  assert.notEqual(afterCrossing.guard.activatedAt, null);
  assert.equal(afterCrossing.filesystem.freeBytes, 1 * GiB);
  assert.equal((await sessionAt(waitingId)).status, "awaiting_final_approval", "pausing does not move its status");
  await waitFor(
    "the disk guard to pause the second running Session",
    async () => ((await sessionAt(waiting2Id)).paused ? true : null),
    { timeoutMs: 30_000, intervalMs: 100 },
  );
  assert.equal((await sessionAt(waiting2Id)).status, "awaiting_final_approval");
  const finishedNow = await sessionAt(finishedId);
  assert.equal(finishedNow.paused, false, "a completed Session is not paused by the guard");
  assert.equal(finishedNow.status, "completed");

  // The owner notice: a durable record, a live event, and the banner.
  const notices = (await getJson(url("/api/notices"), token)).body as { notices: OwnerNotice[] };
  assert.equal(notices.notices.length, 1, "one crossing, one notice");
  const notice = notices.notices[0];
  assert.ok(notice !== undefined);
  assert.equal(notice.kind, "disk_guard");
  assert.equal(notice.title, "Free disk space is below the threshold");
  assert.equal(notice.sessionId, null, "the disk guard's notice is about the Factory, not one Session");
  assert.equal(notice.readAt, null);
  assert.match(notice.message, /1\.0 GB free/);
  assert.match(notice.message, /10\.0 GB/);
  await waitFor(
    "the notice event on the WebSocket",
    async () => (events.events().some((event) => event.kind === "notice" && event.notice.id === notice.id) ? true : null),
    { timeoutMs: 15_000, intervalMs: 20 },
  );
  const noticeEvent = events.events().find((event) => event.kind === "notice");
  assert.ok(noticeEvent !== undefined && noticeEvent.kind === "notice");
  assert.deepEqual(noticeEvent.notice, notice, "the event carries the same notice the API lists");
  assert.ok(
    events.events().some((event) => event.kind === "session" && event.session.id === waitingId && event.session.paused),
    "the paused Session was published as a session event too",
  );

  // A paused Session makes no model request: a human message waits for it.
  const requestsWhilePaused = readTrace(traceFile).length;
  const secondMessage = await postJson(url(`/api/sessions/${waitingId}/agents/worker/messages`), token, {
    text: "This one waits for the resume.",
  });
  assert.equal(secondMessage.status, 201, JSON.stringify(secondMessage.body));
  await settle(1_200);
  assert.equal(readTrace(traceFile).length, requestsWhilePaused, "no model request while the guard has the Session paused");
  const pending = (await getJson(url(`/api/sessions/${waitingId}/agents/worker/messages`), token)).body as {
    messages: Array<{ text: string; deliveredAt: string | null }>;
  };
  assert.equal(
    pending.messages.find((message) => message.text === "This one waits for the resume.")?.deliveredAt,
    null,
    "the message is still pending",
  );

  // A new launch is refused while the guard is active.
  const refused = await postJson(url("/api/sessions"), token, { prompt: "One more, please.", model: "faux/m1" });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal((refused.body as { error: { code: string } }).error.code, "disk_guard_active");
  const listed = (await getJson(url("/api/sessions"), token)).body as { sessions: Session[] };
  assert.equal(listed.sessions.length, 3, "the refused launch created no Session");

  // A live Session cannot be archived, deleted or purged either.
  for (const route of ["archive", "delete", "purge"]) {
    const early = await postJson(url(`/api/sessions/${waitingId}/${route}`), token, {});
    assert.equal(early.status, 409, `${route} of a running Session is refused`);
    assert.equal((early.body as { error: { code: string } }).error.code, "invalid_state");
  }

  // -- the Dashboard: the guard's banner, the notice and the paused badge --
  await page.getByTestId("disk-guard-banner").waitFor({ timeout: 20_000 });
  assert.match((await page.getByTestId("disk-guard-banner").textContent()) ?? "", /disk guard is active/i);
  await page.getByTestId("notice-banner").waitFor({ timeout: 20_000 });
  assert.equal((await page.getByTestId("notice-message").textContent())?.trim(), notice.message);
  await waitingRow.locator('[data-testid="session-paused"]').waitFor({ timeout: 20_000 });
  // The Operator dismisses the notice: the banner goes and the record is read.
  await page.getByTestId("notice-dismiss").click();
  await waitFor(
    "the notice banner to disappear",
    async () => ((await page.getByTestId("notice-banner").count()) === 0 ? true : null),
    { timeoutMs: 10_000, intervalMs: 50 },
  );
  await waitFor(
    "the notice to be marked read in the daemon",
    async () => {
      const list = (await getJson(url("/api/notices"), token)).body as { notices: OwnerNotice[] };
      return list.notices.every((entry) => entry.readAt !== null) ? true : null;
    },
    { timeoutMs: 10_000, intervalMs: 50 },
  );

  // -- free space recovers: the guard clears and resumes nothing ------------
  probe.set(50 * GiB);
  await waitFor(
    "the disk guard to clear",
    async () =>
      ((await getJson(url("/api/storage"), token)).body as typeof storageBefore).guard.active ? null : true,
    { timeoutMs: 30_000, intervalMs: 100 },
  );
  await settle(700);
  assert.equal((await sessionAt(waitingId)).paused, true, "the guard does not resume the Sessions it paused");
  assert.equal(
    readTrace(traceFile).length,
    requestsWhilePaused,
    "and the pending human message is not delivered on its own",
  );
  // The Operator resumes: the message that waited is delivered at once.
  const resumed = await postJson(url(`/api/sessions/${waitingId}/resume`), token, {});
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  assert.equal(sessionOf(resumed.body).paused, false);
  await waitFor(
    "the pending human message to be delivered after the resume",
    async () => (readTrace(traceFile).length > requestsWhilePaused ? true : null),
    { timeoutMs: 60_000 },
  );
  assert.equal((await sessionAt(waitingId)).status, "awaiting_final_approval");

  // -- a finished Session is archived, and a real Sandbox is gone -----------
  const aborted = await postJson(url(`/api/sessions/${waitingId}/abort`), token, {});
  assert.equal(aborted.status, 200, JSON.stringify(aborted.body));
  assert.equal(sessionOf(aborted.body).status, "aborted");
  const archived = await postJson(url(`/api/sessions/${waitingId}/archive`), token, {});
  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  assert.equal(sessionOf(archived.body).archived, true);
  assert.equal(fs.existsSync(path.join(home, "sessions", waitingId, "sandbox", "layers")), false);
  assert.equal(fs.existsSync(path.join(home, "sessions", waitingId, "agents", "worker", "transcript.jsonl")), true);
  const hazards = await getJson(url(`/api/sessions/${finishedId}/hazards`), token);
  assert.equal(hazards.status, 200);
  assert.deepEqual(hazards.body, { repos: [], hasHazards: false }, "a Sandbox with no repository has no hazards");
  assert.equal(
    (await getJson(url(`/api/sessions/${waitingId}/agents/worker/transcript?limit=5`), token)).status,
    200,
    "an archived Session's transcript stays readable",
  );
});
