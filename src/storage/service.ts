/**
 * What the Factory uses on disk: free space on the data filesystem, what the
 * data directory holds and what each Session and each of its Sandbox Layers
 * uses.
 *
 * Everything is measured from the file system itself, on a worker thread:
 *
 * - a Session's directory is `<data dir>/sessions/<sessionId>/`, and every
 *   entry in it is counted once, into the category its path names
 *   (`SESSION_STORAGE_CATEGORIES`), so the categories add up exactly to the
 *   Session's `totalBytes` and `totalDiskBytes`;
 * - a **mounted view directory** (a `fuse-overlayfs` view of an Overlay or a
 *   Review view) is skipped: walking it would count the Layers it is mounted
 *   over a second time. What an Overlay or view writes lives in its `upper`
 *   and `work` directories, which are measured;
 * - each **Layer** is reported with the Sandbox store's own numbers.
 *
 * A measurement is reused for a while, because the Dashboard asks often:
 * `LIVE_MAX_AGE_MS` for a Session that is still going, `IDLE_MAX_AGE_MS` for
 * one that is over. Whoever changes a Session that is over calls `forget`.
 */
import fs from "node:fs";
import path from "node:path";
import { Value } from "typebox/value";

import type { FactoryStore, SessionRow } from "../daemon/store.ts";
import {
  StorageReport as StorageReportSchema,
  type SessionStorage,
  type StorageReport,
} from "../schema.ts";
import { WorkerPool } from "../util/worker-pool.ts";
import {
  breakdownOf,
  FACTORY_STORAGE_CATEGORIES,
  zero,
  type Measurement,
  type MeasureWork,
  type SessionMeasurement,
} from "./measure.ts";

export { FACTORY_STORAGE_CATEGORIES, SESSION_STORAGE_CATEGORIES } from "./measure.ts";

/** How old a reported measurement of a Session that is still going may be. */
export const LIVE_MAX_AGE_MS = 10_000;
/** The same for a Session that is over, and for the rest of the data directory. */
export const IDLE_MAX_AGE_MS = 60_000;

const pool = new WorkerPool<MeasureWork>({ module: new URL("./measure-worker.ts", import.meta.url), size: 1 });

interface Cached<T> {
  measuredAt: number;
  /** Settled or still being measured: requests that arrive meanwhile share it. */
  value: Promise<T>;
}

/** The disk-usage service behind `GET /api/storage`. */
export class StorageService {
  readonly home: string;
  #store: FactoryStore;
  #log: (line: string) => void;
  #isOver: (status: string) => boolean;
  #cache = new Map<string, Cached<unknown>>();

  constructor(options: {
    home: string;
    store: FactoryStore;
    /** Whether a Session with this status is over, so its directory no longer changes by itself. */
    isOver: (status: string) => boolean;
    log?: (line: string) => void;
  }) {
    this.home = path.resolve(options.home);
    this.#store = options.store;
    this.#isOver = options.isOver;
    this.#log = options.log ?? (() => {});
  }

  /** The Sessions directory: `<data dir>/sessions`. */
  get sessionsDir(): string {
    return path.join(this.home, "sessions");
  }

  /** Measure this Session again next time: something outside a run changed its directory. */
  forget(sessionId: string): void {
    this.#cache.delete(`session:${sessionId}`);
  }

  async #cached<T>(key: string, maxAgeMs: number, measure: () => Promise<T>): Promise<{ value: T; measuredAt: number }> {
    let entry = this.#cache.get(key) as Cached<T> | undefined;
    if (entry === undefined || Date.now() - entry.measuredAt > maxAgeMs) {
      const fresh: Cached<T> = { measuredAt: Infinity, value: measure() };
      entry = fresh;
      this.#cache.set(key, fresh);
      // The age counts from the end of the walk, which can itself take long.
      fresh.value.then(
        () => {
          fresh.measuredAt = Date.now();
        },
        () => {
          if (this.#cache.get(key) === fresh) this.#cache.delete(key);
        },
      );
    }
    const value = await entry.value;
    return { value, measuredAt: Math.min(entry.measuredAt, Date.now()) };
  }

  /**
   * What one Session's directory holds: its categories, its totals and each
   * Layer of its Sandbox store. A Session with no directory (never ran, or
   * purged) is all zeros, and an archived one holds no Layers.
   */
  async sessionStorage(row: Pick<SessionRow, "id" | "archived" | "status">): Promise<SessionStorage> {
    return await this.#sessionStorage(row.id, row.archived, this.#isOver(row.status));
  }

  async #sessionStorage(sessionId: string, archived: boolean, over: boolean): Promise<SessionStorage> {
    const { value, measuredAt } = await this.#cached<SessionMeasurement>(
      `session:${sessionId}`,
      over ? IDLE_MAX_AGE_MS : LIVE_MAX_AGE_MS,
      async () => {
        const measured = await pool.run("session", [this.home, sessionId]);
        if (measured.layersError !== null) {
          this.#log(`storage: could not read the Sandbox store of ${sessionId}: ${measured.layersError}`);
        }
        return measured;
      },
    );
    return {
      sessionId,
      archived,
      measuredAt: new Date(measuredAt).toISOString(),
      totalBytes: value.totalBytes,
      totalDiskBytes: value.totalDiskBytes,
      categories: value.categories,
      layers: value.layers,
    };
  }

  /**
   * The whole `GET /api/storage` report: free space, the guard's state, the
   * data directory's categories and every Session (the archived ones included,
   * newest first, plus a directory no Session claims any more).
   */
  async report(options: {
    freeBytes: number;
    totalBytes: number;
    guard: StorageReport["guard"];
  }): Promise<StorageReport> {
    const rows = this.#store.listSessions();
    const sessions: SessionStorage[] = [];
    const known = new Set<string>();
    for (const row of rows) {
      known.add(row.id);
      sessions.push(await this.sessionStorage(row));
    }
    // A directory no Session claims any more is still on the disk: report it so
    // the totals add up and the Operator sees it.
    let leftovers: string[] = [];
    try {
      leftovers = fs
        .readdirSync(this.sessionsDir)
        .filter((name) => !known.has(name))
        .sort();
    } catch {
      leftovers = [];
    }
    for (const name of leftovers) {
      const storage = await this.#sessionStorage(name, false, true);
      if (storage.totalDiskBytes > 0 || storage.totalBytes > 0) sessions.push(storage);
    }

    const factoryCategories: Record<string, Measurement> = {};
    const sessionsTotal = zero();
    for (const session of sessions) {
      sessionsTotal.bytes += session.totalBytes;
      sessionsTotal.diskBytes += session.totalDiskBytes;
    }
    factoryCategories.sessions = sessionsTotal;
    // Everything else in the data directory, one entry per top-level name. The
    // `sessions` directory is not walked again — every Session's directory was
    // measured above, and their sum is its size.
    const { value: others } = await this.#cached<Record<string, Measurement>>("rest", IDLE_MAX_AGE_MS, () =>
      pool.run("rest", [this.home]),
    );
    for (const [name, measured] of Object.entries(others)) {
      if (name === "sessions") continue;
      factoryCategories[name] = measured;
    }
    const factoryTotal = zero();
    for (const measured of Object.values(factoryCategories)) {
      factoryTotal.bytes += measured.bytes;
      factoryTotal.diskBytes += measured.diskBytes;
    }
    const report: StorageReport = {
      filesystem: {
        path: this.home,
        freeBytes: options.freeBytes,
        totalBytes: options.totalBytes,
        usedBytes: Math.max(0, options.totalBytes - options.freeBytes),
      },
      guard: options.guard,
      factory: {
        totalBytes: factoryTotal.bytes,
        totalDiskBytes: factoryTotal.diskBytes,
        categories: breakdownOf(FACTORY_STORAGE_CATEGORIES, factoryCategories),
      },
      sessions,
    };
    if (!Value.Check(StorageReportSchema, report)) throw new Error("the storage report does not match its schema");
    return report;
  }
}
