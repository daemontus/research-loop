/**
 * Free space and the disk guard (ticket 14).
 *
 * The Factory watches **one** number: how many bytes are free on the
 * filesystem its data directory lives on. `statfsProbe` reads it from the host
 * with `fs.statfsSync` (the same figure `df` prints: `bavail × frsize`).
 *
 * Reading it goes through the small `FreeSpaceProbe` interface, so a test can
 * hand the Factory a **fake probe** and move free space up and down at will.
 * The seam is an explicit constructor option of the Factory and the daemon
 * (`FactoryOptions.freeSpace` / `DaemonOptions.freeSpace`): it is **not**
 * reachable from configuration, the environment or the API, so a production
 * Factory always measures the real filesystem.
 *
 * The **disk guard** checks free space every `intervalMs` (default 30 s) and
 * once right away when it is armed, plus once after a settings change. When
 * free space drops **below** the Operator's threshold (`diskGuardFreeBytes`,
 * default 10 GiB) the guard becomes **active**:
 *
 * - `onBelow` runs once for that crossing. The Factory pauses every Session
 *   that is not yet terminal (a Session that is already paused keeps its
 *   pause, an `awaiting_final_approval` Session is paused too) and raises an
 *   owner notice; while the guard is active a new launch is refused
 *   (`409 disk_guard_active`);
 * - while free space stays below the threshold the guard does nothing more: it
 *   acts on the **crossing**, so an Operator who resumes a Session anyway is in
 *   control of their own disk;
 * - when free space recovers to the threshold or above, `onClear` runs once and
 *   the active flag is cleared. **Nothing is resumed**: the Operator resumes the
 *   Sessions they want to continue.
 *
 * There is exactly one timer for the guard. `arm()` is idempotent — calling it
 * again (a settings change, a test) never starts a second loop — and `close()`
 * clears the timer, so a daemon that has stopped its Sessions can exit at once.
 */
import fs from "node:fs";
import path from "node:path";

import { errorMessage } from "../errors.ts";

/** How often the disk guard looks at free space, unless configured otherwise (30 s). */
export const DEFAULT_DISK_GUARD_INTERVAL_MS = 30_000;

/**
 * **Test-only** cap on the disk guard's threshold, in bytes, set in the
 * environment of a daemon a test started
 * (`PAT_A_MAT_TEST_DISK_GUARD_FREE_BYTES`, default 1 MiB when the variable is
 * set without a value).
 *
 * The guard watches the filesystem the **data directory** lives on, and the
 * test suite's data directories live under the system temp folder — a shared
 * host whose temp filesystem has less than the default 10 GiB free would
 * otherwise make every test daemon pause everything and refuse every launch
 * (`409 disk_guard_active`), so the suite would depend on the host's free
 * disk space rather than on the code. With this cap a test daemon's guard can
 * only trip when the filesystem really is full (under a megabyte), which no
 * test asserts; the disk-guard tests themselves hand the Factory a **fake
 * free-space probe** and a threshold of their own, and never set this.
 *
 * It is not configuration: the Operator's threshold is still the
 * `disk.guardFreeBytes` setting (default 10 GiB, reported as such by
 * `GET /api/settings`), and the cap can only lower the threshold the guard
 * compares against — never raise it, never disable the guard. A production
 * daemon never sets the variable, so the guard behaves exactly as shipped.
 */
export const TEST_DISK_GUARD_FREE_BYTES_ENV = "PAT_A_MAT_TEST_DISK_GUARD_FREE_BYTES";

/** What the test-only threshold cap says, or null when the variable is not set (the production path). */
export function testDiskGuardCap(env: NodeJS.ProcessEnv): number | null {
  const raw = env[TEST_DISK_GUARD_FREE_BYTES_ENV];
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === "") return 1024 * 1024;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0) return 1024 * 1024;
  return Math.floor(value);
}

/** Where free space is read from. A test hands the Factory a fake one. */
export interface FreeSpaceProbe {
  /** Bytes available to this user on the filesystem. */
  freeBytes(): number;
  /** The filesystem's whole size in bytes. */
  totalBytes(): number;
}

interface StatfsLike {
  bsize: number;
  frsize?: number;
  blocks: number;
  bavail: number;
}

function statfsOf(dir: string): StatfsLike {
  const resolved = path.resolve(dir);
  let candidate = resolved;
  for (;;) {
    try {
      return fs.statfsSync(candidate) as unknown as StatfsLike;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const parent = path.dirname(candidate);
      if (code !== "ENOENT" || parent === candidate) throw error;
      candidate = parent;
    }
  }
}

/**
 * The real probe: free and total bytes of the filesystem `dir` lives on, read
 * with `fs.statfsSync`. A directory that does not exist yet is measured at its
 * nearest existing parent (the daemon's data directory usually exists).
 */
export function statfsProbe(dir: string): FreeSpaceProbe {
  return {
    freeBytes(): number {
      const stats = statfsOf(dir);
      const unit = stats.frsize ?? stats.bsize;
      return Math.max(0, Math.round(stats.bavail * unit));
    },
    totalBytes(): number {
      const stats = statfsOf(dir);
      const unit = stats.frsize ?? stats.bsize;
      return Math.max(0, Math.round(stats.blocks * unit));
    },
  };
}

/** What the guard calls when free space crosses its threshold. */
export interface DiskGuardCrossing {
  freeBytes: number;
  thresholdBytes: number;
}

export interface DiskGuardOptions {
  probe: FreeSpaceProbe;
  /** The threshold in force right now, in bytes (read fresh at every check). */
  thresholdBytes: () => number;
  /** Free space fell below the threshold: pause every non-terminal Session and notify the owner. */
  onBelow: (crossing: DiskGuardCrossing) => void;
  /** Free space recovered to the threshold or above (the active flag is already cleared). Nothing is resumed. */
  onClear?: (crossing: DiskGuardCrossing) => void;
  log?: (line: string) => void;
}

/** The disk guard: free space below the threshold pauses the whole factory. */
export class DiskGuard {
  #probe: FreeSpaceProbe;
  #thresholdBytes: () => number;
  #onBelow: (crossing: DiskGuardCrossing) => void;
  #onClear: ((crossing: DiskGuardCrossing) => void) | null;
  #log: (line: string) => void;
  #active = false;
  #activatedAt: string | null = null;
  #timer: NodeJS.Timeout | null = null;
  #intervalMs: number | null = null;
  #closed = false;
  #freeBytes: number | null = null;
  #totalBytes: number | null = null;
  #checks = 0;
  #checking = false;

  constructor(options: DiskGuardOptions) {
    this.#probe = options.probe;
    this.#thresholdBytes = options.thresholdBytes;
    this.#onBelow = options.onBelow;
    this.#onClear = options.onClear ?? null;
    this.#log = options.log ?? (() => {});
  }

  /** True while free space is below the threshold: the guard paused the factory. */
  get active(): boolean {
    return this.#active;
  }

  /** When the guard became active; null while it is not. */
  get activatedAt(): string | null {
    return this.#activatedAt;
  }

  /** True while the guard's single timer is running. */
  get armed(): boolean {
    return this.#timer !== null;
  }

  /** The interval the timer runs at, in milliseconds; null when it is disarmed. */
  get intervalMs(): number | null {
    return this.#intervalMs;
  }

  /** How many checks the guard has made (tests read it to prove one timer, not several). */
  get checks(): number {
    return this.#checks;
  }

  /** The last free-space reading, in bytes; null before the first check. */
  get freeBytes(): number | null {
    return this.#freeBytes;
  }

  /** The last filesystem-size reading, in bytes; null before the first check. */
  get totalBytes(): number | null {
    return this.#totalBytes;
  }

  /** The threshold in force at the last check, in bytes (the setting as it was read then). */
  get thresholdBytes(): number {
    return this.#thresholdBytes();
  }

  /**
   * Start (or keep) the guard's one timer. Calling it again with the same
   * interval changes nothing; with a different interval the one timer is
   * re-armed. There is never a second loop.
   */
  arm(intervalMs: number = DEFAULT_DISK_GUARD_INTERVAL_MS): void {
    if (this.#closed) return;
    if (!(intervalMs > 0) || !Number.isFinite(intervalMs)) {
      throw new Error(`the disk guard's interval must be a positive number of milliseconds (got ${String(intervalMs)})`);
    }
    if (this.#timer !== null) {
      if (this.#intervalMs === intervalMs) return;
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    this.#intervalMs = intervalMs;
    this.#schedule();
  }

  #schedule(): void {
    if (this.#closed || this.#intervalMs === null) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      if (this.#closed) return;
      this.check();
      this.#schedule();
    }, this.#intervalMs);
  }

  /**
   * Look at free space once, synchronously: become active when it is below the
   * threshold, clear the active flag when it has recovered. A probe that cannot
   * be read is logged and changes nothing.
   */
  check(): void {
    if (this.#closed || this.#checking) return;
    this.#checking = true;
    try {
      this.#checks += 1;
      let free: number;
      let total: number;
      try {
        free = this.#probe.freeBytes();
        total = this.#probe.totalBytes();
      } catch (error) {
        this.#log(`disk guard: free space could not be read: ${errorMessage(error)}`);
        return;
      }
      const threshold = this.#thresholdBytes();
      this.#freeBytes = free;
      this.#totalBytes = total;
      if (free < threshold) {
        if (this.#active) return;
        this.#active = true;
        this.#activatedAt = new Date().toISOString();
        this.#log(
          `disk guard: ${free} bytes free is below the threshold of ${threshold} bytes; ` +
            "pausing every Session that is not finished and refusing new launches",
        );
        this.#onBelow({ freeBytes: free, thresholdBytes: threshold });
        return;
      }
      if (!this.#active) return;
      this.#active = false;
      this.#activatedAt = null;
      this.#log(
        `disk guard: ${free} bytes free is back at or above the threshold of ${threshold} bytes; ` +
          "paused Sessions stay paused until the Operator resumes them",
      );
      this.#onClear?.({ freeBytes: free, thresholdBytes: threshold });
    } finally {
      this.#checking = false;
    }
  }

  /** Stop the timer. Safe to call twice; the guard never checks again. */
  close(): void {
    this.#closed = true;
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    this.#intervalMs = null;
  }
}
