/**
 * The Job watcher (ticket 24): the Factory's one timer that notices when a
 * background Job ends.
 *
 * A Job's runner is a detached process in the Agent's Container; the daemon
 * learns that the command ended by reading the **exit file** the runner writes
 * in the Agent's scratch space, which is a host directory. So watching costs
 * one `stat` per running Job per tick and nothing else: no exec, no podman
 * call, no output to drain. A Job's completion is therefore noticed within
 * `pollMs` (200 ms) of the process ending, whatever the Container is doing.
 *
 * Two things can be watched here:
 *
 * - **the exit file appears** → the Job ended with that exit code
 *   (`onExit`);
 * - **the Container is gone** and the exit file never appeared → the process
 *   died with its Container (the Factory restarted and could not keep the
 *   Container, the Session ended, a phase replaced the Container):
 *   `onLost`. That check needs the runtime, so it runs on its own, slower
 *   interval (`livenessMs`) and never twice at once.
 *
 * The timer is one `setInterval` for the whole Factory, `unref`ed so it can
 * never hold the process open, and it is only created while something is
 * being watched.
 */
import { readExitCode } from "./jobs.ts";

/** How often the watcher looks at the exit files of the Jobs it watches. */
export const JOB_POLL_MS = 200;
/**
 * How often it asks the runtime whether a watched Job's Container still
 * exists, when no exit file has appeared. A Job whose Container is gone is over
 * — its process died with it — and saying so costs one `podman container
 * exists` per Job per interval.
 */
export const JOB_LIVENESS_MS = 5_000;

/** One Job the watcher is following. */
export interface WatchedJob {
  sessionId: string;
  /** The Agent the Job belongs to (a Slot id, or `<subagentId>.<slot>`). */
  slot: string;
  /** The Job's id within its Agent, e.g. `job-1`. */
  id: string;
  /** Host path of the Job's exit file. */
  exitFile: string;
  /** The name of the Container the Job runs in (for the liveness check). */
  container: string;
}

/** Options for one watcher. */
export interface JobWatcherOptions {
  pollMs?: number;
  livenessMs?: number;
  /**
   * Does this Container exist right now? Absent (or a runtime that cannot say)
   * means "assume it does": a Job is then only ever ended by its exit file.
   */
  containerExists: (name: string) => Promise<boolean>;
  /** A watched Job's command ended: its exit code. Called once. */
  onExit: (job: WatchedJob, exitCode: number) => void;
  /** A watched Job's Container is gone and no exit file ever appeared. Called once. */
  onLost: (job: WatchedJob) => void;
  log?: (line: string) => void;
  /** The clock; tests replace it. */
  now?: () => number;
}

interface Entry {
  job: WatchedJob;
  /** When the watcher started following it (ms since the epoch). */
  since: number;
  /** When the Container was last asked about (ms since the epoch). */
  checkedAt: number;
  /** A liveness check is in flight: the next tick leaves it alone. */
  checking: boolean;
}

function keyOf(job: WatchedJob): string {
  return `${job.sessionId}\u0000${job.slot}\u0000${job.id}`;
}

/** The watcher of one Factory. */
export class JobWatcher {
  #entries = new Map<string, Entry>();
  #pollMs: number;
  #livenessMs: number;
  #containerExists: (name: string) => Promise<boolean>;
  #onExit: (job: WatchedJob, exitCode: number) => void;
  #onLost: (job: WatchedJob) => void;
  #log: (line: string) => void;
  #now: () => number;
  #timer: NodeJS.Timeout | null = null;
  #closed = false;

  constructor(options: JobWatcherOptions) {
    this.#pollMs = options.pollMs ?? JOB_POLL_MS;
    this.#livenessMs = options.livenessMs ?? JOB_LIVENESS_MS;
    this.#containerExists = options.containerExists;
    this.#onExit = options.onExit;
    this.#onLost = options.onLost;
    this.#log = options.log ?? (() => {});
    this.#now = options.now ?? (() => Date.now());
  }

  /** How many Jobs the watcher is following right now (tests, diagnostics). */
  get size(): number {
    return this.#entries.size;
  }

  /** True while the watcher's timer is armed. */
  get armed(): boolean {
    return this.#timer !== null;
  }

  /** Follow one Job until its exit file appears or its Container is found gone. */
  track(job: WatchedJob): void {
    if (this.#closed) return;
    const key = keyOf(job);
    if (this.#entries.has(key)) return;
    const at = this.#now();
    this.#entries.set(key, { job, since: at, checkedAt: at, checking: false });
    this.#arm();
  }

  /** Stop following a Job (it was ended some other way, or its Session is gone). */
  untrack(sessionId: string, slot: string, id: string): void {
    this.#entries.delete(keyOf({ sessionId, slot, id, exitFile: "", container: "" }));
    this.#arm();
  }

  /** Stop following every Job of one Session (abort, completion, purge). */
  untrackSession(sessionId: string): void {
    for (const [key, entry] of [...this.#entries]) {
      if (entry.job.sessionId === sessionId) this.#entries.delete(key);
    }
    this.#arm();
  }

  /** Stop the timer and forget every Job (the Factory is closing). */
  close(): void {
    this.#closed = true;
    this.#entries.clear();
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }

  /** Arm the one timer (and clear it when nothing is watched). */
  #arm(): void {
    if (this.#closed) {
      return;
    }
    if (this.#entries.size === 0) {
      if (this.#timer !== null) {
        clearInterval(this.#timer);
        this.#timer = null;
      }
      return;
    }
    if (this.#timer !== null) return;
    const timer = setInterval(() => {
      this.#tick();
    }, this.#pollMs);
    timer.unref?.();
    this.#timer = timer;
  }

  /** Look at every watched Job once: its exit file, and from time to time its Container. */
  #tick(): void {
    if (this.#closed) return;
    const now = this.#now();
    for (const [key, entry] of [...this.#entries]) {
      const code = readExitCode(entry.job.exitFile);
      if (code !== null) {
        this.#entries.delete(key);
        this.#arm();
        try {
          this.#onExit(entry.job, code);
        } catch (error) {
          this.#log(`jobs: could not record the end of ${entry.job.id}: ${errorText(error)}`);
        }
        continue;
      }
      if (entry.checking || now - entry.checkedAt < this.#livenessMs) continue;
      entry.checking = true;
      entry.checkedAt = now;
      void this.#checkAlive(key, entry);
    }
  }

  /** Ask the runtime whether a Job's Container still exists; a Job whose Container is gone is over. */
  async #checkAlive(key: string, entry: Entry): Promise<void> {
    try {
      const exists = await this.#containerExists(entry.job.container);
      if (exists) return;
      // The exit file may have appeared while the runtime was answering.
      const code = readExitCode(entry.job.exitFile);
      if (code !== null) {
        if (this.#entries.delete(key)) {
          this.#onExit(entry.job, code);
        }
        return;
      }
      if (!this.#entries.delete(key)) return;
      this.#arm();
      this.#onLost(entry.job);
    } catch (error) {
      // The runtime could not answer: the Job is still watched, and the next
      // liveness check tries again.
      this.#log(`jobs: could not check the Container of ${entry.job.id}: ${errorText(error)}`);
    } finally {
      entry.checking = false;
    }
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
