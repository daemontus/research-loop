/**
 * The idle monitor (ticket 12): one timer for the whole Factory that decides
 * when an idle Agent's Container is stopped.
 *
 * An Agent is **idle** when it is not doing anything: no model request is in
 * flight, no tool is executing, it is not waiting for a Provider slot
 * (`queued`) and it has no live Jobs. In this build that is: an Agent parked
 * at `awaiting_final_approval`, an Agent parked at the pause gate of a paused
 * Session, and an Agent between its turns while the other Agent works. When an
 * Agent becomes idle the Factory `watch`es it here; after the **idle grace
 * period** (`idleGraceSeconds`: 600 s, ten minutes, by default — a Setting)
 * the monitor calls the entry's `stop`, which removes the Agent's Container.
 * When the Agent becomes active again the Factory `forget`s it, which cancels
 * the pending stop.
 *
 * Two properties this class is responsible for:
 *
 * - **One timer.** The monitor keeps a single `setTimeout` for the earliest
 *   deadline, never one per Agent, and it is cleared as soon as nothing is
 *   watched — so a finished Session leaves no pending stop behind and a daemon
 *   that is shutting down has nothing left to wait for (the timer is also
 *   `unref`ed, so it can never hold the process open by itself).
 * - **The grace period is read when it is needed.** A Settings change is
 *   applied by `reconfigure`, which re-plans the one timer, so shortening the
 *   grace period takes effect for Agents that are already idle.
 *
 * Stopping a Container is *removing* it (`podman stop` + `rm`, see
 * `ManagedContainer.remove`): its processes and its rootfs are gone, while
 * every mount — the Sandbox view, the Agent's scratch space, its Notes, the
 * Session's skills, its Cache path views — stays. The next tool call of the
 * Agent starts a new Container from the same spec, so files survive and
 * processes do not.
 */

/** One idle Agent the monitor is watching. */
export interface IdleEntry {
  sessionId: string;
  slot: string;
  /**
   * Stop the Agent's Container. Called at most once per idle spell, after the
   * grace period; `stop` must be safe to call when there is no Container.
   */
  stop: () => Promise<void>;
  /**
   * Asked again when the grace period is over: a second look before stopping
   * (an Agent that has a live Job, ticket 24). Absent means "still idle".
   */
  isIdle?: () => boolean;
  /** How long the Agent had been idle when it was watched (for the log line). */
  since?: number;
}

/** Options for the idle monitor. */
export interface IdleMonitorOptions {
  /** The grace period in milliseconds, read every time it is needed. */
  graceMs: () => number;
  log?: (line: string) => void;
  /** The clock; tests replace it. */
  now?: () => number;
}

/** The idle monitor of one Factory. */
export class IdleMonitor {
  #entries = new Map<string, { entry: IdleEntry; since: number }>();
  #timer: NodeJS.Timeout | null = null;
  #graceMs: () => number;
  #log: (line: string) => void;
  #now: () => number;
  #closed = false;

  constructor(options: IdleMonitorOptions) {
    this.#graceMs = options.graceMs;
    this.#log = options.log ?? (() => {});
    this.#now = options.now ?? (() => Date.now());
  }

  /** The grace period in force right now, in milliseconds. */
  get graceMs(): number {
    return this.#graceMs();
  }

  /** How many Agents are idle right now, each with a pending Container stop. */
  get size(): number {
    return this.#entries.size;
  }

  /** True while the monitor has a timer armed (it is cleared with the last entry). */
  get armed(): boolean {
    return this.#timer !== null;
  }

  /** When the idle spell of one Agent ends, in ms since the epoch, or null when it is not idle. */
  deadlineOf(sessionId: string, slot: string): number | null {
    const watched = this.#entries.get(keyOf(sessionId, slot));
    if (watched === undefined) return null;
    return watched.since + this.graceMs;
  }

  /**
   * Record that an Agent is idle: after the grace period its Container is
   * stopped. Watching an Agent that is already watched keeps the original
   * start of its idle spell — the grace period is not extended by a repeated
   * call.
   */
  watch(entry: IdleEntry): void {
    if (this.#closed) return;
    const key = keyOf(entry.sessionId, entry.slot);
    if (!this.#entries.has(key)) {
      this.#entries.set(key, { entry, since: this.#now() });
    }
    this.#schedule();
  }

  /** The Agent is active again (or its Session ended): cancel its pending stop. */
  forget(sessionId: string, slot?: string): void {
    if (slot === undefined) {
      for (const key of [...this.#entries.keys()]) {
        if (key.startsWith(`${sessionId}\u0000`)) this.#entries.delete(key);
      }
    } else {
      this.#entries.delete(keyOf(sessionId, slot));
    }
    this.#schedule();
  }

  /** The grace period changed (or the clock moved): re-plan the one timer. */
  reconfigure(): void {
    this.#schedule();
  }

  /** Forget every Agent and clear the timer (the Factory is stopping). */
  close(): void {
    this.#closed = true;
    this.#entries.clear();
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
  }

  /** Arm (or clear) the one timer for the earliest deadline. */
  #schedule(): void {
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    if (this.#closed || this.#entries.size === 0) return;
    const grace = this.#graceMs();
    let earliest = Number.POSITIVE_INFINITY;
    for (const watched of this.#entries.values()) {
      earliest = Math.min(earliest, watched.since + grace);
    }
    const delay = Math.max(0, earliest - this.#now());
    const timer = setTimeout(() => {
      this.#timer = null;
      void this.#tick();
    }, delay);
    // The monitor never keeps the process alive on its own: the daemon's HTTP
    // server does that, and a Test or a closing Factory must be able to exit.
    timer.unref?.();
    this.#timer = timer;
  }

  /** Stop every Agent whose grace period is over, then re-plan the timer. */
  async #tick(): Promise<void> {
    this.#schedule();
    if (this.#closed) return;
    const grace = this.#graceMs();
    const now = this.#now();
    const due: IdleEntry[] = [];
    for (const [key, watched] of [...this.#entries]) {
      if (now - watched.since < grace) continue;
      this.#entries.delete(key);
      due.push(watched.entry);
    }
    for (const entry of due) {
      try {
        if (entry.isIdle?.() === false) continue;
        // What stopping does (and whether a Container was there to stop) is the
        // entry's own business: it logs it. Only a failure is logged here.
        void Promise.resolve(entry.stop()).catch((error: unknown) => {
          this.#log(
            `idle: could not stop the ${entry.slot} Container: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      } catch (error) {
        this.#log(
          `idle: could not stop the ${entry.slot} Container: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    // A stop may have watched something new; the timer follows the map.
    this.#schedule();
  }
}

function keyOf(sessionId: string, slot: string): string {
  return `${sessionId}\u0000${slot}`;
}
