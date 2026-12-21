/**
 * Live events for the Dashboard (ticket 11): **one WebSocket per client, a
 * subscription per view**.
 *
 * The REST API stays the source of initial loads and of every reconnect: the
 * WebSocket only carries what changed. A client authenticates with its API
 * token in the first frame (`{ type: "auth", token }`), never in the URL —
 * browsers cannot set an `Authorization` header on a WebSocket, and a token in
 * a query string ends up in logs and history. A connection that does not
 * authenticate within the timeout, or sends anything else first, is closed with
 * code `4401`.
 *
 * After `auth.ok` the client sends `{ type: "subscribe", view }` for the view it
 * is showing (`overview`, one `session`, one Agent `transcript`, or the
 * `inbox` that carries the Factory's own news). The server sends an event only
 * to clients with a subscription that covers it:
 *
 * - `session`: an `overview` subscription (every Session), an `inbox`
 *   subscription, the matching `session` subscription, or a `transcript`
 *   subscription of an Agent of that Session;
 * - `session.removed`: an `overview` subscription, an `inbox` subscription, the
 *   removed Session's `session` subscription, or a `transcript` subscription
 *   of one of its Agents;
 * - `transcript.entry` / `transcript.delta`: only the `transcript` subscription
 *   of that exact Agent (Session and Slot);
 * - `notification` and `notice`: only an `inbox` subscription. They are about
 *   the Factory rather than about one view, so they are not tied to the page
 *   the Operator is on — but a connection subscribed to one Session still
 *   never learns about another (ticket 15 broadcast them to every
 *   subscription; R1 moved them to the `inbox` view the Dashboard subscribes to
 *   beside the page's own).
 *
 * Events are published by the Factory through `FactoryEventSink`. Each
 * connection numbers the event frames it sends from 1 (`seq`). A client whose
 * socket is congested (its outbound buffer is over the high-water mark) is
 * queued up to a bound; when the queue would overflow the server drops the
 * queued events, drops further events until the socket drains, and then sends
 * `{ type: "resync", lastSeq }`. The client refetches its views over REST from
 * the cursors it holds. A client that stays congested for `maxCongestedMs` is
 * closed (`1008`): a dead client must not hold memory forever.
 *
 * `EventHub` is written against the small `ConnectionSink` interface (send a
 * frame, close, buffered bytes), so its scoping, overflow and resync behaviour
 * is unit-testable without a socket; `ws-sink.ts` adapts the `ws` library's
 * WebSocket to it.
 */
import { Value } from "typebox/value";
import type {
  CompactionEvent,
  EventView,
  FactoryEvent,
  JobUpdatedEvent,
  Notification,
  OwnerNotice,
  Session,
  TranscriptDeltaEvent,
  TranscriptEntry,
} from "../schema.ts";
import { EventClientMessage } from "../schema.ts";
import { tokenMatches } from "./token.ts";

/** WebSocket close code: the connection did not authenticate (or sent a bad token). */
export const WS_CLOSE_UNAUTHORIZED = 4401;

/** WebSocket close code: the Factory is shutting down (RFC 6455 "going away"). */
export const WS_CLOSE_GOING_AWAY = 1001;

/** WebSocket close code: the client stopped reading and was cut off. */
export const WS_CLOSE_TOO_SLOW = 1008;

/** How long a new connection has to send `{ type: "auth", token }` (5 s). */
export const DEFAULT_AUTH_TIMEOUT_MS = 5000;

/** Event frames queued for one congested connection before it is told to resync. */
export const DEFAULT_MAX_QUEUED_FRAMES = 256;

/** Bytes of queued events for one congested connection before it is told to resync. */
export const DEFAULT_MAX_QUEUED_BYTES = 1024 * 1024;

/** A socket with this many bytes waiting to go out is congested (1 MiB). */
export const DEFAULT_MAX_BUFFERED_BYTES = 1024 * 1024;

/** How often a congested connection looks at whether its socket drained. */
export const DEFAULT_DRAIN_POLL_MS = 10;

/** How long a connection may stay congested before it is closed as dead (30 s). */
export const DEFAULT_MAX_CONGESTED_MS = 30_000;

/**
 * What the hub needs from a connection's socket. The real one wraps a `ws`
 * WebSocket; tests use a fake to stall delivery.
 */
export interface ConnectionSink {
  /** Queue one text frame. */
  send(text: string): void;
  /** Start the closing handshake with a code and a short reason. */
  close(code: number, reason: string): void;
  isOpen(): boolean;
  /** Bytes queued in the socket's outbound buffer, not yet handed to the OS. */
  bufferedBytes(): number;
}

/**
 * The callbacks the Factory reports live events through. `EventHub` implements
 * it; the Factory's tests can pass a recorder instead.
 */
export interface FactoryEventSink {
  /** A Session's record changed (status, pause, Agents, error, skills). */
  sessionChanged(session: Session): void;
  /** A finalized entry was appended to an Agent's transcript. */
  transcriptEntry(entry: TranscriptEntry): void;
  /** Partial tokens of the assistant message that is streaming now. */
  transcriptDelta(delta: Omit<TranscriptDeltaEvent, "kind">): void;
  /**
   * A Session's record is gone — it was deleted or purged (ticket 14). Sent to
   * the `overview` view, that Session's `session` view and its Agents'
   * `transcript` views, so a client drops it from its list.
   */
  sessionRemoved(sessionId: string): void;
  /**
   * An owner notice was raised (ticket 14): a durable message for the
   * Operator. It is delivered to every subscription — a notice is about the
   * Factory, not about one view.
   */
  notice(notice: OwnerNotice): void;
  /**
   * A notification was raised (ticket 15): the record the needs-you badge and
   * the browser notifications follow. Delivered to every subscription, like an
   * owner notice.
   */
  notification(notification: Notification): void;
  /**
   * A background Job changed (ticket 24): it started, it ended, its completion
   * message reached its Agent, or it was interrupted. Sent to the `overview`,
   * to that Session's `session` view and to the `transcript` view of the Agent
   * that owns it — the agent page's Jobs panel follows it without polling.
   */
  jobUpdated(event: JobUpdatedEvent): void;
  /**
   * An Agent's context was compacted (ticket 26). Sent to the `overview`, to
   * that Session's `session` view and to the `transcript` view of the Agent
   * that was compacted — the agent page's Compaction panel follows it without
   * polling.
   */
  compaction(event: CompactionEvent): void;
}

/** Which views name something that exists: the hub asks before subscribing. */
export interface EventViewLookup {
  /** True when the view can be subscribed to right now. */
  exists(view: EventView): boolean;
}

/** Options for the hub. */
export interface EventHubOptions {
  /** The API token a client must present in its `auth` frame. */
  token: string;
  /** Resolves whether a `session` / `transcript` view names an existing Session (and Slot). */
  lookup: EventViewLookup;
  authTimeoutMs?: number;
  maxQueuedFrames?: number;
  maxQueuedBytes?: number;
  maxBufferedBytes?: number;
  drainPollMs?: number;
  maxCongestedMs?: number;
  log?: (line: string) => void;
}

interface PendingEvent {
  event: FactoryEvent;
  bytes: number;
}

interface ResolvedOptions {
  authTimeoutMs: number;
  maxQueuedFrames: number;
  maxQueuedBytes: number;
  maxBufferedBytes: number;
  drainPollMs: number;
  maxCongestedMs: number;
}

/** One client connection: auth, subscriptions, event frames, backpressure. */
export class EventConnection {
  #sink: ConnectionSink;
  #options: ResolvedOptions;
  #token: string;
  #lookup: (view: EventView) => boolean;
  #log: (line: string) => void;
  #onGone: (connection: EventConnection) => void;
  #authenticated = false;
  #closed = false;
  #subscriptions = new Map<string, EventView>();
  #authTimer: NodeJS.Timeout | null = null;
  #drainTimer: NodeJS.Timeout | null = null;
  #seq = 0;
  #pending: PendingEvent[] = [];
  #pendingBytes = 0;
  #resyncPending = false;
  #congestedSince: number | null = null;

  constructor(
    sink: ConnectionSink,
    options: ResolvedOptions,
    token: string,
    lookup: (view: EventView) => boolean,
    log: (line: string) => void,
    onGone: (connection: EventConnection) => void,
  ) {
    this.#sink = sink;
    this.#options = options;
    this.#token = token;
    this.#lookup = lookup;
    this.#log = log;
    this.#onGone = onGone;
  }

  /** Start the authentication timeout. Called once the socket is accepted. */
  start(): void {
    if (this.#authTimer !== null || this.#authenticated || this.#closed) return;
    this.#authTimer = setTimeout(() => {
      this.#authTimer = null;
      this.#failAuth('the connection did not send {type:"auth", token} in time');
    }, this.#options.authTimeoutMs);
  }

  /** True once the client presented a valid token. */
  get authenticated(): boolean {
    return this.#authenticated;
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** The views this connection is subscribed to. */
  get subscriptions(): EventView[] {
    return [...this.#subscriptions.values()];
  }

  /** The last event frame `seq` sent on this connection. */
  get lastSeq(): number {
    return this.#seq;
  }

  /** Handle one text frame from the client. */
  receive(text: string): void {
    if (this.#closed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      if (!this.#authenticated) {
        this.#failAuth('a frame must be JSON; send {type:"auth", token} first');
        return;
      }
      this.#error("invalid_request", "a frame must be JSON");
      return;
    }
    if (!Value.Check(EventClientMessage, parsed)) {
      const message =
        'a client frame is {type:"auth", token}, {type:"subscribe", view} or {type:"unsubscribe", view}';
      if (!this.#authenticated) {
        this.#failAuth(message);
        return;
      }
      this.#error("invalid_request", message);
      return;
    }
    if (parsed.type === "auth") {
      if (this.#authenticated) {
        this.#error("invalid_request", "the connection is already authenticated");
        return;
      }
      if (!tokenMatches(parsed.token, this.#token)) {
        this.#failAuth("the token is not valid");
        return;
      }
      this.#authenticated = true;
      if (this.#authTimer !== null) {
        clearTimeout(this.#authTimer);
        this.#authTimer = null;
      }
      this.#sendControl({ type: "auth.ok" });
      return;
    }
    if (!this.#authenticated) {
      this.#failAuth('authenticate first: send {type:"auth", token} before subscribing');
      return;
    }
    if (parsed.type === "subscribe") {
      if (!this.#lookup(parsed.view)) {
        this.#error("not_found", `there is no such Session or Agent to subscribe to: ${JSON.stringify(parsed.view)}`);
        return;
      }
      this.#subscriptions.set(keyOf(parsed.view), parsed.view);
      this.#sendControl({ type: "subscribed", view: parsed.view });
      return;
    }
    this.#subscriptions.delete(keyOf(parsed.view));
    this.#sendControl({ type: "unsubscribed", view: parsed.view });
  }

  /** Deliver one published event if one of this connection's subscriptions covers it. */
  deliver(event: FactoryEvent): void {
    if (this.#closed || !this.#authenticated) return;
    if (!this.#matches(event)) return;
    if (!this.#sink.isOpen()) return;
    if (this.#resyncPending) {
      // Events published while a resync is owed are dropped: the client is
      // about to refetch its views over REST from the cursors it holds.
      return;
    }
    if (this.#pending.length === 0 && this.#sink.bufferedBytes() < this.#options.maxBufferedBytes) {
      this.#sendEvent(event);
      return;
    }
    const bytes = JSON.stringify(event).length;
    this.#pending.push({ event, bytes });
    this.#pendingBytes += bytes;
    if (this.#pending.length > this.#options.maxQueuedFrames || this.#pendingBytes > this.#options.maxQueuedBytes) {
      this.#pending = [];
      this.#pendingBytes = 0;
      this.#resyncPending = true;
      this.#log(`events: a client is congested; dropping events and asking it to resync (last seq ${this.#seq})`);
    }
    this.#congestedSince ??= Date.now();
    this.#scheduleDrain();
  }

  /** The socket closed from the other side (or errored): forget the connection without replying. */
  socketClosed(): void {
    this.#teardown();
  }

  /** Close the connection from the server side with a WebSocket close code. */
  close(code: number, reason: string): void {
    if (this.#closed) return;
    this.#teardown();
    try {
      this.#sink.close(code, reason);
    } catch {
      // the socket was already gone
    }
  }

  #teardown(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#subscriptions.clear();
    this.#pending = [];
    this.#pendingBytes = 0;
    if (this.#authTimer !== null) {
      clearTimeout(this.#authTimer);
      this.#authTimer = null;
    }
    if (this.#drainTimer !== null) {
      clearTimeout(this.#drainTimer);
      this.#drainTimer = null;
    }
    this.#onGone(this);
  }

  #matches(event: FactoryEvent): boolean {
    // A notice (ticket 14) and a notification (ticket 15) are about the Factory
    // rather than about one view: the Operator must see a disk guard's notice
    // and the needs-you badge wherever they are in the Dashboard. They reach
    // the **`inbox` view** only — the Dashboard subscribes to it beside the
    // view of the page it is showing — so a connection subscribed to one
    // Session still receives nothing about another.
    if (event.kind === "notice" || event.kind === "notification") {
      return this.#anySubscription((view) => view.kind === "inbox");
    }
    if (event.kind === "transcript.entry" || event.kind === "transcript.delta") {
      return this.#anySubscription(
        (view) => view.kind === "transcript" && view.sessionId === event.sessionId && view.slot === event.slot,
      );
    }
    // A Job of one Agent changed (ticket 24): the Agent's own page (its
    // transcript view), its Session's view and the overview follow it.
    if (event.kind === "job.updated") {
      return this.#anySubscription(
        (view) =>
          view.kind === "overview" ||
          (view.kind === "session" && view.sessionId === event.sessionId) ||
          (view.kind === "transcript" && view.sessionId === event.sessionId && view.slot === event.slot),
      );
    }
    // A compaction of one Agent's context (ticket 26): the Agent's own page
    // (the Compaction panel), its Session's view and the overview follow it,
    // like a Job.
    if (event.kind === "compaction") {
      return this.#anySubscription(
        (view) =>
          view.kind === "overview" ||
          (view.kind === "session" && view.sessionId === event.sessionId) ||
          (view.kind === "transcript" && view.sessionId === event.sessionId && view.slot === event.slot),
      );
    }
    // A Session's record changed, or it was removed: the overview, the inbox
    // (an item opens or clears) and that Session's own views are told.
    const sessionId = event.kind === "session" ? event.session.id : event.sessionId;
    return this.#anySubscription(
      (view) =>
        view.kind === "overview" ||
        view.kind === "inbox" ||
        ((view.kind === "session" || view.kind === "transcript") && view.sessionId === sessionId),
    );
  }

  /** True when any subscription of this connection satisfies `test`. */
  #anySubscription(test: (view: EventView) => boolean): boolean {
    for (const view of this.#subscriptions.values()) {
      if (test(view)) return true;
    }
    return false;
  }

  #sendEvent(event: FactoryEvent): void {
    this.#seq += 1;
    this.#sink.send(JSON.stringify({ type: "event", seq: this.#seq, event }));
  }

  #sendControl(frame: unknown): void {
    if (!this.#sink.isOpen()) return;
    this.#sink.send(JSON.stringify(frame));
  }

  #error(code: string, message: string): void {
    this.#sendControl({ type: "error", code, message });
  }

  #failAuth(message: string): void {
    if (this.#closed) return;
    this.#error("unauthorized", message);
    this.close(WS_CLOSE_UNAUTHORIZED, "unauthorized");
  }

  #scheduleDrain(): void {
    if (this.#drainTimer !== null || this.#closed) return;
    this.#drainTimer = setTimeout(() => {
      this.#drainTimer = null;
      this.#drain();
    }, this.#options.drainPollMs);
  }

  #drain(): void {
    if (this.#closed || !this.#sink.isOpen()) return;
    if (this.#sink.bufferedBytes() >= this.#options.maxBufferedBytes) {
      if (this.#congestedSince !== null && Date.now() - this.#congestedSince > this.#options.maxCongestedMs) {
        this.#log("events: closing a client that stopped reading");
        this.close(WS_CLOSE_TOO_SLOW, "the client stopped reading");
        return;
      }
      this.#scheduleDrain();
      return;
    }
    this.#congestedSince = null;
    if (this.#resyncPending) {
      this.#resyncPending = false;
      this.#sendControl({ type: "resync", lastSeq: this.#seq });
    }
    while (this.#pending.length > 0 && this.#sink.bufferedBytes() < this.#options.maxBufferedBytes) {
      const next = this.#pending.shift() as PendingEvent;
      this.#pendingBytes -= next.bytes;
      this.#sendEvent(next.event);
    }
    if (this.#pending.length > 0) this.#scheduleDrain();
  }
}

/** A stable key for one view, used to keep subscriptions unique. */
export function keyOf(view: EventView): string {
  if (view.kind === "overview") return "overview";
  if (view.kind === "inbox") return "inbox";
  if (view.kind === "session") return `session:${view.sessionId}`;
  return `transcript:${view.sessionId}:${view.slot}`;
}

/** The hub: every open connection, event fan-out, and shutdown. */
export class EventHub implements FactoryEventSink {
  #connections = new Set<EventConnection>();
  #options: ResolvedOptions;
  #token: string;
  #lookup: EventViewLookup;
  #log: (line: string) => void;

  constructor(options: EventHubOptions) {
    this.#token = options.token;
    this.#lookup = options.lookup;
    this.#log = options.log ?? (() => {});
    this.#options = {
      authTimeoutMs: options.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS,
      maxQueuedFrames: options.maxQueuedFrames ?? DEFAULT_MAX_QUEUED_FRAMES,
      maxQueuedBytes: options.maxQueuedBytes ?? DEFAULT_MAX_QUEUED_BYTES,
      maxBufferedBytes: options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES,
      drainPollMs: options.drainPollMs ?? DEFAULT_DRAIN_POLL_MS,
      maxCongestedMs: options.maxCongestedMs ?? DEFAULT_MAX_CONGESTED_MS,
    };
  }

  /** Accept a socket: build its connection and start the auth timeout. */
  attach(sink: ConnectionSink): EventConnection {
    const connection = new EventConnection(
      sink,
      this.#options,
      this.#token,
      (view) => this.#lookup.exists(view),
      this.#log,
      (gone) => {
        this.#connections.delete(gone);
      },
    );
    this.#connections.add(connection);
    connection.start();
    return connection;
  }

  /** How many connections are open (for tests). */
  get size(): number {
    return this.#connections.size;
  }

  /** Send an event to every connection whose subscriptions cover it. */
  publish(event: FactoryEvent): void {
    for (const connection of this.#connections) connection.deliver(event);
  }

  /** Close every connection with a WebSocket close code (`1001` on daemon shutdown). */
  closeAll(code: number = WS_CLOSE_GOING_AWAY, reason = "the Factory is shutting down"): void {
    for (const connection of [...this.#connections]) connection.close(code, reason);
  }

  sessionChanged(session: Session): void {
    this.publish({ kind: "session", session });
  }

  transcriptEntry(entry: TranscriptEntry): void {
    this.publish({ kind: "transcript.entry", sessionId: entry.sessionId, slot: entry.slot, entry });
  }

  transcriptDelta(delta: Omit<TranscriptDeltaEvent, "kind">): void {
    this.publish({ kind: "transcript.delta", ...delta });
  }

  sessionRemoved(sessionId: string): void {
    this.publish({ kind: "session.removed", sessionId });
  }

  notice(notice: OwnerNotice): void {
    this.publish({ kind: "notice", notice });
  }

  notification(notification: Notification): void {
    this.publish({ kind: "notification", notification });
  }

  jobUpdated(event: JobUpdatedEvent): void {
    this.publish(event);
  }

  compaction(event: CompactionEvent): void {
    this.publish(event);
  }
}
