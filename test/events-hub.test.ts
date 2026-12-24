/**
 * The live-event hub (ticket 11) as a unit: authentication in the first frame,
 * per-view subscription scoping, unsubscribe, the bounded queue with drop and
 * resync, and closing a slow client.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  EventConnection,
  EventHub,
  WS_CLOSE_GOING_AWAY,
  WS_CLOSE_TOO_SLOW,
  WS_CLOSE_UNAUTHORIZED,
  type ConnectionSink,
  type EventHubOptions,
  type EventViewLookup,
} from "../src/daemon/events.ts";
import type { EventView, FactoryEvent, Session, TranscriptEntry } from "../src/schema.ts";

class FakeSink implements ConnectionSink {
  frames: string[] = [];
  closes: Array<{ code: number; reason: string }> = [];
  open = true;
  buffered = 0;

  send(text: string): void {
    this.frames.push(text);
  }

  close(code: number, reason: string): void {
    this.closes.push({ code, reason });
    this.open = false;
  }

  isOpen(): boolean {
    return this.open;
  }

  bufferedBytes(): number {
    return this.buffered;
  }

  parsed(): Array<Record<string, unknown>> {
    return this.frames.map((frame) => JSON.parse(frame) as Record<string, unknown>);
  }

  events(): Array<{ seq: number; event: FactoryEvent }> {
    return this.parsed().filter((frame) => frame.type === "event") as unknown as Array<{
      seq: number;
      event: FactoryEvent;
    }>;
  }

  last(): Record<string, unknown> | undefined {
    return this.parsed().at(-1);
  }
}

/** The tree limits a Session has when its launch named none (ticket 22). */
const NO_LIMITS: Session["limits"] = {
  maxDepth: 6,
  maxConcurrentActiveAgents: 16,
  maxTotalSpawned: null,
  maxReviewRejections: null,
};

/** No usage: the events hub does not care about it, but a Session always carries it (ticket 13). */
const NO_USAGE: Session["usage"] = {
  requests: 0,
  unpricedRequests: 0,
  tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  costMicros: 0,
};

function sessionOf(id: string, status = "worker_working"): Session {
  return {
    id,
    workflow: "one-shot",
    prompt: `prompt for ${id}`,
    model: "faux/m1",
    // The Project and the Git identity are ticket 30's fields; the hub only
    // carries them along.
    project: null,
    identity: null,
    autoApproveFinal: false,
    status: status as Session["status"],
    paused: false,
    // The pause reason and the recipients are ticket 15's fields; the hub only
    // carries them along.
    pauseReason: null,
    pauseDetail: null,
    recipients: [],
    // Archived, its archive time and its finish time are ticket 14's fields;
    // the hub only carries them along.
    archived: false,
    archivedAt: null,
    finishedAt: null,
    environment: "default",
    image: null,
    secrets: [],
    skills: [],
    // The per-Slot bindings are ticket 18's field and the Plan is ticket 19's;
    // the hub only carries them along.
    bindings: [],
    plan: null,
    issueSet: null,
    epic: null,
    issue: null,
    // The Tiers and the Subagent tree are ticket 20's fields, and the Workflow
    // options are ticket 21's; the hub only carries them along.
    approach: null,
    questions: [],
    tiers: [],
    options: {},
    subagents: [],
    // The tree limits and the token budget are ticket 22's fields.
    limits: NO_LIMITS,
    tokenBudget: null,
    error: null,
    usage: NO_USAGE,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    agents: [
      {
        id: `agt_w_${id}`,
        sessionId: id,
        slot: "worker",
        role: "worker",
        model: "faux/m1",
        status: "idle",
        container: "stopped",
        usage: NO_USAGE,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: `agt_r_${id}`,
        sessionId: id,
        slot: "reviewer",
        role: "reviewer",
        model: "faux/m1",
        status: "idle",
        container: "stopped",
        usage: NO_USAGE,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
  };
}

function entryOf(sessionId: string, slot: string, seq: number): TranscriptEntry {
  return {
    seq,
    id: `ent_${sessionId}_${slot}_${seq}`,
    at: "2026-01-01T00:00:00.000Z",
    sessionId,
    agentId: `agt_${slot}_${sessionId}`,
    slot,
    role: "assistant",
    source: "agent",
    message: { role: "assistant", content: [{ type: "text", text: `entry ${seq}` }] },
  };
}

const ALL_VIEWS: EventViewLookup = {
  exists: (view: EventView): boolean =>
    view.kind === "overview" ||
    view.kind === "inbox" ||
    (view.kind === "session" && (view.sessionId === "ses_a" || view.sessionId === "ses_b")) ||
    (view.kind === "transcript" &&
      (view.sessionId === "ses_a" || view.sessionId === "ses_b") &&
      (view.slot === "worker" || view.slot === "reviewer")),
};

function makeHub(overrides: Partial<EventHubOptions> = {}): EventHub {
  return new EventHub({
    token: "pat_test-token",
    lookup: ALL_VIEWS,
    ...overrides,
  });
}

function connected(hub: EventHub): { sink: FakeSink; connection: EventConnection } {
  const sink = new FakeSink();
  const connection = hub.attach(sink);
  connection.receive(JSON.stringify({ type: "auth", token: "pat_test-token" }));
  assert.deepEqual(sink.parsed()[0], { type: "auth.ok" });
  return { sink, connection };
}

test("a connection must authenticate in its first frame and cannot subscribe first", () => {
  const hub = makeHub({ authTimeoutMs: 50 });
  const unauthenticated = new FakeSink();
  hub.attach(unauthenticated);
  // Nothing is delivered before authentication.
  hub.sessionChanged(sessionOf("ses_a"));
  assert.deepEqual(unauthenticated.frames, []);

  // A subscribe before auth is refused and closes the socket with 4401.
  const subscribeFirst = new FakeSink();
  const connection = hub.attach(subscribeFirst);
  connection.receive(JSON.stringify({ type: "subscribe", view: { kind: "overview" } }));
  assert.equal(subscribeFirst.parsed()[0]?.type, "error");
  assert.equal(subscribeFirst.parsed()[0]?.code, "unauthorized");
  assert.equal(subscribeFirst.closes[0]?.code, WS_CLOSE_UNAUTHORIZED);
  assert.equal(hub.size, 1, "the closed connection is forgotten");

  // A wrong token is refused the same way, and no subscription is recorded.
  const wrong = new FakeSink();
  const wrongConnection = hub.attach(wrong);
  wrongConnection.receive(JSON.stringify({ type: "auth", token: "pat_wrong" }));
  assert.equal(wrong.parsed()[0]?.code, "unauthorized");
  assert.equal(wrong.closes[0]?.code, WS_CLOSE_UNAUTHORIZED);
  assert.deepEqual(wrongConnection.subscriptions, []);

  // A second auth frame after auth is an error, not a re-auth.
  const { sink, connection: authed } = connected(hub);
  authed.receive(JSON.stringify({ type: "auth", token: "pat_test-token" }));
  assert.equal(sink.last()?.type, "error");
  assert.equal(sink.last()?.code, "invalid_request");
});

test("a connection that never authenticates is closed with 4401 after the timeout", async () => {
  const hub = makeHub({ authTimeoutMs: 40 });
  const sink = new FakeSink();
  hub.attach(sink);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(sink.parsed()[0]?.type, "error");
  assert.equal(sink.parsed()[0]?.code, "unauthorized");
  assert.equal(sink.closes[0]?.code, WS_CLOSE_UNAUTHORIZED);
  assert.equal(hub.size, 0);
});

test("events go only to the views that subscribed to them, with per-connection seq numbers", () => {
  const hub = makeHub();
  const transcriptA = connected(hub); // ses_a / worker transcript
  const transcriptB = connected(hub); // ses_b / worker transcript
  const sessionA = connected(hub); // ses_a session view
  const overview = connected(hub);

  transcriptA.connection.receive(
    JSON.stringify({ type: "subscribe", view: { kind: "transcript", sessionId: "ses_a", slot: "worker" } }),
  );
  transcriptB.connection.receive(
    JSON.stringify({ type: "subscribe", view: { kind: "transcript", sessionId: "ses_b", slot: "worker" } }),
  );
  sessionA.connection.receive(JSON.stringify({ type: "subscribe", view: { kind: "session", sessionId: "ses_a" } }));
  overview.connection.receive(JSON.stringify({ type: "subscribe", view: { kind: "overview" } }));
  for (const client of [transcriptA, transcriptB, sessionA, overview]) {
    assert.equal(client.sink.last()?.type, "subscribed");
  }

  // Publish a mix of events across both Sessions and both Slots.
  hub.sessionChanged(sessionOf("ses_a", "reviewer_reviewing"));
  hub.transcriptEntry(entryOf("ses_a", "worker", 1));
  hub.transcriptEntry(entryOf("ses_a", "reviewer", 1));
  hub.transcriptDelta({ sessionId: "ses_a", slot: "worker", phase: "delta", field: "text", text: "hel" });
  hub.sessionChanged(sessionOf("ses_b", "worker_working"));
  hub.transcriptEntry(entryOf("ses_b", "worker", 1));

  const kinds = (client: { sink: FakeSink }): string[] =>
    client.sink.events().map((frame) => `${frame.event.kind}:${JSON.stringify(frame.event).includes("ses_a") ? "a" : "b"}`);

  // The client subscribed to Agent ses_a/worker sees its Agent's events and
  // its Session's changes — and no event from ses_b, nor the reviewer's.
  assert.deepEqual(kinds(transcriptA), [
    "session:a",
    "transcript.entry:a",
    "transcript.delta:a",
  ]);
  assert.deepEqual(
    transcriptA.sink.events().map((frame) => frame.seq),
    [1, 2, 3],
    "event frames are numbered from 1 on each connection",
  );
  assert.equal(
    transcriptA.sink.frames.some((frame) => frame.includes("ses_b")),
    false,
    "no frame of the transcript subscription carries another Session",
  );
  assert.equal(
    transcriptA.sink.events().some((frame) => frame.event.kind === "transcript.entry" && frame.event.slot === "reviewer"),
    false,
  );

  // The control client on the other Session gets its own events (non-vacuous)
  // and nothing from ses_a.
  assert.deepEqual(kinds(transcriptB), ["session:b", "transcript.entry:b"]);
  assert.equal(
    transcriptB.sink.frames.some((frame) => frame.includes("ses_a")),
    false,
  );

  // The Session view gets only its Session's changes, never transcript content.
  assert.deepEqual(kinds(sessionA), ["session:a"]);
  assert.equal(
    sessionA.sink.events().some((frame) => frame.event.kind !== "session"),
    false,
  );

  // The overview subscriber gets every Session's changes and no transcript events.
  assert.deepEqual(kinds(overview), ["session:a", "session:b"]);
  assert.equal(
    overview.sink.events().some((frame) => frame.event.kind !== "session"),
    false,
  );

  assert.equal(hub.size, 4);
});

test("unsubscribing stops delivery while another subscriber still receives the same events", () => {
  const hub = makeHub();
  const one = connected(hub);
  const control = connected(hub);
  const view = { kind: "transcript", sessionId: "ses_a", slot: "worker" } as const;
  one.connection.receive(JSON.stringify({ type: "subscribe", view }));
  control.connection.receive(JSON.stringify({ type: "subscribe", view }));
  hub.transcriptEntry(entryOf("ses_a", "worker", 1));
  assert.equal(one.sink.events().length, 1);
  assert.equal(control.sink.events().length, 1);

  one.connection.receive(JSON.stringify({ type: "unsubscribe", view }));
  assert.equal(one.sink.last()?.type, "unsubscribed");
  assert.deepEqual(one.connection.subscriptions, []);
  hub.transcriptEntry(entryOf("ses_a", "worker", 2));
  hub.sessionChanged(sessionOf("ses_a"));
  assert.equal(one.sink.events().length, 1, "no event after the unsubscribe");
  assert.equal(control.sink.events().length, 3, "the control subscriber still gets both events");
});

test("subscribing to a view that does not exist is an error and adds no subscription", () => {
  const hub = makeHub();
  const { sink, connection } = connected(hub);
  connection.receive(JSON.stringify({ type: "subscribe", view: { kind: "session", sessionId: "ses_missing" } }));
  assert.equal(sink.last()?.type, "error");
  assert.equal(sink.last()?.code, "not_found");
  assert.deepEqual(connection.subscriptions, []);
  connection.receive(
    JSON.stringify({ type: "subscribe", view: { kind: "transcript", sessionId: "ses_a", slot: "nope" } }),
  );
  assert.equal(sink.last()?.code, "not_found");
  assert.deepEqual(connection.subscriptions, []);
  // A malformed frame is refused without closing an authenticated connection.
  connection.receive("{not json");
  assert.equal(sink.last()?.code, "invalid_request");
  connection.receive(JSON.stringify({ type: "subscribe", view: { kind: "overview", extra: 1 } }));
  assert.equal(sink.last()?.code, "invalid_request");
  assert.equal(connection.closed, false);
});

test("a congested client is queued up to the bound, dropped and told to resync, then delivered again", async () => {
  const hub = makeHub({
    maxQueuedFrames: 3,
    maxQueuedBytes: 1_000_000,
    maxBufferedBytes: 100,
    drainPollMs: 5,
    maxCongestedMs: 5_000,
  });
  const { sink, connection } = connected(hub);
  connection.receive(JSON.stringify({ type: "subscribe", view: { kind: "overview" } }));
  sink.buffered = 500; // the socket stops draining

  // Two events fit in the queue: nothing is sent while the socket is stalled.
  hub.sessionChanged(sessionOf("ses_a"));
  hub.sessionChanged(sessionOf("ses_a", "reviewer_reviewing"));
  assert.equal(sink.events().length, 0, "no frame goes out while the socket is congested");

  // The socket drains: the queued frames are delivered in order, numbered from 1.
  sink.buffered = 0;
  await new Promise((resolve) => setTimeout(resolve, 30));
  const delivered = sink.events();
  assert.deepEqual(
    delivered.map((frame) => frame.seq),
    [1, 2],
  );
  assert.equal(sink.parsed().some((frame) => frame.type === "resync"), false, "a queue that fits needs no resync");

  // Stall again and overflow the 3-frame queue: the queued events are dropped
  // (not delivered out of order) and further events are dropped until a resync.
  sink.buffered = 500;
  for (let index = 1; index <= 6; index += 1) hub.sessionChanged(sessionOf("ses_b"));
  assert.equal(sink.events().length, 2, "the overflowed queue was never sent");
  assert.equal(connection.lastSeq, 2);

  sink.buffered = 0;
  await new Promise((resolve) => setTimeout(resolve, 30));
  const resync = sink.parsed().find((frame) => frame.type === "resync");
  assert.ok(resync !== undefined, "a resync frame arrives once the socket drained");
  assert.equal(resync.lastSeq, 2, "lastSeq is the last frame actually delivered");

  // Delivery resumes after the resync; the seq continues from where it was.
  hub.sessionChanged(sessionOf("ses_a", "completed"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  const afterResync = sink.events();
  assert.equal(afterResync.length, 3);
  assert.equal(afterResync[2]?.seq, 3, "the seq after the resync follows the last delivered frame");
  assert.equal((afterResync[2]?.event as { session: Session }).session.id, "ses_a");
});

test("a client that stops reading is closed with 1008 after the congested bound", async () => {
  const hub = makeHub({
    maxQueuedFrames: 2,
    maxBufferedBytes: 100,
    drainPollMs: 5,
    maxCongestedMs: 25,
  });
  const { sink, connection } = connected(hub);
  connection.receive(JSON.stringify({ type: "subscribe", view: { kind: "overview" } }));
  sink.buffered = 500;
  for (let index = 1; index <= 5; index += 1) hub.sessionChanged(sessionOf("ses_a"));
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(sink.closes.at(-1)?.code, WS_CLOSE_TOO_SLOW);
  assert.equal(connection.closed, true);
  assert.equal(hub.size, 0);
});

test("closeAll closes every connection with the going-away code", () => {
  const hub = makeHub();
  const one = connected(hub);
  const two = connected(hub);
  hub.closeAll(WS_CLOSE_GOING_AWAY, "shutdown");
  assert.equal(one.sink.closes[0]?.code, WS_CLOSE_GOING_AWAY);
  assert.equal(two.sink.closes[0]?.code, WS_CLOSE_GOING_AWAY);
  assert.equal(hub.size, 0);
  // Publishing after shutdown is harmless.
  hub.sessionChanged(sessionOf("ses_a"));
  assert.equal(one.sink.events().length, 0);
});

test("a client frame larger than the schema or garbage never crashes the hub", () => {
  const hub = makeHub();
  const { sink, connection } = connected(hub);
  connection.receive("null");
  assert.equal(sink.last()?.type, "error");
  connection.receive(JSON.stringify({ type: "subscribe" }));
  assert.equal(sink.last()?.type, "error");
  connection.receive(JSON.stringify({ type: "unknown" }));
  assert.equal(sink.last()?.code, "invalid_request");
  assert.equal(connection.authenticated, true);
});

test("an owner notice reaches the inbox view alone, and a removed Session only its own views (ticket 14)", () => {
  const hub = makeHub();
  const overview = connected(hub);
  const sessionA = connected(hub);
  const sessionB = connected(hub);
  const transcriptA = connected(hub);
  const inbox = connected(hub);
  overview.connection.receive(JSON.stringify({ type: "subscribe", view: { kind: "overview" } }));
  sessionA.connection.receive(JSON.stringify({ type: "subscribe", view: { kind: "session", sessionId: "ses_a" } }));
  sessionB.connection.receive(JSON.stringify({ type: "subscribe", view: { kind: "session", sessionId: "ses_b" } }));
  transcriptA.connection.receive(
    JSON.stringify({ type: "subscribe", view: { kind: "transcript", sessionId: "ses_a", slot: "worker" } }),
  );
  inbox.connection.receive(JSON.stringify({ type: "subscribe", view: { kind: "inbox" } }));

  const notice = {
    id: "ntc_000000000001",
    kind: "disk_guard" as const,
    title: "Free disk space is below the threshold",
    message: "Free space is low.",
    sessionId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    readAt: null,
  };
  hub.notice(notice);
  // A notice is about the Factory, not one view: it reaches the `inbox` view,
  // which the Dashboard subscribes to beside the view of the page it shows.
  assert.equal(inbox.sink.events().length, 1, "the notice reached the inbox subscription");
  assert.deepEqual(inbox.sink.events()[0]?.event, { kind: "notice", notice });
  for (const client of [overview, sessionA, sessionB, transcriptA]) {
    assert.deepEqual(client.sink.events(), [], "a Session or transcript subscription is told nothing about the Factory");
  }
  // A connection with no subscription at all gets nothing either.
  const idle = connected(hub);
  hub.notice({ ...notice, id: "ntc_000000000002" });
  assert.deepEqual(idle.sink.events(), []);
  assert.equal(inbox.sink.events().length, 2, "the inbox subscription is still the one that hears about notices");

  // A removed Session is dropped by the overview, by its own Session view and
  // by its Agents' transcripts — and by nobody else.
  const seqBefore = (client: { sink: FakeSink }): number => client.sink.events().length;
  const before = {
    overview: seqBefore(overview),
    sessionA: seqBefore(sessionA),
    sessionB: seqBefore(sessionB),
    transcriptA: seqBefore(transcriptA),
    inbox: seqBefore(inbox),
  };
  hub.sessionRemoved("ses_a");
  assert.equal(seqBefore(overview), before.overview + 1);
  assert.equal(seqBefore(sessionA), before.sessionA + 1);
  assert.equal(seqBefore(transcriptA), before.transcriptA + 1);
  assert.equal(seqBefore(inbox), before.inbox + 1, "an inbox item about the Session clears itself");
  assert.equal(seqBefore(sessionB), before.sessionB, "another Session's view is not told");
  assert.deepEqual(sessionA.sink.events().at(-1)?.event, { kind: "session.removed", sessionId: "ses_a" });
  assert.deepEqual(transcriptA.sink.events().at(-1)?.event, { kind: "session.removed", sessionId: "ses_a" });
});

test("a notification reaches the inbox view alone, like an owner notice (ticket 15, revised by R1)", () => {
  const hub = makeHub();
  const overview = connected(hub);
  const sessionA = connected(hub);
  const sessionB = connected(hub);
  const transcriptA = connected(hub);
  const inbox = connected(hub);
  overview.connection.receive(JSON.stringify({ type: "subscribe", view: { kind: "overview" } }));
  sessionA.connection.receive(JSON.stringify({ type: "subscribe", view: { kind: "session", sessionId: "ses_a" } }));
  sessionB.connection.receive(JSON.stringify({ type: "subscribe", view: { kind: "session", sessionId: "ses_b" } }));
  transcriptA.connection.receive(
    JSON.stringify({ type: "subscribe", view: { kind: "transcript", sessionId: "ses_a", slot: "worker" } }),
  );
  inbox.connection.receive(JSON.stringify({ type: "subscribe", view: { kind: "inbox" } }));

  const notification = {
    id: "ntc_0000000000aa",
    kind: "final_approval_needed" as const,
    sessionId: "ses_a",
    title: "Final approval needed: Fix the parser",
    message: "The Session is waiting for your Final approval.",
    createdAt: "2026-01-01T00:00:00.000Z",
    readAt: null,
    delivery: { status: "sent" as const, recipients: ["a@example.com"], error: null, at: "2026-01-01T00:00:01.000Z" },
  };
  hub.notification(notification);
  // A notification is about the Factory, not about one view: the needs-you
  // badge and the browser notifications are not tied to the page that is open.
  // The Dashboard subscribes to `inbox` beside the page's own view, so the
  // Factory's news still arrives everywhere — and a connection subscribed to
  // one Session's views learns nothing about another Session (ticket 15
  // broadcast the record to every subscription; R1 gave it a view of its own).
  assert.equal(inbox.sink.events().length, 1, "the notification reached the inbox subscription");
  assert.deepEqual(inbox.sink.events()[0]?.event, { kind: "notification", notification });
  for (const client of [overview, sessionA, sessionB, transcriptA]) {
    assert.deepEqual(client.sink.events(), [], "a Session or transcript subscription gets no notification");
  }
  // A connection with no subscription at all gets nothing.
  const idle = connected(hub);
  hub.notification({ ...notification, id: "ntc_0000000000ab" });
  assert.deepEqual(idle.sink.events(), []);
  assert.equal(inbox.sink.events().length, 2, "the inbox subscription keeps receiving them");
});

test("a compaction reaches the Agent's transcript view, its Session's view and the overview (ticket 26)", () => {
  const hub = makeHub();
  const transcriptA = connected(hub);
  const transcriptReviewer = connected(hub);
  const transcriptB = connected(hub);
  const sessionA = connected(hub);
  const overview = connected(hub);
  const inbox = connected(hub);
  transcriptA.connection.receive(
    JSON.stringify({ type: "subscribe", view: { kind: "transcript", sessionId: "ses_a", slot: "worker" } }),
  );
  transcriptReviewer.connection.receive(
    JSON.stringify({ type: "subscribe", view: { kind: "transcript", sessionId: "ses_a", slot: "reviewer" } }),
  );
  transcriptB.connection.receive(
    JSON.stringify({ type: "subscribe", view: { kind: "transcript", sessionId: "ses_b", slot: "worker" } }),
  );
  sessionA.connection.receive(JSON.stringify({ type: "subscribe", view: { kind: "session", sessionId: "ses_a" } }));
  overview.connection.receive(JSON.stringify({ type: "subscribe", view: { kind: "overview" } }));
  inbox.connection.receive(JSON.stringify({ type: "subscribe", view: { kind: "inbox" } }));

  const compaction = {
    id: "cmp_ses_a_worker_1",
    sessionId: "ses_a",
    agentId: "agt_worker_ses_a",
    slot: "worker",
    seq: 1,
    at: "2026-01-01T00:00:02.000Z",
    request: 2,
    strategy: "truncation",
    tokensBefore: 9000,
    tokensAfter: 4000,
    budget: 8000,
    overBudget: false,
    compactionModel: null,
    costMicros: null,
    usageKey: null,
    notes: "dropped 12 older messages",
  };
  hub.compaction({ kind: "compaction", sessionId: "ses_a", slot: "worker", compaction });

  // The Agent's own page (its transcript view) is told, and the panel updates
  // from the event — the same routing a Job has.
  assert.deepEqual(transcriptA.sink.events()[0]?.event, {
    kind: "compaction",
    sessionId: "ses_a",
    slot: "worker",
    compaction,
  });
  assert.equal(sessionA.sink.events()[0]?.event.kind, "compaction");
  assert.equal(overview.sink.events()[0]?.event.kind, "compaction");
  // Another Agent of the same Session, another Session, and the inbox hear nothing.
  assert.deepEqual(transcriptReviewer.sink.events(), [], "a compaction is one Agent's business");
  assert.deepEqual(transcriptB.sink.events(), []);
  assert.deepEqual(inbox.sink.events(), []);
});
