/**
 * The Dashboard's one WebSocket connection (ticket 11).
 *
 * One `EventClient` per unlocked page opens `/api/events`, authenticates with
 * the API token in its **first frame** (`{ type: "auth", token }` — the token
 * is never put in a URL), and subscribes per view (`overview`, one `session`,
 * one Agent `transcript`). The server sends only events for subscribed views.
 *
 * The REST API stays the source of initial loads and of every reconnect: when
 * the socket drops the client reconnects with backoff, re-sends its `auth` and
 * its subscriptions, and calls the `resync` listeners so the active view
 * refetches from the cursor it holds (`after=<last entry seq>` for a
 * transcript, the whole Session for the session and overview views). The same
 * happens when the server sends a `resync` frame (it dropped events for a slow
 * client) or when an event frame's `seq` has a gap.
 */
import { useEffect, useRef } from "react";

import type { EventServerMessage, EventView, FactoryEvent } from "./api.ts";

/** How the page's live connection is doing, for the status indicator. */
export type ConnectionStatus = "connecting" | "live" | "reconnecting";

/** Why the active view should refetch from REST. */
export interface ResyncInfo {
  /** `subscribed`: the server started to send this view; what happened before that sent no event. */
  reason: "reconnected" | "overflow" | "gap" | "subscribed";
}

const MIN_RETRY_MS = 400;
const MAX_RETRY_MS = 4000;

/** A stable string key for one view. */
export function viewKeyOf(view: EventView): string {
  if (view.kind === "overview") return "overview";
  if (view.kind === "inbox") return "inbox";
  if (view.kind === "session") return `session:${view.sessionId}`;
  return `transcript:${view.sessionId}:${view.slot}`;
}

function eventsUrl(): string {
  const scheme = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${scheme}//${window.location.host}/api/events`;
}

interface ClientHandlers {
  onStatus(status: ConnectionStatus): void;
}

/** What a view listener receives. */
type EventListener = (event: FactoryEvent) => void;
type ResyncListener = (info: ResyncInfo) => void;

/** One live connection to the Factory's event WebSocket. */
export class EventClient {
  #token: string;
  #handlers: ClientHandlers;
  #eventListeners = new Set<EventListener>();
  #resyncListeners = new Set<ResyncListener>();
  #subscribedListeners = new Set<(key: string) => void>();
  /** The views the page wants subscribed right now, with how many callers want each. */
  #wanted = new Map<string, { view: EventView; callers: number }>();
  /** The views sent to the current socket (reset on every reconnect). */
  #sent = new Set<string>();
  #ws: WebSocket | null = null;
  #authed = false;
  #closed = false;
  #everLive = false;
  #retry = 0;
  #retryTimer: number | null = null;
  /** The last event frame seq seen on this socket (0 before the first). */
  #lastFrameSeq = 0;

  constructor(token: string, handlers: ClientHandlers) {
    this.#token = token;
    this.#handlers = handlers;
    this.#handlers.onStatus("connecting");
    this.#connect();
  }

  /** Listen to events delivered for this page's subscriptions; returns an unsubscribe. */
  onEvent(listener: EventListener): () => void {
    this.#eventListeners.add(listener);
    return () => {
      this.#eventListeners.delete(listener);
    };
  }

  /** Listen for resync requests (reconnect, dropped events, a frame gap). */
  onResync(listener: ResyncListener): () => void {
    this.#resyncListeners.add(listener);
    return () => {
      this.#resyncListeners.delete(listener);
    };
  }

  /** Listen for the server's confirmation of a subscription, by the view's key. */
  onSubscribed(listener: (key: string) => void): () => void {
    this.#subscribedListeners.add(listener);
    return () => {
      this.#subscribedListeners.delete(listener);
    };
  }

  #emitEvent(event: FactoryEvent): void {
    for (const listener of [...this.#eventListeners]) listener(event);
  }

  #emitResync(info: ResyncInfo): void {
    for (const listener of [...this.#resyncListeners]) listener(info);
  }

  /**
   * Subscribe to a view; returns a function that unsubscribes. Two parts of the
   * page may want the same view (the shell always wants `inbox`; the inbox
   * page wants it too): the server is told once, and the view stays subscribed
   * until the last caller has let go.
   */
  subscribe(view: EventView): () => void {
    const key = viewKeyOf(view);
    const wanted = this.#wanted.get(key);
    if (wanted !== undefined) {
      wanted.callers += 1;
    } else {
      this.#wanted.set(key, { view, callers: 1 });
      this.#sendSubscribe(key, view);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = this.#wanted.get(key);
      if (current === undefined) return;
      current.callers -= 1;
      if (current.callers > 0) return;
      this.#wanted.delete(key);
      if (this.#sent.delete(key)) this.#send({ type: "unsubscribe", view: current.view });
    };
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#retryTimer !== null) {
      window.clearTimeout(this.#retryTimer);
      this.#retryTimer = null;
    }
    const ws = this.#ws;
    this.#ws = null;
    this.#authed = false;
    this.#sent.clear();
    try {
      ws?.close(1000, "closed");
    } catch {
      // already gone
    }
  }

  #send(frame: unknown): void {
    const ws = this.#ws;
    if (ws === null || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify(frame));
  }

  #sendSubscribe(key: string, view: EventView): void {
    if (!this.#authed || this.#sent.has(key)) return;
    this.#sent.add(key);
    this.#send({ type: "subscribe", view });
  }

  #connect(): void {
    if (this.#closed) return;
    this.#authed = false;
    this.#sent.clear();
    this.#lastFrameSeq = 0;
    let ws: WebSocket;
    try {
      ws = new WebSocket(eventsUrl());
    } catch {
      this.#scheduleReconnect();
      return;
    }
    this.#ws = ws;
    ws.addEventListener("open", () => {
      if (this.#closed || this.#ws !== ws) return;
      // Browsers cannot set an Authorization header on a WebSocket: the token
      // is the first frame, never part of the URL.
      this.#send({ type: "auth", token: this.#token });
    });
    ws.addEventListener("message", (event: MessageEvent) => {
      if (this.#closed || this.#ws !== ws) return;
      this.#onFrame(typeof event.data === "string" ? event.data : String(event.data));
    });
    ws.addEventListener("close", () => {
      if (this.#ws !== ws) return;
      this.#ws = null;
      this.#authed = false;
      this.#sent.clear();
      if (this.#closed) return;
      this.#handlers.onStatus("reconnecting");
      this.#scheduleReconnect();
    });
    ws.addEventListener("error", () => {
      try {
        ws.close();
      } catch {
        // the close event follows
      }
    });
  }

  #onFrame(text: string): void {
    let frame: EventServerMessage;
    try {
      frame = JSON.parse(text) as EventServerMessage;
    } catch {
      return;
    }
    if (frame.type === "auth.ok") {
      this.#authed = true;
      this.#retry = 0;
      this.#handlers.onStatus("live");
      // Re-send every subscription the page wants on this fresh socket.
      for (const [key, entry] of this.#wanted) this.#sendSubscribe(key, entry.view);
      if (this.#everLive) this.#emitResync({ reason: "reconnected" });
      this.#everLive = true;
      return;
    }
    if (frame.type === "event") {
      if (frame.seq <= this.#lastFrameSeq) return;
      if (this.#lastFrameSeq > 0 && frame.seq !== this.#lastFrameSeq + 1) {
        this.#emitResync({ reason: "gap" });
      }
      this.#lastFrameSeq = frame.seq;
      this.#emitEvent(frame.event);
      return;
    }
    if (frame.type === "resync") {
      this.#emitResync({ reason: "overflow" });
      return;
    }
    if (frame.type === "subscribed") {
      const key = viewKeyOf(frame.view);
      for (const listener of [...this.#subscribedListeners]) listener(key);
    }
    // `unsubscribed` and `error` need no page action.
  }

  #scheduleReconnect(): void {
    if (this.#closed || this.#retryTimer !== null) return;
    const delay = Math.min(MAX_RETRY_MS, MIN_RETRY_MS * 2 ** Math.min(this.#retry, 4));
    this.#retry += 1;
    this.#retryTimer = window.setTimeout(() => {
      this.#retryTimer = null;
      this.#connect();
    }, delay);
  }
}

/**
 * Subscribe a view component to one view on the page's event client and keep
 * its handlers current across renders. The subscription is re-sent on
 * reconnect by the client; `onResync` is called once the server confirmed the
 * subscription and after a reconnect, an overflow or a frame gap, so the view
 * refetches what it missed over REST.
 */
export function useEventView(
  client: EventClient | null,
  view: EventView | null,
  onEvent: (event: FactoryEvent, view: EventView) => void,
  onResync: (info: ResyncInfo, view: EventView) => void,
): void {
  const eventRef = useRef(onEvent);
  eventRef.current = onEvent;
  const resyncRef = useRef(onResync);
  resyncRef.current = onResync;
  const viewRef = useRef(view);
  viewRef.current = view;
  const key = view === null ? "" : viewKeyOf(view);
  useEffect(() => {
    if (client === null || key === "") return;
    const current = viewRef.current;
    if (current === null) return;
    const offEvent = client.onEvent((event) => {
      if (viewRef.current !== null) eventRef.current(event, viewRef.current);
    });
    const offResync = client.onResync((info) => {
      if (viewRef.current !== null) resyncRef.current(info, viewRef.current);
    });
    const offSubscribed = client.onSubscribed((subscribed) => {
      if (subscribed === key && viewRef.current !== null) resyncRef.current({ reason: "subscribed" }, viewRef.current);
    });
    const offSubscribe = client.subscribe(current);
    return () => {
      offSubscribe();
      offSubscribed();
      offEvent();
      offResync();
    };
  }, [client, key]);
}
