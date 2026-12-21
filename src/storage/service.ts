/**
 * What the Factory uses on disk (ticket 14): free space on the data
 * filesystem, what the data directory holds and what each Session and each of
 * its Sandbox Layers uses.
 *
 * Everything here is measured from the file system itself, fresh on every
 * request — nothing is cached and nothing is estimated:
 *
 * - a Session's directory is `<data dir>/sessions/<sessionId>/`, and every
 *   entry in it is counted once, into the category its path names:
 *   `layers`, `overlays`, `views`, `notes`, `exports`, `sandbox-scratch`,
 *   `transcripts`, `scratch`, `caches`, `skills`, `plans`, `other`. The
 *   categories therefore add up exactly to the Session's `totalBytes` and
 *   `totalDiskBytes`;
 * - a **mounted view directory** (a `fuse-overlayfs` view of an Overlay or a
 *   Review view) is skipped: walking it would count the Layers it is mounted
 *   over a second time. What an Overlay or view writes lives in its `upper`
 *   and `work` directories, which are measured;
 * - each **Layer** is reported with the Sandbox store's own numbers
 *   (`SandboxStore.usage()`), so the per-Layer rows are exactly what the store
 *   says, with the Layer's kind and whether it is part of the stack.
 *
 * The store is opened read-only-ish: opening it does not collect garbage here
 * (`garbageCollect: false`), so a report never changes a Sandbox.
 */
import fs from "node:fs";
import path from "node:path";
import { Value } from "typebox/value";

import type { FactoryStore } from "../daemon/store.ts";
import { errorMessage } from "../errors.ts";
import { sandboxStoreRoot, openSandbox, storeFilePath } from "../sandbox/store.ts";
import { listMounts } from "../sandbox/fuse.ts";
import {
  StorageReport as StorageReportSchema,
  type LayerStorage,
  type SessionStorage,
  type StorageBreakdown,
  type StorageReport,
} from "../schema.ts";

/** The categories of one Session's directory, in the order they are reported. */
export const SESSION_STORAGE_CATEGORIES = [
  "layers",
  "overlays",
  "views",
  "notes",
  "exports",
  "sandbox-scratch",
  "transcripts",
  "scratch",
  "caches",
  "skills",
  "plans",
  "other",
] as const;

/** The categories of the whole data directory, in the order they are reported. */
export const FACTORY_STORAGE_CATEGORIES = [
  "sessions",
  "uploads",
  "skills",
  "helpers",
  "environments",
  "database",
  "other",
] as const;

interface Measurement {
  bytes: number;
  diskBytes: number;
  entries: number;
}

function zero(): Measurement {
  return { bytes: 0, diskBytes: 0, entries: 0 };
}

/**
 * Walk `dir`, counting every entry into the category `classify` names, and
 * never descending into a mount point (a view's mounted directory). `prefix`
 * is the relative path of `dir` from the classified root, used by `classify`.
 */
function measureByCategory(
  dir: string,
  classify: (relative: string) => string,
  mounts: ReadonlySet<string>,
  categories: Record<string, Measurement>,
  prefix = "",
): Measurement {
  const total = zero();
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return total;
    throw error;
  }
  for (const name of names) {
    const abs = path.join(dir, name);
    const relative = prefix === "" ? name : `${prefix}/${name}`;
    let stats: fs.Stats;
    try {
      stats = fs.lstatSync(abs);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (mounts.has(path.resolve(abs))) continue;
    const measured: Measurement = {
      bytes: stats.isFile() ? stats.size : stats.isSymbolicLink() ? Buffer.byteLength(fs.readlinkSync(abs)) : 0,
      diskBytes: (Number(stats.blocks) || 0) * 512,
      entries: 1,
    };
    const bucket = (categories[classify(relative)] ??= zero());
    bucket.bytes += measured.bytes;
    bucket.diskBytes += measured.diskBytes;
    bucket.entries += 1;
    total.bytes += measured.bytes;
    total.diskBytes += measured.diskBytes;
    total.entries += 1;
    if (stats.isDirectory()) {
      const nested = measureByCategory(abs, classify, mounts, categories, relative);
      total.bytes += nested.bytes;
      total.diskBytes += nested.diskBytes;
      total.entries += nested.entries;
    }
  }
  return total;
}

/** Which category of a Session's directory a path belongs to. */
export function sessionCategoryOf(relative: string): string {
  const segments = relative.split("/");
  const first = segments[0] ?? "";
  if (first === "sandbox") {
    const second = segments[1] ?? "";
    switch (second) {
      case "layers":
        return "layers";
      case "overlays":
        return "overlays";
      case "views":
        return "views";
      case "notes":
        return "notes";
      case "exports":
        return "exports";
      case "tmp":
        return "sandbox-scratch";
      default:
        return "other";
    }
  }
  if (first === "agents") {
    // `agents/<slot>/scratch` is the Agent's scratch space; everything else in
    // an Agent's directory is its transcript.
    return segments[2] === "scratch" ? "scratch" : "transcripts";
  }
  if (first === "caches" || first === "skills" || first === "plans") return first;
  return "other";
}

/** Which category of the data directory a top-level entry belongs to. */
export function factoryCategoryOf(name: string): string {
  if (name === "sessions") return "sessions";
  if (name === "uploads") return "uploads";
  if (name === "skills") return "skills";
  if (name === "helpers") return "helpers";
  if (name === "environments") return "environments";
  if (name === "factory.db" || name.startsWith("factory.db-")) return "database";
  return "other";
}

function breakdownOf(names: readonly string[], categories: Record<string, Measurement>): StorageBreakdown[] {
  return names.map((name) => {
    const measured = categories[name] ?? zero();
    return { name, bytes: measured.bytes, diskBytes: measured.diskBytes };
  });
}

function mountPointsUnder(dir: string): Set<string> {
  const resolved = path.resolve(dir);
  const prefix = resolved.endsWith(path.sep) ? resolved : `${resolved}${path.sep}`;
  const points = new Set<string>();
  for (const mount of listMounts()) {
    if (mount.mountPoint === resolved || mount.mountPoint.startsWith(prefix)) {
      points.add(path.resolve(mount.mountPoint));
    }
  }
  return points;
}

/** The disk-usage service behind `GET /api/storage`. */
export class StorageService {
  readonly home: string;
  #store: FactoryStore;
  #log: (line: string) => void;

  constructor(options: { home: string; store: FactoryStore; log?: (line: string) => void }) {
    this.home = path.resolve(options.home);
    this.#store = options.store;
    this.#log = options.log ?? (() => {});
  }

  /** The Sessions directory: `<data dir>/sessions`. */
  get sessionsDir(): string {
    return path.join(this.home, "sessions");
  }

  /**
   * What one Session's directory holds right now: its categories, its totals
   * and each Layer of its Sandbox store. A Session with no directory (never
   * ran, or purged) is all zeros, and an archived one holds no Layers.
   */
  sessionStorage(sessionId: string, archived: boolean): SessionStorage {
    const dir = path.join(this.sessionsDir, sessionId);
    const categories: Record<string, Measurement> = {};
    const mounts = mountPointsUnder(dir);
    const total = measureByCategory(dir, sessionCategoryOf, mounts, categories);
    return {
      sessionId,
      archived,
      totalBytes: total.bytes,
      totalDiskBytes: total.diskBytes,
      categories: breakdownOf(SESSION_STORAGE_CATEGORIES, categories),
      layers: this.#layersOf(sessionId),
    };
  }

  /** Each Layer of a Session's Sandbox store, with the store's own numbers. */
  #layersOf(sessionId: string): LayerStorage[] {
    const root = sandboxStoreRoot(this.home, sessionId);
    if (!fs.existsSync(storeFilePath(root))) return [];
    try {
      const store = openSandbox({ root }, { garbageCollect: false });
      try {
        return store.usage().layers.map((layer) => ({
          id: layer.id,
          kind: layer.kind,
          inStack: layer.inStack,
          bytes: layer.bytes,
          diskBytes: layer.diskBytes,
          entries: layer.entries,
        }));
      } finally {
        store.close();
      }
    } catch (error) {
      this.#log(`storage: could not read the Sandbox store of ${sessionId}: ${errorMessage(error)}`);
      return [];
    }
  }

  /**
   * The whole `GET /api/storage` report: free space, the guard's state, the
   * data directory's categories and every Session (the archived ones included,
   * newest first, plus a directory no Session claims any more).
   */
  report(options: {
    freeBytes: number;
    totalBytes: number;
    guard: StorageReport["guard"];
  }): StorageReport {
    const rows = this.#store.listSessions();
    const sessions: SessionStorage[] = [];
    const known = new Set<string>();
    for (const row of rows) {
      known.add(row.id);
      sessions.push(this.sessionStorage(row.id, row.archived));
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
      const storage = this.sessionStorage(name, false);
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
    const skip = mountPointsUnder(this.home);
    skip.add(this.sessionsDir);
    const others: Record<string, Measurement> = {};
    measureByCategory(
      this.home,
      (relative) => factoryCategoryOf(relative.split("/")[0] ?? ""),
      skip,
      others,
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
