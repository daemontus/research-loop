/**
 * The event bus (ticket 25): the one place a Session's events are published to
 * and the subscribers that care about them listen.
 *
 * A waiting Agent is subscribed **through** this bus: the Factory subscribes
 * once, keeps the durable waits of its Agents and wakes the one an event
 * matches. The bus itself is small and knows nothing about Agents or
 * Sessions: it carries events of a few kinds between whoever publishes and
 * whoever listens, and it owns the **timer** of a wait, so that every timer a
 * wait arms is cancellable and never keeps the daemon alive (a daemon with a
 * wait pending for days still exits at once).
 *
 * The kinds are the four wake sources of ticket 25 —
 *
 * - `job_completed`: a background Job of the Agent ended (ticket 24);
 * - `human_message`: the Operator sent the Agent a message (ticket 12);
 * - `timer`: a wait's timeout passed;
 * - `child_finished`: a Subagent the Agent's Workflow proposed finished —
 *
 * and the four of ticket 31, published by the GitHub `EventSource` for the
 * resource an Agent is bound to (its `watch`):
 *
 * - `github_comment`: a new comment (or inline review comment) on it;
 * - `github_review`: a review was submitted on the pull request;
 * - `github_ci`: the check runs of the pull request's head commit finished;
 * - `github_state`: the pull request was merged, or the resource closed.
 */
import { randomBytes } from "node:crypto";

/** The kinds of event a `wait` can subscribe to (tickets 25 and 31). */
export const WAIT_EVENT_KINDS = [
  "job_completed",
  "human_message",
  "timer",
  "child_finished",
  "github_comment",
  "github_review",
  "github_ci",
  "github_state",
] as const;
export type WaitEventKind = (typeof WAIT_EVENT_KINDS)[number];

/** One event on the bus: something happened that a waiting Agent may care about. */
export interface WaitEvent {
  kind: WaitEventKind;
  /** The Session the event belongs to. */
  sessionId: string;
  /** The Agent whose wait it may wake: its Agent id (`worker`, `sa-1.orchestrator`). */
  agent: string;
  /**
   * The durable record the event is about: a Job id, a human message id, a
   * Subagent id, a wait's id, or the GitHub event's own id (`comment:123`,
   * `review:9`, `ci:<sha>:failure`, `merged`), or null.
   */
  ref: string | null;
  /** When the event was published. */
  at: string;
}

/** Everything of a `WaitEvent` but the time, which the bus fills in. */
export interface EventDraft {
  kind: WaitEventKind;
  sessionId: string;
  agent: string;
  ref: string | null;
}

/** A listener; it must not throw (the bus logs and carries on if it does). */
export type WaitListener = (event: WaitEvent) => void;

/**
 * The largest delay a JavaScript timer can take (2^31 - 1 ms, about 24.8
 * days). A wait with a longer deadline is re-armed when it reaches this, so a
 * deadline a year away still fires on time.
 */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * The Factory's event bus: publish/subscribe over `WaitEvent`s, plus the
 * cancelling timers a wait's timeout needs.
 */
export class EventBus {
  #listeners = new Set<WaitListener>();
  /** Armed timers, by id (the wait's id). */
  #timers = new Map<string, NodeJS.Timeout>();
  /** What to do when a timer fires (the deadline may have been re-armed). */
  #deadlines = new Map<string, { at: number; fire: () => void }>();
  #log: (line: string) => void;
  #closed = false;

  constructor(options: { log?: (line: string) => void } = {}) {
    this.#log = options.log ?? (() => {});
  }

  /** Subscribe to every event; returns the unsubscribe function. */
  subscribe(listener: WaitListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** How many subscribers the bus has (for tests and diagnostics). */
  get subscriberCount(): number {
    return this.#listeners.size;
  }

  /** Publish an event to every subscriber. */
  publish(draft: EventDraft): WaitEvent {
    const event: WaitEvent = { ...draft, at: new Date().toISOString() };
    for (const listener of [...this.#listeners]) {
      try {
        listener(event);
      } catch (error) {
        this.#log(`the ${draft.kind} event listener failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return event;
  }

  /**
   * Arm a timer for a wait, firing `fire` at the absolute time `deadlineMs`.
   * One timer per id: arming the same id again replaces the first (a recovered
   * wait re-arms from its deadline, and the deadline of a wait never moves).
   * The timer is unref'd: a pending wait never keeps the process alive.
   */
  scheduleTimer(id: string, deadlineMs: number, fire: () => void): void {
    this.cancelTimer(id);
    if (this.#closed) return;
    this.#deadlines.set(id, { at: deadlineMs, fire });
    this.#arm(id);
  }

  #arm(id: string): void {
    const entry = this.#deadlines.get(id);
    if (entry === undefined || this.#closed) return;
    const delay = Math.max(0, entry.at - Date.now());
    const bounded = Math.min(delay, MAX_TIMER_DELAY_MS);
    const timer = setTimeout(() => {
      this.#timers.delete(id);
      if (this.#closed) return;
      // A deadline further away than a timer can reach: check again.
      if (Date.now() < entry.at) {
        this.#arm(id);
        return;
      }
      this.#deadlines.delete(id);
      entry.fire();
    }, bounded);
    timer.unref();
    this.#timers.set(id, timer);
  }

  /** Cancel a wait's timer. Cancelling an unknown id changes nothing. */
  cancelTimer(id: string): void {
    const timer = this.#timers.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.#timers.delete(id);
    }
    this.#deadlines.delete(id);
  }

  /** The ids of the timers that are armed right now. */
  armedTimers(): string[] {
    return [...this.#timers.keys()].sort();
  }

  /** Cancel every timer and refuse further schedules: the Factory is stopping. */
  close(): void {
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
    this.#deadlines.clear();
    this.#closed = true;
  }
}

/** A fresh wait id: `wt_ab12cd34ef56`. */
export function newWaitId(): string {
  return `wt_${randomBytes(6).toString("hex")}`;
}

/** A fresh wake id: `wk_ab12cd34ef56`. */
export function newWakeId(): string {
  return `wk_${randomBytes(6).toString("hex")}`;
}
