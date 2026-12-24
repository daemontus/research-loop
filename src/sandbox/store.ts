/**
 * The layered Sandbox store (ADR-0003, adjusted by ticket 01's findings).
 *
 * Layout under the store root (default `<home>/sessions/<sessionId>/sandbox`):
 *
 *   store.json                 the store's metadata, replaced atomically
 *   layers/<Layer>/tree/       one immutable Layer per directory (canonical
 *                              kernel overlayfs format: whiteout nodes and
 *                              `user.overlay.opaque` markers, no helper names)
 *   overlays/<Overlay>/upper/  an Overlay's persistent upper directory
 *   overlays/<Overlay>/work/   its fuse-overlayfs work directory
 *   overlays/<Overlay>/view/   its fuse-overlayfs mount point (bound at /sandbox)
 *   views/<View>/view/         a Review view's mounted view (bound at /sandbox)
 *   notes/<name>/              a reviewer's persistent Notes
 *   exports/                   tar archives written by `export`
 *   tmp/                       scratch for freezing, flattening and export
 *
 * `store.json` is the only metadata file: Layer records (change lists,
 * opaque directories, manifest hash, sizes), the stack, Overlay records and
 * the Notes list. It is written through a temp file + fsync + rename, and a
 * crash between creating a Layer and recording it is repaired by opening the
 * store (unreferenced Layers are removed; an Overlay whose reset was pending
 * is reset from its Checkpoint). Review views are never recorded: a fresh
 * view is created for each review round and its writes are discarded.
 *
 * Nothing here copies a whole Sandbox to make a Checkpoint: `checkpoint`
 * copies only the Overlay's delta, and `flatten` (a safe point with no views
 * mounted) is the one operation that writes the combined tree — and then
 * drops the Layers it replaced.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { errorMessage } from "../errors.ts";
import {
  manifestOf,
  measureDir,
  type DerivedPaths,
  type LayerInfo,
  type LowerLayer,
} from "./format.ts";
import { emptyDir, isMounted, mountsUnder, mountView, removeTree, unmountView } from "./fuse.ts";
import { moveIgnored } from "./ignored.ts";
import { offload } from "./offload.ts";
import { applySandboxSource, cloneSource, type CloneCredentials } from "./sources.ts";
import {
  planIntegration,
  STORE_WORK,
  type ExcludePath,
  type IntegrationPlan,
  type Manifest,
  type StoreWork,
} from "./store-work.ts";
import { writeTarFile } from "./tar.ts";
import {
  SandboxError,
  type ArchiveResult,
  type Checkpoint,
  type ExportResult,
  type FlattenResult,
  type GitHazardReport,
  type GitRepoHazards,
  type IntegrationResult,
  type LayerUsage,
  type LayerVerification,
  type OpenOverlayOptions,
  type Overlay,
  type ReviewView,
  type SandboxSource,
  type SandboxUsage,
} from "./types.ts";

/** Kernel overlayfs supports at most 500 lower Layers (`OVL_MAX_STACK`). */
export const MAX_STACK_LAYERS = 500;

/** The metadata of one Layer as `store.json` holds it. */
interface LayerRecord extends LayerInfo {
  /** For a Checkpoint: the Overlay that was frozen. */
  origin?: string;
  /**
   * For an integrated Checkpoint that is not itself in the stack: the Layer
   * that stands for it there, or null when nothing of it was kept. The next
   * Checkpoint of the same Overlay has this one in its base.
   */
  integratedAs?: string | null;
}

/** The metadata of one Overlay as `store.json` holds it. */
interface OverlayRecord {
  id: string;
  label: string;
  stack: string[];
  checkpoints: string[];
  /** Idempotency keys of Checkpoints (e.g. `submit:2`), so a recovery never freezes twice. */
  keys: Record<string, string>;
  /** True between recording a Checkpoint and finishing the Overlay's reset. */
  resetPending: boolean;
  /** While the reset is pending: the git-ignored paths that move to the new upper directory. */
  carried?: string[];
  createdAt: string;
}

interface ArchivedRecord {
  archivedAt: string;
  layersRemoved: string[];
  bytesFreed: number;
  kept: string[];
}

interface State {
  version: 1;
  nextLayer: number;
  nextOverlay: number;
  nextView: number;
  nextExport: number;
  stack: string[];
  layers: Record<string, LayerRecord>;
  overlays: Record<string, OverlayRecord>;
  notes: Record<string, { createdAt: string }>;
  archived: ArchivedRecord | null;
}

/** The store root of one Session's Sandbox under the daemon's data directory. */
export function sandboxStoreRoot(home: string, sessionId: string): string {
  return path.join(home, "sessions", sessionId, "sandbox");
}

/** Where one Layer's tree lives. */
export function layerTreePath(root: string, layerId: string): string {
  return path.join(root, "layers", layerId, "tree");
}

/** Where a Checkpoint keeps its Overlay's git-ignored output for Review views. */
function ignoredTreePath(root: string, layerId: string): string {
  return path.join(root, "layers", layerId, "ignored");
}

/** Where one Overlay's fuse-overlayfs view is mounted. */
export function overlayViewPath(root: string, overlayId: string): string {
  return path.join(root, "overlays", overlayId, "view");
}

/** Where one Overlay's persistent upper directory lives. */
export function overlayUpperPath(root: string, overlayId: string): string {
  return path.join(root, "overlays", overlayId, "upper");
}

/** The `store.json` of one Sandbox store. */
export function storeFilePath(root: string): string {
  return path.join(root, "store.json");
}

const OVERLAY_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const NOTES_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function now(): string {
  return new Date().toISOString();
}

function asLayerInfo(record: LayerRecord): LayerInfo {
  return {
    id: record.id,
    kind: record.kind,
    label: record.label,
    createdAt: record.createdAt,
    base: [...record.base],
    changes: record.changes.map((change) => ({ ...change })),
    opaqueDirs: [...record.opaqueDirs],
    manifestHash: record.manifestHash,
    bytes: record.bytes,
    diskBytes: record.diskBytes,
    entries: record.entries,
  };
}

function manifestFields(manifest: Manifest): Pick<LayerRecord, "manifestHash" | "bytes" | "diskBytes" | "entries"> {
  return {
    manifestHash: manifest.hash,
    bytes: manifest.bytes,
    diskBytes: manifest.diskBytes,
    entries: manifest.entries,
  };
}

function asCheckpoint(record: LayerRecord): Checkpoint {
  return { ...asLayerInfo(record), kind: "checkpoint", origin: record.origin ?? "" };
}

/** A handle on one Overlay; its fields read the store's live metadata. */
export class OverlayHandle implements Overlay {
  #id: string;
  #record: () => OverlayRecord;
  #root: string;

  constructor(id: string, record: () => OverlayRecord, root: string) {
    this.#id = id;
    this.#record = record;
    this.#root = root;
  }

  get id(): string {
    return this.#id;
  }

  get label(): string {
    return this.#record().label;
  }

  get stack(): readonly string[] {
    return [...this.#record().stack];
  }

  get view(): string {
    return overlayViewPath(this.#root, this.#id);
  }

  get upper(): string {
    return overlayUpperPath(this.#root, this.#id);
  }

  get work(): string {
    return path.join(this.#root, "overlays", this.#id, "work");
  }

  get checkpoints(): readonly string[] {
    return [...this.#record().checkpoints];
  }
}

export interface CreateSandboxOptions {
  root: string;
  source?: SandboxSource;
  /**
   * The Operator's Import roots (ticket 07): a `host-path` source is refused
   * unless its directory is inside one of them. Read from settings at launch.
   */
  importRoots?: readonly string[];
  /**
   * Ticket 30's credential seam for a `clone` source: the git configuration
   * and environment a clone of a Git identity's repository needs (the Factory
   * passes the Session's identity). Unused by every other source.
   */
  credentials?: CloneCredentials;
}

export interface OpenSandboxOptions {
  root: string;
}

export interface CheckpointOptions {
  label?: string;
  /** Idempotency key: the same key returns the same Checkpoint. */
  key?: string;
}

export interface ReviewViewOptions {
  /** Notes directory name (e.g. `reviewer`), persisted across rounds. */
  notes?: string;
}

export interface IntegrateOptions {
  /**
   * Paths this Integration leaves out (tickets 08 and 21): a Cache path, or a
   * file matched by a `.gitignore` of a repository in the Sandbox. The Factory
   * passes one predicate for both (`isDerivedPath` plus the `.gitignore`
   * matcher); a caller that passes none excludes nothing.
   *
   * An excluded path is left out of the **Conflict check** (it can neither
   * cause one nor be named by one) **and out of the integrated Layer**: it is
   * dropped — not copied into a new top Layer — so two Subagents that both
   * build a `target/` directory never collide, and the build output never
   * reaches the Sandbox's Layers or a flattened Sandbox. A dropped deletion is
   * dropped too: nothing of the Checkpoint ever removes a file that is not in
   * the integrated Layer.
   *
   * `isDirectory` says whether the path is a directory in the Checkpoint's own
   * tree, which a `.gitignore` rule ending in `/` needs.
   */
  exclude?: (path: string, isDirectory: boolean) => boolean;
}

export interface SandboxStoreOptions {
  log?: (line: string) => void;
  /** The Operator's Import roots, for the `host-path` source (ticket 07). */
  importRoots?: readonly string[];
  /** Ticket 30's credential seam for a `clone` source (see `CreateSandboxOptions.credentials`). */
  credentials?: CloneCredentials;
  /** Stops the clone of `createSandboxAsync`. */
  signal?: AbortSignal;
  /**
   * The Environment's **Cache paths** (ticket 08), relative to the Sandbox
   * root, e.g. `target`. Nothing at or below one ever enters a Layer:
   * Factory mounts a cache view over each one inside the Agent's Container, so
   * the mount point's own directory is an artefact of the mount and not a
   * change of the Sandbox. `detectChanges`, `checkpoint`, `flatten` and `export`
   * all leave them out.
   */
  derivedPaths?: DerivedPaths;
  /**
   * Whether opening the store removes Layer directories that `store.json` does
   * not record (the leftovers of a crash). Default true. A read-only caller —
   * the storage report (ticket 14) — passes false, so measuring a Sandbox never
   * changes it.
   */
  garbageCollect?: boolean;
}

/** Open the store at an existing Sandbox root. */
export function openSandbox(options: OpenSandboxOptions, storeOptions: SandboxStoreOptions = {}): SandboxStore {
  return SandboxStore.open(options.root, storeOptions);
}

/** Create a new Sandbox store, its bottom Layer filled from a source (ticket 07). */
export function createSandbox(
  options: CreateSandboxOptions,
  storeOptions: SandboxStoreOptions = {},
): SandboxStore {
  return SandboxStore.create(
    options.root,
    options.source ?? { kind: "empty" },
    {
      ...storeOptions,
      ...(options.importRoots === undefined ? {} : { importRoots: options.importRoots }),
      ...(options.credentials === undefined ? {} : { credentials: options.credentials }),
    },
  );
}

/** `createSandbox` without holding the event loop: what a launch uses. */
export async function createSandboxAsync(
  options: CreateSandboxOptions,
  storeOptions: SandboxStoreOptions = {},
): Promise<SandboxStore> {
  return await SandboxStore.createAsync(options.root, options.source ?? { kind: "empty" }, {
    ...storeOptions,
    ...(options.importRoots === undefined ? {} : { importRoots: options.importRoots }),
    ...(options.credentials === undefined ? {} : { credentials: options.credentials }),
  });
}

/** One piece of heavy work a store operation asks its driver to run. */
interface WorkRequest {
  op: keyof StoreWork;
  args: unknown[];
}

/**
 * A store operation written once and driven two ways: in place, or with its
 * heavy work on a worker thread. State changes only between two pieces of
 * work, on the main thread; after each one the operation must check again
 * whatever it relies on, because the store may have moved on meanwhile.
 */
type Operation<T> = Generator<WorkRequest, T, unknown>;

function* work<Op extends keyof StoreWork>(op: Op, ...args: Parameters<StoreWork[Op]>): Operation<ReturnType<StoreWork[Op]>> {
  return (yield { op, args }) as ReturnType<StoreWork[Op]>;
}

/** The Sandbox store behind its interface. */
export class SandboxStore {
  readonly root: string;
  #state: State;
  #log: (line: string) => void;
  #derived: DerivedPaths;
  #openOverlays = new Map<string, OverlayHandle>();
  #views = new Map<string, ReviewView>();
  #closed = false;
  /** The per-Sandbox mutex: settles when the last queued operation is over. */
  #tail: Promise<unknown> = Promise.resolve();
  #busy = false;

  private constructor(root: string, state: State, options: SandboxStoreOptions) {
    this.root = root;
    this.#state = state;
    this.#log = options.log ?? (() => {});
    this.#derived = [...(options.derivedPaths ?? [])];
  }

  /**
   * Create a Sandbox from a source: `empty`, `clone`, `host-path` or
   * `archive` (ticket 07). The source fills the bottom Layer, which is then
   * an ordinary immutable Layer: nothing else about the store changes. A
   * source that cannot be used throws and leaves no store behind.
   */
  static create(root: string, source: SandboxSource, options: SandboxStoreOptions = {}): SandboxStore {
    const { store, base, tree, undo } = SandboxStore.#begin(root, source, options);
    try {
      applySandboxSource(source, tree, options);
      store.#finishBase(base, manifestOf(tree));
    } catch (error) {
      undo();
      throw error;
    }
    return store;
  }

  /**
   * `create` without holding the event loop: a clone runs as its own process
   * and every other source is copied and hashed on a worker thread.
   */
  static async createAsync(root: string, source: SandboxSource, options: SandboxStoreOptions = {}): Promise<SandboxStore> {
    const { store, base, tree, undo } = SandboxStore.#begin(root, source, options);
    try {
      let manifest: Manifest;
      if (source.kind === "clone") {
        await cloneSource(source, tree, options);
        manifest = await offload("manifest", [tree]);
      } else {
        const filled = await offload("fillBase", [source, tree, options.importRoots ?? []]);
        for (const line of filled.log) options.log?.(line);
        manifest = filled.manifest;
      }
      store.#finishBase(base, manifest);
    } catch (error) {
      undo();
      throw error;
    }
    return store;
  }

  /** Lay out a new store around an empty base Layer; `undo` leaves nothing behind. */
  static #begin(
    root: string,
    source: SandboxSource,
    options: SandboxStoreOptions,
  ): { store: SandboxStore; base: LayerRecord; tree: string; undo: () => void } {
    const resolved = path.resolve(root);
    if (fs.existsSync(storeFilePath(resolved))) {
      throw new SandboxError("already_exists", `a Sandbox store already exists at ${resolved}`);
    }
    const existedBefore = fs.existsSync(resolved);
    const baseId = "L0001";
    const layerDir = path.join(resolved, "layers", baseId);
    fs.mkdirSync(layerDir, { recursive: true, mode: 0o700 });
    const base: LayerRecord = {
      id: baseId,
      kind: "base",
      label: source.kind === "empty" ? "base" : `base (${source.kind})`,
      createdAt: now(),
      base: [],
      changes: [],
      opaqueDirs: [],
      manifestHash: "",
      bytes: 0,
      diskBytes: 0,
      entries: 0,
    };
    const state: State = {
      version: 1,
      nextLayer: 2,
      nextOverlay: 1,
      nextView: 1,
      nextExport: 1,
      stack: [baseId],
      layers: { [baseId]: base },
      overlays: {},
      notes: {},
      archived: null,
    };
    return {
      store: new SandboxStore(resolved, state, options),
      base,
      tree: layerTreePath(resolved, baseId),
      undo: () => {
        removeTree(layerDir);
        if (!existedBefore) removeTree(resolved);
      },
    };
  }

  #finishBase(base: LayerRecord, manifest: Manifest): void {
    base.manifestHash = manifest.hash;
    base.bytes = manifest.bytes;
    base.diskBytes = manifest.diskBytes;
    base.entries = manifest.entries;
    this.#persist();
  }

  /** Open an existing Sandbox store; unreferenced leftovers of a crash are removed. */
  static open(root: string, options: SandboxStoreOptions = {}): SandboxStore {
    const resolved = path.resolve(root);
    let raw: string;
    try {
      raw = fs.readFileSync(storeFilePath(resolved), "utf8");
    } catch (error) {
      throw new SandboxError("not_found", `no Sandbox store at ${resolved}: ${errorMessage(error)}`);
    }
    let parsed: State;
    try {
      parsed = JSON.parse(raw) as State;
    } catch (error) {
      throw new SandboxError("io_error", `the Sandbox store at ${resolved} is corrupt: ${errorMessage(error)}`);
    }
    if (parsed.version !== 1 || !Array.isArray(parsed.stack) || typeof parsed.layers !== "object") {
      throw new SandboxError("io_error", `the Sandbox store at ${resolved} has an unknown shape or version`);
    }
    // Defaults for fields a later ticket may add.
    parsed.notes ??= {};
    parsed.overlays ??= {};
    parsed.archived ??= null;
    parsed.nextLayer ??= Object.keys(parsed.layers).length + 1;
    parsed.nextOverlay ??= 1;
    parsed.nextView ??= 1;
    parsed.nextExport ??= 1;
    const store = new SandboxStore(resolved, parsed, options);
    if (options.garbageCollect !== false) store.#collectGarbage();
    return store;
  }

  // -------------------------------------------------------------------------
  // Layers and the stack
  // -------------------------------------------------------------------------

  /** The Layer ids of the Sandbox stack, bottom -> top. */
  stack(): string[] {
    return [...this.#state.stack];
  }

  /** One Layer's metadata, or null when there is no such Layer. */
  getLayer(id: string): LayerInfo | null {
    const record = this.#state.layers[id];
    return record === undefined ? null : asLayerInfo(record);
  }

  /**
   * The Layer trees behind a stack of Layer ids **top first** — the order
   * `readStackPath` and `ignoreRulesOfLayers` take — for reading paths on the
   * host without mounting a view (ticket 21: the Integration's `.gitignore`
   * matcher and the Conflict report read a few files out of a stack). Note
   * that `stack()` is bottom first: reverse it, or the bottom Layer wins.
   * Reads nothing and changes nothing.
   */
  lowersOf(ids: readonly string[]): LowerLayer[] {
    return this.#lowersOf(ids);
  }

  /** One Checkpoint's metadata. */
  checkpointInfo(id: string): Checkpoint {
    const record = this.#recordOf(id);
    return asCheckpoint(record);
  }

  #recordOf(id: string): LayerRecord {
    const record = this.#state.layers[id];
    if (record === undefined) throw new SandboxError("not_found", `no such Layer in this Sandbox: ${id}`);
    return record;
  }

  /** Run an operation to its end in place, holding the event loop. */
  #runNow<T>(operation: Operation<T>): T {
    this.#assertOpen();
    if (this.#busy) {
      throw new SandboxError("invalid_argument", "another operation of this Sandbox is still running on a worker thread");
    }
    let step = operation.next();
    while (step.done !== true) {
      let value: unknown;
      try {
        value = (STORE_WORK[step.value.op] as (...args: unknown[]) => unknown)(...step.value.args);
      } catch (error) {
        step = operation.throw(error);
        continue;
      }
      step = operation.next(value);
    }
    return step.value;
  }

  /** Run an operation with its heavy work on a worker thread, after the ones queued before it. */
  #runQueued<T>(start: () => Operation<T>): Promise<T> {
    const drive = async (): Promise<T> => {
      this.#assertOpen();
      this.#busy = true;
      try {
        const operation = start();
        let step = operation.next();
        while (step.done !== true) {
          let value: unknown;
          try {
            value = await offload(step.value.op, step.value.args as never);
            this.#assertOpen();
          } catch (error) {
            step = operation.throw(error);
            continue;
          }
          step = operation.next(value);
        }
        return step.value;
      } finally {
        this.#busy = false;
      }
    };
    const result = this.#tail.then(drive);
    this.#tail = result.catch(() => undefined);
    return result;
  }

  #assertOpen(): void {
    if (this.#closed) throw new SandboxError("invalid_argument", "the Sandbox store was closed");
  }

  #persist(): void {
    const file = storeFilePath(this.root);
    const tmp = `${file}.tmp-${crypto.randomBytes(4).toString("hex")}`;
    const data = JSON.stringify(this.#state, null, 2);
    const fd = fs.openSync(tmp, "w", 0o600);
    try {
      fs.writeSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  }

  /**
   * Remove Layer directories that `store.json` does not record: a crash
   * between writing a frozen Layer's directory and recording it leaves one.
   * Recorded Layers stay, whether they are in the stack or a Checkpoint
   * waiting to be integrated (Checkpoints outlive the Overlay that made them).
   */
  #collectGarbage(): void {
    const layersDir = path.join(this.root, "layers");
    let dirs: string[] = [];
    try {
      dirs = fs.readdirSync(layersDir);
    } catch {
      return;
    }
    for (const id of dirs) {
      if (this.#state.layers[id] !== undefined) continue;
      removeTree(path.join(layersDir, id));
      this.#log(`sandbox ${this.root}: removed unreferenced Layer ${id} left by a crash`);
    }
  }

  #layerTrees(ids: readonly string[]): string[] {
    if (ids.length > MAX_STACK_LAYERS) {
      throw new SandboxError(
        "invalid_argument",
        `a view cannot stack ${ids.length} Layers: kernel overlayfs is capped at ${MAX_STACK_LAYERS} ` +
          "(OVL_MAX_STACK). Flatten at a safe point before approaching the limit",
      );
    }
    return ids.map((id) => {
      this.#recordOf(id);
      const tree = layerTreePath(this.root, id);
      if (!fs.existsSync(tree)) {
        throw new SandboxError("io_error", `Layer ${id} is recorded but its tree is missing (${tree})`);
      }
      return tree;
    });
  }

  /** A stack of Layer ids (bottom first) as path lookups take it: top first. */
  #topFirst(stack: readonly string[]): LowerLayer[] {
    return this.#lowersOf([...stack].reverse());
  }

  #lowersOf(ids: readonly string[]): LowerLayer[] {
    return ids.map((id) => {
      const record = this.#recordOf(id);
      return {
        id,
        tree: layerTreePath(this.root, id),
        opaqueDirs: new Set(record.opaqueDirs),
      };
    });
  }

  // -------------------------------------------------------------------------
  // Overlays
  // -------------------------------------------------------------------------

  /**
   * Open an Overlay: a private writable view over the current stack (or over
   * `base`). With `id`, an Overlay recorded earlier is resumed: its persistent
   * upper directory and recorded stack come back, which is how a restarted
   * Factory continues a worker where it stopped.
   */
  openOverlay(options: string | OpenOverlayOptions = {}): Overlay {
    this.#assertOpen();
    const spec: OpenOverlayOptions = typeof options === "string" ? { id: options } : options;
    const existingHandle = spec.id === undefined ? undefined : this.#openOverlays.get(spec.id);
    if (existingHandle !== undefined) {
      // A Checkpoint whose reset failed half-way left the view unmounted.
      const open = this.#state.overlays[existingHandle.id];
      if (open?.resetPending === true) removeTree(this.#resetOverlay(open));
      return existingHandle;
    }

    let id = spec.id;
    if (id === undefined) {
      do {
        id = `ov${this.#state.nextOverlay}`;
        this.#state.nextOverlay += 1;
      } while (this.#state.overlays[id] !== undefined);
    } else if (!OVERLAY_NAME.test(id)) {
      throw new SandboxError("invalid_argument", `invalid Overlay id: ${JSON.stringify(id)}`);
    }

    const view = overlayViewPath(this.root, id);
    const upper = overlayUpperPath(this.root, id);
    const work = path.join(this.root, "overlays", id, "work");
    let record = this.#state.overlays[id];

    if (record === undefined) {
      const stack = spec.base === undefined ? [...this.#state.stack] : [...spec.base];
      const trees = this.#layerTrees(stack);
      mountView(trees, upper, work, view);
      record = {
        id,
        label: spec.label ?? id,
        stack,
        checkpoints: [],
        keys: {},
        resetPending: false,
        createdAt: now(),
      };
      this.#state.overlays[id] = record;
      this.#persist();
    } else if (record.resetPending) {
      // A Checkpoint was recorded but the Overlay's reset did not finish.
      removeTree(this.#resetOverlay(record));
    } else if (isMounted(view)) {
      // A view that is already mounted is reused as it is (ticket 24): it was
      // kept across a restart because a background Job is still running in a
      // Container bound to it, and unmounting it would pull the Sandbox out
      // from under that Container. The upper directory still holds the work.
    } else {
      // Mount fresh from the recorded stack; the upper directory keeps the work.
      mountView(this.#layerTrees(record.stack), upper, work, view);
    }

    const handle = new OverlayHandle(id, () => {
      const current = this.#state.overlays[id];
      if (current === undefined) throw new SandboxError("not_found", `the Overlay ${id} was discarded`);
      return current;
    }, this.root);
    this.#openOverlays.set(id, handle);
    return handle;
  }

  /**
   * Give an Overlay a fresh upper directory over its recorded stack, holding
   * only the git-ignored paths its last Checkpoint left behind. Every step can
   * be repeated, so a crash in the middle is finished by the next open. The
   * caller removes the returned directory, which can take long.
   */
  #resetOverlay(record: OverlayRecord): string {
    const view = overlayViewPath(this.root, record.id);
    const upper = overlayUpperPath(this.root, record.id);
    const work = path.join(this.root, "overlays", record.id, "work");
    const old = path.join(this.root, "overlays", record.id, "old");
    unmountView(view);
    if (!fs.existsSync(old)) {
      if (fs.existsSync(upper)) fs.renameSync(upper, old);
      else fs.mkdirSync(old, { recursive: true, mode: 0o700 });
    }
    fs.mkdirSync(upper, { recursive: true, mode: 0o700 });
    fs.chmodSync(upper, fs.statSync(old).mode & 0o7777);
    moveIgnored(old, upper, record.carried ?? []);
    const tmp = path.join(this.root, "tmp");
    fs.mkdirSync(tmp, { recursive: true, mode: 0o700 });
    const trash = path.join(tmp, `reset-${record.id}-${crypto.randomBytes(4).toString("hex")}`);
    fs.renameSync(old, trash);
    emptyDir(work);
    mountView(this.#layerTrees(record.stack), upper, work, view);
    record.resetPending = false;
    delete record.carried;
    this.#persist();
    return trash;
  }

  // -------------------------------------------------------------------------
  // Checkpoints
  // -------------------------------------------------------------------------

  /**
   * The Checkpoint an Overlay has already recorded for a key, or null when
   * there is none yet (ticket 24): a replayed key freezes nothing and leaves
   * the Overlay's view alone, so a Container that is up — kept across a
   * restart for a running Job — is not removed for it.
   */
  checkpointForKey(overlay: Overlay | string, key: string): Checkpoint | null {
    this.#assertOpen();
    const overlayId = typeof overlay === "string" ? overlay : overlay.id;
    const record = this.#state.overlays[overlayId];
    if (record === undefined) return null;
    const existing = record.keys[key];
    return existing === undefined ? null : asCheckpoint(this.#recordOf(existing));
  }

  /**
   * Freeze an Overlay's delta into a Checkpoint: an immutable delta Layer in
   * canonical kernel format, with a manifest hash. The Overlay is then reset
   * to an empty upper over its own Checkpoint, so the worker keeps its work
   * and the next Checkpoint holds only what changed after this one.
   *
   * The caller must make sure no Container uses the Overlay's view (it is
   * unmounted and remounted here). With `key`, calling again with the same
   * key returns the same Checkpoint instead of freezing twice (recovery).
   */
  checkpoint(overlay: Overlay | string, options: CheckpointOptions = {}): Checkpoint {
    return this.#runNow(this.#checkpoint(overlay, options));
  }

  /** `checkpoint` with the copying and hashing on a worker thread. */
  async checkpointAsync(overlay: Overlay | string, options: CheckpointOptions = {}): Promise<Checkpoint> {
    return await this.#runQueued(() => this.#checkpoint(overlay, options));
  }

  *#checkpoint(overlay: Overlay | string, options: CheckpointOptions): Operation<Checkpoint> {
    const overlayId = typeof overlay === "string" ? overlay : overlay.id;
    const record = this.#state.overlays[overlayId];
    if (record === undefined) throw new SandboxError("not_found", `no such Overlay: ${overlayId}`);
    const key = options.key;
    const existing = key === undefined ? undefined : record.keys[key];
    if (existing !== undefined) return asCheckpoint(this.#recordOf(existing));
    if (!this.#openOverlays.has(overlayId)) {
      // Make sure the view belongs to this store process and the stack is mounted.
      this.openOverlay({ id: overlayId });
    }

    const layerId = this.#nextLayerId();
    const tmpDir = path.join(this.root, "tmp", `freeze-${layerId}-${crypto.randomBytes(4).toString("hex")}`);
    const tmpTree = path.join(tmpDir, "tree");
    const tmpIgnored = path.join(tmpDir, "ignored");
    let old: string;
    let entries: number;
    let changed: number;
    let ignored: number;
    try {
      const frozen = yield* work(
        "freeze",
        overlayUpperPath(this.root, overlayId),
        tmpTree,
        tmpIgnored,
        this.#topFirst(record.stack),
        layerId,
        this.#derived,
      );
      if (this.#state.overlays[overlayId] !== record) {
        throw new SandboxError("not_found", `the Overlay ${overlayId} was discarded while it was being frozen`);
      }
      entries = frozen.copied.entries;
      changed = frozen.changes.length;
      ignored = frozen.ignored.length;
      for (const note of frozen.notes) this.#log(`sandbox ${this.root}: Checkpoint ${layerId}: ${note}`);
      this.#adoptLayer(tmpTree, {
        id: layerId,
        kind: "checkpoint",
        label: options.label ?? `checkpoint ${layerId}`,
        createdAt: now(),
        base: [...record.stack],
        changes: frozen.changes,
        opaqueDirs: frozen.copied.opaqueDirs,
        ...manifestFields(frozen.manifest),
        origin: overlayId,
      });
      if (fs.existsSync(tmpIgnored)) fs.renameSync(tmpIgnored, ignoredTreePath(this.root, layerId));
      // Only the newest Checkpoint is reviewed: the older ones' copies go.
      record.checkpoints.forEach((id, index) => this.#retireIgnored(id, path.join(tmpDir, `retired-${index}`)));
      record.stack = [...record.stack, layerId];
      record.checkpoints = [...record.checkpoints, layerId];
      if (key !== undefined) record.keys[key] = layerId;
      record.resetPending = true;
      record.carried = frozen.ignored;
      this.#persist();
      // Reset the Overlay over its own Checkpoint: a fresh, empty upper directory.
      old = this.#resetOverlay(record);
    } catch (error) {
      removeTree(tmpDir);
      throw error;
    }
    this.#log(
      `sandbox ${this.root}: froze Overlay ${overlayId} into Checkpoint ${layerId} ` +
        `(${entries} entries, ${changed} changed paths` +
        `${ignored === 0 ? "" : `, ${ignored} git-ignored left out`}); the Overlay was reset over it`,
    );
    const checkpoint = asCheckpoint(this.#recordOf(layerId));
    yield* this.#removeLeftovers([tmpDir, old]);
    return checkpoint;
  }

  /** Move a Checkpoint's copy of ignored output away, unless a Review view shows it. */
  #retireIgnored(layerId: string, to: string): void {
    if ([...this.#views.values()].some((view) => view.checkpointId === layerId)) return;
    const tree = ignoredTreePath(this.root, layerId);
    if (fs.existsSync(tree)) fs.renameSync(tree, to);
  }

  #nextLayerId(): string {
    return `L${String(this.#state.nextLayer).padStart(4, "0")}`;
  }

  /** Move a finished tree into place as a Layer and record it; the caller persists. */
  #adoptLayer(tree: string, record: LayerRecord): void {
    const layerDir = path.join(this.root, "layers", record.id);
    if (fs.existsSync(layerDir)) removeTree(layerDir);
    fs.mkdirSync(layerDir, { recursive: true, mode: 0o700 });
    fs.renameSync(tree, layerTreePath(this.root, record.id));
    this.#state.layers[record.id] = record;
    this.#state.nextLayer += 1;
  }

  /**
   * Delete what a finished operation left behind. The operation is already
   * recorded, so a failure here is logged and never fails it: the next start
   * removes the leftovers.
   */
  *#removeLeftovers(dirs: readonly string[]): Operation<void> {
    try {
      yield* work("remove", dirs);
    } catch (error) {
      this.#log(`sandbox ${this.root}: could not remove leftovers: ${errorMessage(error)}`);
    }
  }

  /**
   * Fast-forward Integration: append a Checkpoint as the new top Layer when
   * none of its changed paths (including deletions and opaque directories)
   * overlaps a path changed by a Layer added above its base. Otherwise
   * nothing is applied and the conflicting paths come back.
   *
   * Idempotent: integrating a Checkpoint that is already in the stack is
   * `applied` and changes nothing. No content is ever combined.
   *
   * `options.exclude` leaves paths out of both the Conflict check and the
   * integrated Layer (ticket 21): when any change of the Checkpoint is
   * excluded, the Layer that becomes the new top is a **filtered copy** of the
   * Checkpoint holding only its kept changes, and a Checkpoint whose every
   * change is excluded adds no Layer at all (it is `applied`, and the Sandbox
   * is unchanged). The Checkpoint itself is untouched — it is immutable, and a
   * Review view of it still shows what its Agent produced.
   */
  integrate(checkpoint: Checkpoint | string, options: IntegrateOptions = {}): IntegrationResult {
    return this.#runNow(this.#integrate(checkpoint, options.exclude ?? (() => false)));
  }

  /**
   * `integrate` with its work on a worker thread, leaving out what the Factory
   * always leaves out: the store's Cache paths, and every file matched by a
   * `.gitignore` of a repository in the tree the Checkpoint would leave behind
   * (so a `.gitignore` the Checkpoint itself adds, changes or deletes counts).
   *
   * With `freshTimes`, the files of a Checkpoint that was overtaken (another one
   * was integrated since its base) get the current time as their mtime. Build
   * output made without them (a shared cache) must not look newer than they are.
   */
  async integrateAsync(
    checkpoint: Checkpoint | string,
    options: { freshTimes?: boolean } = {},
  ): Promise<IntegrationResult> {
    return await this.#runQueued(() => this.#integrate(checkpoint, "rules", options.freshTimes === true));
  }

  *#integrate(
    checkpoint: Checkpoint | string,
    exclude: ExcludePath | "rules",
    freshTimes = false,
  ): Operation<IntegrationResult> {
    const cpId = typeof checkpoint === "string" ? checkpoint : checkpoint.id;
    const record = this.#recordOf(cpId);
    if (record.kind !== "checkpoint") {
      throw new SandboxError("invalid_argument", `only a Checkpoint can be integrated (${cpId} is a ${record.kind} Layer)`);
    }
    const stack = [...this.#state.stack];
    if (stack.includes(cpId) || record.integratedAs !== undefined) {
      const standsFor = record.integratedAs ?? cpId;
      return { status: "applied", layer: asLayerInfo(this.#recordOf(standsFor)), asIs: false };
    }
    const base = record.base.flatMap((id) => {
      const standsFor = this.#recordOf(id).integratedAs;
      return standsFor === undefined ? [id] : standsFor === null ? [] : [standsFor];
    });
    // A stack that no longer starts with the base was flattened or reordered since.
    const isPrefix = base.length <= stack.length && base.every((id, index) => stack[index] === id);
    const overtaken = stack.length > base.length;
    const layerOf = (id: string) => ({ tree: layerTreePath(this.root, id), changes: this.#recordOf(id).changes });
    const input = {
      checkpoint: layerOf(cpId),
      above: isPrefix ? stack.slice(base.length).map(layerOf) : null,
    };
    let plan: IntegrationPlan;
    if (exclude === "rules") {
      const planned = yield* work("planIntegration", input, {
        derived: this.#derived,
        ignoreFrom: this.#topFirst([...stack, cpId]),
      });
      plan = planned.plan;
      if (planned.ruleError !== null) {
        this.#log(
          `sandbox ${this.root}: could not read the .gitignore rules for Checkpoint ${cpId}: ${planned.ruleError}; ` +
            "only Cache paths are excluded from this Integration",
        );
      }
    } else {
      plan = planIntegration(input, exclude);
    }
    if (plan.kind === "conflict") return { status: "conflict", checkpointId: cpId, paths: plan.paths };

    // Everything kept: the Checkpoint becomes the new top Layer as it is.
    const touch = freshTimes && overtaken;
    if (plan.kind === "whole" && !touch) {
      this.#assertStack(stack);
      this.#state.stack.push(cpId);
      this.#persist();
      this.#log(`sandbox ${this.root}: integrated Checkpoint ${cpId} as the new top Layer`);
      return { status: "applied", layer: asLayerInfo(record), asIs: !overtaken };
    }
    // Some changes are excluded: the new top Layer holds only the kept ones.
    const { kept, dropped } = plan.kind === "whole" ? { kept: record.changes, dropped: 0 } : plan;
    if (kept.length === 0) {
      record.integratedAs = null;
      this.#persist();
      this.#log(
        `sandbox ${this.root}: integrated Checkpoint ${cpId}: all ${dropped} of its changed paths are excluded ` +
          "(Cache paths or files matched by .gitignore); nothing was added to the stack",
      );
      return { status: "applied", layer: asLayerInfo(record), asIs: false };
    }
    const newId = this.#nextLayerId();
    const tmpDir = path.join(this.root, "tmp", `integrate-${newId}-${crypto.randomBytes(4).toString("hex")}`);
    const tmpTree = path.join(tmpDir, "tree");
    try {
      const filtered = yield* work(
        "filterLayer",
        layerTreePath(this.root, cpId),
        tmpTree,
        kept.map((change) => change.path),
        newId,
        touch,
      );
      this.#assertStack(stack);
      const integrated: LayerRecord = {
        id: newId,
        kind: "checkpoint",
        label:
          dropped === 0
            ? record.label
            : `${record.label} (integrated without ${dropped} excluded path${dropped === 1 ? "" : "s"})`,
        createdAt: now(),
        base: [...record.base],
        changes: kept.map((change) => ({ ...change })),
        opaqueDirs: filtered.opaqueDirs,
        ...manifestFields(filtered.manifest),
        ...(record.origin === undefined ? {} : { origin: record.origin }),
      };
      this.#adoptLayer(tmpTree, integrated);
      this.#state.stack.push(newId);
      record.integratedAs = newId;
      this.#persist();
      this.#log(
        `sandbox ${this.root}: integrated Checkpoint ${cpId} as ${newId} without ${dropped} excluded ` +
          `path${dropped === 1 ? "" : "s"} (${kept.length} kept)`,
      );
      return { status: "applied", layer: asLayerInfo(integrated), asIs: false };
    } finally {
      removeTree(tmpDir);
    }
  }

  /** The stack an operation decided on must still be the stack when it is applied. */
  #assertStack(expected: readonly string[]): void {
    const stack = this.#state.stack;
    if (stack.length !== expected.length || stack.some((id, index) => id !== expected[index])) {
      throw new SandboxError("io_error", "the Sandbox's Layers changed while an operation was running on them");
    }
  }

  // -------------------------------------------------------------------------
  // Review views and Notes
  // -------------------------------------------------------------------------

  /**
   * Mount a fresh Review view on a Checkpoint: a new fuse-overlayfs view with
   * a throw-away upper directory over the Checkpoint's stack. Its writes are
   * visible only inside the view and are discarded with it; the Checkpoint is
   * untouched. The persistent Notes directory survives rounds.
   */
  openReviewView(checkpoint: Checkpoint | string, options: ReviewViewOptions = {}): ReviewView {
    this.#assertOpen();
    const cpId = typeof checkpoint === "string" ? checkpoint : checkpoint.id;
    const record = this.#recordOf(cpId);
    const stack = [...record.base, cpId];
    const trees = this.#layerTrees(stack);
    const ignored = ignoredTreePath(this.root, cpId);
    if (fs.existsSync(ignored)) trees.push(ignored);
    const viewId = `V${String(this.#state.nextView).padStart(4, "0")}`;
    this.#state.nextView += 1;
    const base = path.join(this.root, "views", viewId);
    const upper = path.join(base, "upper");
    const work = path.join(base, "work");
    const view = path.join(base, "view");
    let notes: string | null = null;
    try {
      if (options.notes !== undefined) notes = this.openNotes(options.notes);
      mountView(trees, upper, work, view);
    } catch (error) {
      removeTree(base);
      throw error;
    }
    this.#persist();
    const info: ReviewView = { id: viewId, checkpointId: cpId, view, upper, work, stack, notes };
    this.#views.set(viewId, info);
    return info;
  }

  /** Discard a Review view: unmount it and delete its upper, work and view directories. */
  discardView(view: ReviewView | string): void {
    const viewId = typeof view === "string" ? view : view.id;
    const known = this.#views.get(viewId);
    const dir = path.join(this.root, "views", viewId);
    const mountedAt = known?.view ?? path.join(dir, "view");
    if (!known && !fs.existsSync(dir) && !isMounted(mountedAt)) return;
    unmountView(mountedAt);
    removeTree(dir);
    this.#views.delete(viewId);
  }

  /** Create (or reuse) a Notes directory under the store: persistent reviewer scratch. */
  openNotes(name: string): string {
    this.#assertOpen();
    if (!NOTES_NAME.test(name)) {
      throw new SandboxError("invalid_argument", `invalid Notes name: ${JSON.stringify(name)}`);
    }
    const dir = path.join(this.root, "notes", name);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (this.#state.notes[name] === undefined) {
      this.#state.notes[name] = { createdAt: now() };
      this.#persist();
    }
    return dir;
  }

  /** Host path of a Notes directory if it exists. */
  notesPath(name: string): string | null {
    if (!NOTES_NAME.test(name)) return null;
    const dir = path.join(this.root, "notes", name);
    return fs.existsSync(dir) ? dir : null;
  }

  /** Delete a reviewer's Notes: called when the subagent it reviews is accepted. */
  deleteNotes(name: string): boolean {
    this.#assertOpen();
    if (!NOTES_NAME.test(name)) {
      throw new SandboxError("invalid_argument", `invalid Notes name: ${JSON.stringify(name)}`);
    }
    const dir = path.join(this.root, "notes", name);
    const existed = fs.existsSync(dir);
    if (existed) removeTree(dir);
    if (this.#state.notes[name] !== undefined) {
      delete this.#state.notes[name];
      this.#persist();
    }
    return existed;
  }

  // -------------------------------------------------------------------------
  // Flatten
  // -------------------------------------------------------------------------

  /**
   * Flatten the stack into one clean Layer: only at a safe point with no
   * Overlay, Review view or other view mounted. The combined content is
   * written once into a new Layer with no whiteout nodes, no helper names and
   * no overlay metadata; the Layers it replaces are dropped.
   */
  flatten(): FlattenResult {
    return this.#runNow(this.#flatten());
  }

  /** `flatten` with the copying and hashing on a worker thread. */
  async flattenAsync(): Promise<FlattenResult> {
    return await this.#runQueued(() => this.#flatten());
  }

  #assertNoViews(): void {
    const openViews = [...this.#views.keys()];
    const openOverlays = [...this.#openOverlays.keys()];
    if (openViews.length > 0 || openOverlays.length > 0) {
      throw new SandboxError(
        "views_mounted",
        `flatten needs a safe point: close every Overlay and Review view first ` +
          `(open Overlays: [${openOverlays.join(", ")}], open views: [${openViews.join(", ")}])`,
      );
    }
  }

  *#flatten(): Operation<FlattenResult> {
    const stack = [...this.#state.stack];
    if (stack.length === 0) {
      throw new SandboxError("invalid_argument", "the Sandbox has no Layers to flatten (it was archived)");
    }
    this.#assertNoViews();
    const mounts = mountsUnder(this.root);
    if (mounts.length > 0) {
      throw new SandboxError(
        "views_mounted",
        `flatten needs a safe point with no view mounted, but these mounts are still up: ` +
          mounts.map((mount) => mount.mountPoint).join(", "),
      );
    }

    const tmpDir = path.join(this.root, "tmp", `flatten-${crypto.randomBytes(4).toString("hex")}`);
    const tmpTree = path.join(tmpDir, "tree");
    const newId = this.#nextLayerId();
    let removedLayers: string[];
    let record: LayerRecord;
    try {
      const flat = yield* work("flatten", this.#layerTrees(stack), tmpDir, tmpTree, this.#derived);
      // The Layers below are about to be deleted: nothing may have been opened on them meanwhile.
      this.#assertStack(stack);
      this.#assertNoViews();
      removedLayers = Object.keys(this.#state.layers);
      record = {
        id: newId,
        kind: "flattened",
        label: "flattened",
        createdAt: now(),
        base: [],
        changes: flat.changes,
        opaqueDirs: [],
        ...manifestFields(flat.manifest),
      };
      this.#adoptLayer(tmpTree, record);
      this.#state.layers = { [newId]: record };
      this.#state.stack = [newId];
      this.#state.overlays = {};
      this.#persist();
      // Moved aside at once: a later Overlay or view uses the same directories.
      for (const name of ["overlays", "views"]) {
        const dir = path.join(this.root, name);
        if (fs.existsSync(dir)) fs.renameSync(dir, path.join(tmpDir, name));
      }
      this.#log(
        `sandbox ${this.root}: flattened ${removedLayers.length + 1} Layers into ${newId} ` +
          `(${flat.entries} entries, ${flat.manifest.bytes} bytes)`,
      );
    } catch (error) {
      removeTree(tmpDir);
      throw error;
    }
    // The replaced Layers are gone from the stack, so their directories go too.
    yield* this.#removeLeftovers([
      ...removedLayers.map((id) => path.join(this.root, "layers", id)),
      tmpDir,
    ]);
    return { layer: asLayerInfo(record), removedLayers };
  }

  // -------------------------------------------------------------------------
  // Usage and integrity
  // -------------------------------------------------------------------------

  /** The size of each Layer, measured on disk right now. */
  layerUsage(): LayerUsage[] {
    const layers: LayerUsage[] = [];
    const layersDir = path.join(this.root, "layers");
    let layerDirs: string[] = [];
    try {
      layerDirs = fs.readdirSync(layersDir).sort();
    } catch {
      layerDirs = [];
    }
    for (const id of layerDirs) {
      const record = this.#state.layers[id];
      const measured = measureDir(layerTreePath(this.root, id));
      layers.push({
        id,
        kind: record?.kind ?? "base",
        inStack: this.#state.stack.includes(id),
        bytes: measured.bytes,
        diskBytes: measured.diskBytes,
        entries: measured.entries,
      });
    }
    return layers;
  }

  /** Per-Layer and total sizes of the store, measured on disk right now. */
  usage(): SandboxUsage {
    const layers = this.layerUsage();
    let stackBytes = 0;
    let stackDiskBytes = 0;
    let checkpointBytes = 0;
    let checkpointDiskBytes = 0;
    for (const layer of layers) {
      if (layer.inStack) {
        stackBytes += layer.bytes;
        stackDiskBytes += layer.diskBytes;
      } else {
        checkpointBytes += layer.bytes;
        checkpointDiskBytes += layer.diskBytes;
      }
    }

    const measureOverlays = (dir: string): { bytes: number; diskBytes: number } => {
      let bytes = 0;
      let diskBytes = 0;
      let names: string[] = [];
      try {
        names = fs.readdirSync(dir);
      } catch {
        return { bytes: 0, diskBytes: 0 };
      }
      // Never walk a mounted view directory: measure the upper and work dirs only.
      for (const name of names) {
        for (const part of ["upper", "work"]) {
          const measured = measureDir(path.join(dir, name, part));
          bytes += measured.bytes;
          diskBytes += measured.diskBytes;
        }
      }
      return { bytes, diskBytes };
    };
    const overlayDirs = measureOverlays(path.join(this.root, "overlays"));
    const viewBytes = measureReviewViews(this.root);
    const notes = measureDir(path.join(this.root, "notes"));
    const exports = measureDir(path.join(this.root, "exports"));

    return {
      layers,
      stackBytes,
      stackDiskBytes,
      checkpointBytes,
      checkpointDiskBytes,
      overlayBytes: overlayDirs.bytes,
      overlayDiskBytes: overlayDirs.diskBytes,
      viewBytes: viewBytes.bytes,
      viewDiskBytes: viewBytes.diskBytes,
      notesBytes: notes.bytes,
      notesDiskBytes: notes.diskBytes,
      exportsBytes: exports.bytes,
      exportsDiskBytes: exports.diskBytes,
      totalBytes:
        stackBytes +
        checkpointBytes +
        overlayDirs.bytes +
        viewBytes.bytes +
        notes.bytes +
        exports.bytes,
      totalDiskBytes:
        stackDiskBytes +
        checkpointDiskBytes +
        overlayDirs.diskBytes +
        viewBytes.diskBytes +
        notes.diskBytes +
        exports.diskBytes,
    };
  }

  /** Recompute a Layer's manifest and compare it with the recorded hash. */
  verifyLayer(id: string): LayerVerification {
    const record = this.#state.layers[id];
    if (record === undefined) throw new SandboxError("not_found", `no such Layer in this Sandbox: ${id}`);
    const tree = layerTreePath(this.root, id);
    if (!fs.existsSync(tree)) return { id, ok: false, expected: record.manifestHash, actual: null };
    const actual = manifestOf(tree).hash;
    return { id, ok: actual === record.manifestHash, expected: record.manifestHash, actual };
  }

  /** Verify every recorded Layer's manifest. */
  verifyLayers(): LayerVerification[] {
    return Object.keys(this.#state.layers).map((id) => this.verifyLayer(id));
  }

  // -------------------------------------------------------------------------
  // Export
  // -------------------------------------------------------------------------

  /**
   * Export the current Sandbox stack as a deterministic tar archive under
   * `<root>/exports/`. The combined content is mounted read-write in a
   * throw-away view (nothing is written to it), archived with fixed mtimes and
   * ownership, and the view is discarded. Ticket 07 adds importing it back,
   * the HTTP download and the other sources.
   */
  export(): ExportResult {
    this.#assertOpen();
    if (this.#state.stack.length === 0) {
      throw new SandboxError("invalid_argument", "the Sandbox has no Layers to export (it was archived)");
    }
    const trees = this.#layerTrees(this.#state.stack);
    const tmpDir = path.join(this.root, "tmp", `export-${crypto.randomBytes(4).toString("hex")}`);
    const view = path.join(tmpDir, "view");
    const fileName = `export-${String(this.#state.nextExport).padStart(4, "0")}.tar`;
    this.#state.nextExport += 1;
    this.#persist();
    const file = path.join(this.root, "exports", fileName);
    try {
      mountView(trees, path.join(tmpDir, "upper"), path.join(tmpDir, "work"), view);
      let written: { bytes: number; sha256: string; entries: number };
      try {
        written = writeTarFile(view, file);
      } finally {
        unmountView(view);
      }
      return {
        format: "tar",
        file,
        relative: path.relative(this.root, file),
        bytes: written.bytes,
        sha256: written.sha256,
        entries: written.entries,
      };
    } finally {
      removeTree(tmpDir);
    }
  }

  // -------------------------------------------------------------------------
  // Git hazards
  // -------------------------------------------------------------------------

  /**
   * Scan every git repository in the current Sandbox for hazards: uncommitted
   * changes, commits not pushed to any remote, local-only branches and
   * stashes. Runs host `git` against a throw-away view, so anything git writes
   * (its index) is discarded with the view.
   */
  scanGitHazards(): GitHazardReport {
    this.#assertOpen();
    if (this.#state.stack.length === 0) return { repos: [], hasHazards: false };
    const trees = this.#layerTrees(this.#state.stack);
    const tmpDir = path.join(this.root, "tmp", `hazards-${crypto.randomBytes(4).toString("hex")}`);
    const view = path.join(tmpDir, "view");
    try {
      mountView(trees, path.join(tmpDir, "upper"), path.join(tmpDir, "work"), view);
      try {
        const found = findRepos(view);
        for (const rel of found.skipped) {
          this.#log(
            `sandbox ${this.root}: the repository at ${rel === "." ? "the Sandbox root" : rel} has a .git entry ` +
              "whose git directory is outside the Sandbox; it is not scanned",
          );
        }
        const repos = found.repos.map((rel) => scanRepo(view, rel));
        return { repos, hasHazards: repos.some((repo) => repo.hasHazards) };
      } finally {
        unmountView(view);
      }
    } finally {
      removeTree(tmpDir);
    }
  }

  // -------------------------------------------------------------------------
  // Archive
  // -------------------------------------------------------------------------

  /**
   * Archive this Sandbox: remove every Layer, Overlay, view, Notes directory,
   * exported archive and temporary file, and keep a small record of what was
   * removed (`store.json`, which is a few hundred bytes — it says when the
   * Sandbox was archived, which Layers went and how many bytes that freed).
   *
   * **Exports go with the Layers** (ticket 14): an export is a full copy of the
   * Sandbox's content, so keeping it would keep the very bytes archiving is
   * meant to reclaim. Download what you want to keep before archiving. The
   * Session's transcripts, Plans, reports and statistics live outside the
   * Sandbox store and are untouched; the Factory's `delete` and `purge`
   * actions build on this.
   */
  archive(): ArchiveResult {
    this.#assertOpen();
    const previous = this.#state.archived;
    if (previous !== null && this.#state.stack.length === 0) {
      return { ...previous, alreadyArchived: true };
    }
    const before = this.usage();
    // Views and Overlays cannot outlive the Layers they are mounted on.
    for (const viewId of [...this.#views.keys()]) this.discardView(viewId);
    for (const overlayId of Object.keys(this.#state.overlays)) {
      const view = overlayViewPath(this.root, overlayId);
      try {
        unmountView(view);
      } catch {
        // the directory removal below still cleans up what it can
      }
      this.#openOverlays.delete(overlayId);
      removeTree(path.join(this.root, "overlays", overlayId));
    }
    const layersRemoved = Object.keys(this.#state.layers).sort();
    removeTree(path.join(this.root, "layers"));
    removeTree(path.join(this.root, "overlays"));
    removeTree(path.join(this.root, "views"));
    removeTree(path.join(this.root, "notes"));
    removeTree(path.join(this.root, "exports"));
    removeTree(path.join(this.root, "tmp"));
    this.#state.stack = [];
    this.#state.layers = {};
    this.#state.overlays = {};
    this.#state.notes = {};
    const after = this.usage();
    const record: ArchivedRecord = {
      archivedAt: now(),
      layersRemoved,
      bytesFreed: Math.max(0, before.totalBytes - after.totalBytes),
      kept: ["transcripts", "metadata", "plans", "reports", "statistics"],
    };
    this.#state.archived = record;
    this.#persist();
    return { ...record, alreadyArchived: false };
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  /**
   * Discard an Overlay: unmount its view, delete its upper and work
   * directories and forget it. The Checkpoints it froze stay: they are
   * independent immutable Layers from the moment they exist (one may still be
   * integrated later; `flatten` and `archive` drop them with the rest).
   */
  discardOverlay(overlay: Overlay | string): void {
    const overlayId = typeof overlay === "string" ? overlay : overlay.id;
    try {
      unmountView(overlayViewPath(this.root, overlayId));
    } catch (error) {
      this.#log(`sandbox ${this.root}: could not unmount the view of Overlay ${overlayId}: ${errorMessage(error)}`);
    }
    removeTree(path.join(this.root, "overlays", overlayId));
    this.#openOverlays.delete(overlayId);
    if (this.#state.overlays[overlayId] !== undefined) {
      delete this.#state.overlays[overlayId];
      this.#persist();
    }
  }

  /**
   * Unmount every view this handle has open, keeping Overlay upper
   * directories and their records so a restarted Factory can resume them.
   * Review views are throw-away and are deleted.
   *
   * `keepViews` names host paths that stay mounted (ticket 24): a background
   * Job that outlives the daemon is still running in a Container bound to
   * them, and a Container whose mount was pulled out from under it would lose
   * its `/sandbox`. The next start reuses such a mount as it finds it
   * (`openOverlay`).
   */
  close(options: { keepViews?: ReadonlySet<string> } = {}): void {
    if (this.#closed) return;
    this.#closed = true;
    const keep = options.keepViews ?? new Set<string>();
    for (const [viewId, view] of [...this.#views.entries()]) {
      if (keep.has(view.view)) {
        this.#views.delete(viewId);
        continue;
      }
      try {
        unmountView(view.view);
      } catch (error) {
        this.#log(`sandbox ${this.root}: could not unmount view ${viewId}: ${errorMessage(error)}`);
      }
      removeTree(path.join(this.root, "views", viewId));
    }
    this.#views.clear();
    for (const overlayId of [...this.#openOverlays.keys()]) {
      if (keep.has(overlayViewPath(this.root, overlayId))) continue;
      try {
        unmountView(overlayViewPath(this.root, overlayId));
      } catch (error) {
        this.#log(`sandbox ${this.root}: could not unmount Overlay ${overlayId}: ${errorMessage(error)}`);
      }
    }
    this.#openOverlays.clear();
  }

  /** Ids of Overlays currently open in this handle. */
  openOverlays(): string[] {
    return [...this.#openOverlays.keys()];
  }

  /** Ids of Review views currently open in this handle. */
  openViews(): string[] {
    return [...this.#views.keys()];
  }
}

/** Review views' upper and work directories, never their mounted view. */
function measureReviewViews(root: string): { bytes: number; diskBytes: number } {
  let bytes = 0;
  let diskBytes = 0;
  const viewsDir = path.join(root, "views");
  let names: string[] = [];
  try {
    names = fs.readdirSync(viewsDir);
  } catch {
    return { bytes: 0, diskBytes: 0 };
  }
  for (const name of names) {
    for (const part of ["upper", "work"]) {
      const measured = measureDir(path.join(viewsDir, name, part));
      bytes += measured.bytes;
      diskBytes += measured.diskBytes;
    }
  }
  return { bytes, diskBytes };
}

/**
 * Every directory in a view that holds a `.git` entry (directory, or a
 * linked-checkout / submodule file).
 *
 * A `.git` **file** carries `gitdir: <path>`. Only repositories whose git
 * directory resolves **inside the view** are returned: a `.git` file may name
 * any path on the host, and the scan runs host `git` — a Sandbox must not be
 * able to point the scanner at a repository outside itself. A repository whose
 * git directory lives outside the Sandbox is not a repository in the Sandbox.
 */
function findRepos(root: string): { repos: string[]; skipped: string[] } {
  const repos: string[] = [];
  const skipped: string[] = [];
  const inside = (candidate: string): boolean => {
    const resolved = path.resolve(candidate);
    const base = path.resolve(root);
    return resolved === base || resolved.startsWith(`${base}${path.sep}`);
  };
  const gitDirInside = (repoDir: string): boolean => {
    const dotGit = path.join(repoDir, ".git");
    let stats: fs.Stats;
    try {
      stats = fs.lstatSync(dotGit);
    } catch {
      return false;
    }
    if (stats.isDirectory()) return true;
    if (!stats.isFile()) return false;
    let text: string;
    try {
      text = fs.readFileSync(dotGit, "utf8");
    } catch {
      return false;
    }
    const match = /^gitdir:\s*(.+)$/m.exec(text);
    if (match?.[1] === undefined) return false;
    const target = match[1].trim();
    if (target === "" || target.startsWith("-")) return false;
    return inside(path.resolve(repoDir, target));
  };
  const walk = (dir: string, prefix: string): void => {
    let names: string[];
    try {
      names = fs.readdirSync(dir).sort();
    } catch {
      return;
    }
    if (names.includes(".git")) {
      if (gitDirInside(dir)) repos.push(prefix);
      else skipped.push(prefix === "" ? "." : prefix);
    }
    for (const name of names) {
      if (name === ".git") continue;
      const abs = path.join(dir, name);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(abs);
      } catch {
        continue;
      }
      if (!st.isDirectory()) continue;
      const rel = prefix === "" ? name : `${prefix}/${name}`;
      walk(abs, rel);
    }
  };
  walk(root, "");
  return { repos, skipped };
}

/**
 * The environment host `git` runs in during a scan: **nothing of the host's
 * configuration** and no way to prompt, page or fetch. `GIT_CONFIG_NOSYSTEM`
 * and `GIT_CONFIG_GLOBAL=/dev/null` drop the system, global and XDG configs;
 * the `-c` overrides in `runGit` then beat anything the repository's own
 * `.git/config` sets (see there).
 */
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_ASKPASS: "false",
    SSH_ASKPASS: "false",
    GIT_SSH_COMMAND: "false",
    GIT_PAGER: "cat",
    LC_ALL: "C",
  };
  if (process.env.PATH !== undefined) env.PATH = process.env.PATH;
  if (process.env.HOME !== undefined) env.HOME = process.env.HOME;
  return env;
}

/**
 * The `git` configuration a scan overrides on the command line
 * (`git -c <entry> ...`). Every option here is a defence against a Sandbox
 * repository's own configuration, because a Sandbox may hold a repository whose
 * `.git/config` an Agent wrote:
 *
 * - `--no-optional-locks` and `GIT_OPTIONAL_LOCKS=0`: git writes nothing (no
 *   index refresh) — the scan reads and nothing else;
 * - `--work-tree=<repo dir in the view>` (see `gitArgs`): the work tree the
 *   scan reads is the repository's directory **inside the Sandbox view**,
 *   whatever the repository's `core.worktree` says — a repository cannot point
 *   the scan at a directory on the host;
 * - `-c core.hooksPath=/dev/null`: no hook of the repository can run;
 * - `-c core.fsmonitor=false`: no fsmonitor program of the repository runs;
 * - `-c filter.<name>.clean=cat -c filter.<name>.smudge=cat
 *   -c filter.<name>.process=` for **every** filter driver the repository's
 *   config names (see `filterOverrides`): a `.gitattributes` with
 *   `filter=<name>` cannot run a filter program — a `git-lfs` checkout filter
 *   or a hostile one — while `git status` compares the work tree with the index;
 * - `-c core.attributesFile=/dev/null` with `GIT_ATTR_NOSYSTEM=1`: no attributes
 *   file of the host takes part;
 * - `-c log.showSignature=false` and `-c gpg.program=false`: no gpg for
 *   signed commits;
 * - `-c core.pager=cat` with `--no-pager` and `GIT_PAGER=cat`: nothing is piped
 *   to a pager;
 * - `-c core.sshCommand=false`, `-c credential.helper=` and
 *   `-c protocol.allow=never`: no transport, no credential helper, no network —
 *   the scan never fetches;
 * - `-c core.editor=false`: nothing opens an editor;
 * - `-c status.showUntrackedFiles=normal` and
 *   `-c status.submoduleSummary=false`: the report cannot be shortened by the
 *   repository's own status config;
 * - `-c safe.directory=*`: a repository owned by another uid still gets read
 *   rather than silently reported clean.
 *
 * `-c` beats the repository's `.git/config`, and the environment drops the
 * system and global configs, so a hostile repository cannot reach any of them.
 */
export const GIT_SCAN_CONFIG: readonly string[] = [
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  "core.pager=cat",
  "core.sshCommand=false",
  "core.editor=false",
  "credential.helper=",
  "protocol.allow=never",
  "log.showSignature=false",
  "gpg.program=false",
  "status.showUntrackedFiles=normal",
  "status.submoduleSummary=false",
  "safe.directory=*",
  "core.attributesFile=/dev/null",
];

/**
 * The filter drivers a repository's own config names, read with a command that
 * **runs nothing** (`git config --name-only`), including whatever its
 * `include.path` files name.
 *
 * A driver that git runs has to be named in the config (`filter.<name>.clean`,
 * `.smudge` or `.process`) and be selected by an attributes file; the scan
 * overrides each name it finds with the identity command, so no filter program
 * can run. A repository with no filter drivers, or a config that cannot be
 * read, yields nothing — and every scan command still runs with the rest of
 * `GIT_SCAN_CONFIG`.
 */
function filterOverrides(cwd: string): string[] {
  const result = spawnSync(
    "git",
    [
      "--no-optional-locks",
      "--no-pager",
      `--work-tree=${path.resolve(cwd)}`,
      "-c",
      "core.fsmonitor=false",
      "config",
      "--local",
      "--includes",
      "--name-only",
      "-z",
      "--get-regexp",
      "^filter\\..*\\.(clean|smudge|process)$",
    ],
    {
      cwd,
      encoding: "utf8",
      env: gitEnv(),
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60_000,
    },
  );
  if (result.error !== undefined || result.status !== 0 || typeof result.stdout !== "string") return [];
  const names = new Set<string>();
  for (const key of result.stdout.split("\0")) {
    const match = /^filter\.(.+)\.(clean|smudge|process)$/.exec(key);
    if (match?.[1] !== undefined) names.add(match[1]);
  }
  const overrides: string[] = [];
  for (const name of [...names].sort()) {
    // `cat` is the identity filter: git runs it with the file name and gets the
    // file's own bytes back. The empty process value disables a long-running
    // filter process.
    overrides.push(`filter.${name}.clean=cat`, `filter.${name}.smudge=cat`, `filter.${name}.process=`);
  }
  return overrides;
}

/**
 * The `git` command line of a scan in `cwd` (a repository's directory inside
 * the throw-away view): the global options, `--work-tree` pinned to that
 * directory, and `GIT_SCAN_CONFIG` plus this repository's filter overrides.
 */
function gitArgs(cwd: string, args: readonly string[]): string[] {
  const out = ["--no-optional-locks", "--no-pager", `--work-tree=${path.resolve(cwd)}`];
  for (const entry of [...GIT_SCAN_CONFIG, ...filterOverrides(cwd)]) out.push("-c", entry);
  out.push(...args);
  return out;
}

function runGit(cwd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const result = spawnSync("git", gitArgs(cwd, args), {
    cwd,
    encoding: "utf8",
    env: gitEnv(),
    maxBuffer: 16 * 1024 * 1024,
    // Nothing the scan starts may outlive it or reach a terminal.
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
  });
  if (result.error !== undefined) {
    const code = (result.error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new SandboxError("git_unavailable", "the git hazard scan needs a `git` binary on the host PATH");
    }
    return { ok: false, stdout: "", stderr: result.error.message };
  }
  return { ok: result.status === 0, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function lines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.replace(/\r$/, ""))
    .filter((line) => line.trim() !== "");
}

/**
 * Scan one repository for hazards. A repository with **no commits** is not an
 * error: `git status` lists its untracked files, `git log` fails (its output is
 * treated as no unpushed commits), `for-each-ref refs/heads` is empty and the
 * stash list is empty. A repository whose config makes a command fail simply
 * reports nothing for that command — the scan never throws.
 */
function scanRepo(view: string, rel: string): GitRepoHazards {
  const cwd = rel === "" ? view : path.join(view, rel);
  const status = runGit(cwd, ["status", "--porcelain", "--ignore-submodules=all"]);
  const uncommitted = status.ok ? lines(status.stdout) : [];
  // --branches --tags, not --all: `--all` includes refs/stash, whose internal
  // commits are reported as the stash itself, not as unpushed commits.
  const log = runGit(cwd, ["log", "--branches", "--tags", "--not", "--remotes", "--format=%H"]);
  const unpushedCommits = log.ok ? lines(log.stdout) : [];
  const localRefs = runGit(cwd, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]);
  const remoteRefs = runGit(cwd, ["for-each-ref", "--format=%(refname:short)", "refs/remotes"]);
  const localBranches = localRefs.ok ? lines(localRefs.stdout) : [];
  const remoteBranchNames = new Set<string>();
  for (const ref of remoteRefs.ok ? lines(remoteRefs.stdout) : []) {
    const slash = ref.indexOf("/");
    if (slash === -1) continue;
    remoteBranchNames.add(ref.slice(slash + 1));
  }
  const localOnlyBranches = localBranches.filter((branch) => !remoteBranchNames.has(branch));
  const stashesResult = runGit(cwd, ["stash", "list", "--format=%gd"]);
  const stashes = stashesResult.ok ? lines(stashesResult.stdout) : [];
  return {
    path: rel,
    uncommitted,
    unpushedCommits,
    localOnlyBranches,
    stashes,
    hasHazards:
      uncommitted.length > 0 || unpushedCommits.length > 0 || localOnlyBranches.length > 0 || stashes.length > 0,
  };
}
