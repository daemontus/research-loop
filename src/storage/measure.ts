/**
 * Measuring the data directory: plain functions of paths, run on a worker
 * thread by `StorageService` because a Session can hold hundreds of thousands
 * of files.
 */
import fs from "node:fs";
import path from "node:path";

import { errorMessage } from "../errors.ts";
import { listMounts } from "../sandbox/fuse.ts";
import { openSandbox, sandboxStoreRoot, storeFilePath } from "../sandbox/store.ts";
import type { LayerStorage, StorageBreakdown } from "../schema.ts";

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

export interface Measurement {
  bytes: number;
  diskBytes: number;
  entries: number;
}

export function zero(): Measurement {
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

export function breakdownOf(names: readonly string[], categories: Record<string, Measurement>): StorageBreakdown[] {
  return names.map((name) => {
    const measured = categories[name] ?? zero();
    return { name, bytes: measured.bytes, diskBytes: measured.diskBytes };
  });
}

/** What one Session's directory holds. */
export interface SessionMeasurement {
  totalBytes: number;
  totalDiskBytes: number;
  categories: StorageBreakdown[];
  layers: LayerStorage[];
  /** Why the Sandbox store could not be read, if it could not. */
  layersError: string | null;
}

export const MEASURE_WORK = {
  session(home: string, sessionId: string): SessionMeasurement {
    const dir = path.join(home, "sessions", sessionId);
    const categories: Record<string, Measurement> = {};
    const total = measureByCategory(dir, sessionCategoryOf, mountPointsUnder(dir), categories);
    const { layers, error } = layersOf(home, sessionId);
    return {
      totalBytes: total.bytes,
      totalDiskBytes: total.diskBytes,
      categories: breakdownOf(SESSION_STORAGE_CATEGORIES, categories),
      layers,
      layersError: error,
    };
  },

  /** Everything in the data directory but the Sessions, by category. */
  rest(home: string): Record<string, Measurement> {
    const skip = mountPointsUnder(home);
    skip.add(path.join(home, "sessions"));
    const categories: Record<string, Measurement> = {};
    measureByCategory(home, (relative) => factoryCategoryOf(relative.split("/")[0] ?? ""), skip, categories);
    return categories;
  },
};

export type MeasureWork = typeof MEASURE_WORK;

/** Each Layer of a Session's Sandbox store, with the store's own numbers. */
function layersOf(home: string, sessionId: string): { layers: LayerStorage[]; error: string | null } {
  const root = sandboxStoreRoot(home, sessionId);
  if (!fs.existsSync(storeFilePath(root))) return { layers: [], error: null };
  try {
    const store = openSandbox({ root }, { garbageCollect: false });
    try {
      return { layers: store.layerUsage(), error: null };
    } finally {
      store.close();
    }
  } catch (error) {
    return { layers: [], error: errorMessage(error) };
  }
}
