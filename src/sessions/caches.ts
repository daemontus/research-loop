/**
 * Cache paths: an Environment declares the paths inside the Sandbox that hold
 * build output, and the Factory mounts a **per-Agent cache Overlay** over each
 * one. What an Agent writes there is its own: no other Agent sees it, and
 * nothing of it is ever part of the Sandbox (the directories live outside the
 * Sandbox store, and the mount point is a derived path the store leaves out).
 *
 * ## Generations
 *
 * When an Agent's work is accepted and integrated, its cache becomes a new
 * **generation**: its upper directories are moved to `shared/gen-<n>/` and
 * later Agents start on top of them. A generation is the exact list of lower
 * directories one accepted Agent saw, so a cache is never mixed from two
 * Agents, and a directory never changes once it is a lower one.
 *
 * Build tools trust mtimes: output newer than its sources counts as fresh. So
 * a generation is only used where that holds. It carries the stack it was
 * promoted with, and is used only for a view whose stack **starts with** that
 * stack. The Layers above were then written later, or, when they were made
 * beside it, were given fresh mtimes as they were integrated (`freshTimes`).
 * For the same reason an Agent whose view moves on to another stack loses what
 * it built itself (`showStack`).
 *
 * Generations are per image, because output of another toolchain is of no use.
 *
 * The layout under `<data dir>/sessions/<id>/caches/`: `shared/c<i>` (an empty
 * lowest directory per Cache path), `shared/gen-<n>/c<i>`,
 * `shared/generations.json`, and `agents/<slot>/c<i>/{upper,work,view}`. All of
 * it goes with the Session; the Agents' directories also at every start.
 */
import fs from "node:fs";
import path from "node:path";

import type { CacheMount } from "../container/types.ts";
import { sandboxRelativeCachePath } from "../environments/service.ts";
import { errorMessage } from "../errors.ts";
import type { Environment } from "../schema.ts";
import { mountView, removeTree, unmountView } from "../sandbox/fuse.ts";
import { offload } from "../sandbox/offload.ts";

/** The Cache paths of an Environment as the Sandbox store names them: relative to the Sandbox root. */
export function derivedPathsOf(environment: Environment): string[] {
  return environment.cachePaths.map(sandboxRelativeCachePath);
}

/**
 * Make sure each Cache path's mount point exists inside a Sandbox view.
 *
 * Podman creates a missing bind-mount destination itself, in the Container's
 * rootfs — which for a path under `/sandbox` is the Sandbox view, i.e. the
 * Overlay's upper directory. That is exactly what happens either way, so the
 * Factory does it here, before the Container starts, and the store is told the
 * paths are derived: a Cache path never becomes a change of the Sandbox.
 */
export function ensureCacheMountPoints(view: string, cachePaths: readonly string[]): void {
  for (const cachePath of cachePaths) {
    const relative = sandboxRelativeCachePath(cachePath);
    if (relative === "") continue;
    fs.mkdirSync(path.join(view, ...relative.split("/")), { recursive: true, mode: 0o755 });
  }
}

/** One Agent's mounted cache views. */
export interface AgentCaches {
  slot: string;
  /** The mounts to hand to the Container spec, in Cache path order. */
  mounts: CacheMount[];
  /** Host paths of the views, to unmount when the Agent finishes. */
  views: string[];
}

/** The cache directories under one Session's directory. */
export function sessionCachesRoot(home: string, sessionId: string): string {
  return path.join(path.resolve(home), "sessions", sessionId, "caches");
}

export interface SessionCachesOptions {
  home: string;
  sessionId: string;
  /** The Environment's Cache paths, as `/sandbox/<path>`. */
  cachePaths: readonly string[];
  log?: (line: string) => void;
}

/** A generation deeper than this is merged into one directory per Cache path. */
export const MAX_GENERATION_DEPTH = 10;

/** One promoted cache: what an accepted Agent saw at each of its Cache paths. */
interface Generation {
  id: number;
  /** The Sandbox stack (bottom first) right after the Agent's work was integrated. */
  stack: string[];
  /** Per Cache path, the directories above `shared/c<i>`, bottom first, relative to the caches' root. */
  layers: Record<string, string[]>;
}

/** What one Agent's views are mounted on. */
interface OpenAgent {
  image: string;
  cachePaths: string[];
  /** The stack its Sandbox view shows; null until it has one. */
  stack: readonly string[] | null;
  layers: Record<string, string[]>;
}

function startsWith(stack: readonly string[], prefix: readonly string[]): boolean {
  return prefix.length <= stack.length && prefix.every((id, index) => stack[index] === id);
}

/** The Cache path Overlays of one Session. */
export class SessionCaches {
  readonly root: string;
  readonly cachePaths: readonly string[];
  #log: (line: string) => void;
  #agents = new Map<string, OpenAgent>();
  /** The newest generation of each image. */
  #generations: Record<string, Generation>;

  constructor(options: SessionCachesOptions) {
    this.root = sessionCachesRoot(options.home, options.sessionId);
    this.cachePaths = [...options.cachePaths];
    this.#log = options.log ?? (() => {});
    this.#generations = this.#readGenerations();
  }

  /** True when the Session's Environment declares no Cache path. */
  get empty(): boolean {
    return this.cachePaths.length === 0;
  }

  /** The lowest directory of one Cache path: every Agent's view has it. */
  sharedDir(index: number): string {
    return path.join(this.root, "shared", `c${index}`);
  }

  /** Where one Agent's cache Overlay lives for one Cache path. */
  agentDir(slot: string, index: number): string {
    return path.join(this.root, "agents", slot, `c${index}`);
  }

  /**
   * Mount one Agent's cache views and return the mounts for its Container. Its
   * own upper starts empty; below it is the newest generation of its image
   * that suits `stack`, the stack of the Agent's Sandbox view (null when it
   * has no view yet: `showStack` follows).
   */
  openAgent(
    slot: string,
    only: readonly string[] = this.cachePaths,
    options: { image?: string; stack?: readonly string[] | null } = {},
  ): AgentCaches {
    const image = options.image ?? "";
    const stack = options.stack ?? null;
    // A Slot's Agent only mounts the Cache paths of its own Environment: the
    // Session's caches are the union of its Slots' Environments.
    const cachePaths = this.cachePaths.filter((cachePath) => only.includes(cachePath));
    const agent: OpenAgent = { image, cachePaths, stack, layers: this.#layersFor(image, stack) };
    this.#agents.set(slot, agent);
    const mounts = this.#mount(slot, agent);
    if (mounts.length > 0) {
      this.#log(`cache: ${slot} mounted ${mounts.length} Cache path view(s) (${cachePaths.join(", ")})`);
    }
    return { slot, mounts, views: mounts.map((mount) => mount.host) };
  }

  /**
   * An Agent's `/sandbox` now shows `stack`; its Container must not be running.
   * Its own output is kept only where build tools can still trust it: the same
   * stack, or, with `grows`, one that extends it with later work. Otherwise it
   * starts again from the newest generation that suits the stack.
   */
  showStack(slot: string, stack: readonly string[], options: { grows?: boolean } = {}): void {
    const agent = this.#agents.get(slot);
    if (agent === undefined || agent.cachePaths.length === 0) return;
    const before = agent.stack;
    agent.stack = [...stack];
    if (
      before !== null &&
      startsWith(stack, before) &&
      (stack.length === before.length || options.grows === true)
    ) {
      return;
    }
    const layers = this.#layersFor(agent.image, stack);
    const untouched = agent.cachePaths.every((cachePath) => this.#isUpperEmpty(slot, cachePath));
    if (untouched && JSON.stringify(layers) === JSON.stringify(agent.layers)) return;
    agent.layers = layers;
    for (const cachePath of agent.cachePaths) {
      const dir = this.agentDir(slot, this.cachePaths.indexOf(cachePath));
      unmountView(path.join(dir, "view"));
      removeTree(path.join(dir, "upper"));
    }
    this.#mount(slot, agent);
  }

  /**
   * Make an Agent's cache the newest generation of its image: its work was
   * integrated, and `stack` is the Sandbox's stack with it. The Agent's
   * Container must be gone. It keeps an empty upper over what it just gave.
   */
  async promote(slot: string, stack: readonly string[]): Promise<void> {
    const agent = this.#agents.get(slot);
    if (agent === undefined || agent.cachePaths.length === 0) return;
    if (agent.cachePaths.every((cachePath) => this.#isUpperEmpty(slot, cachePath))) return;
    const id = 1 + Math.max(0, ...this.#existingGenerations());
    const layers: Record<string, string[]> = {};
    for (const cachePath of agent.cachePaths) {
      const index = this.cachePaths.indexOf(cachePath);
      const dir = this.agentDir(slot, index);
      const below = agent.layers[cachePath] ?? [];
      unmountView(path.join(dir, "view"));
      if (this.#isUpperEmpty(slot, cachePath)) {
        layers[cachePath] = below;
        continue;
      }
      const relative = path.join("shared", `gen-${id}`, `c${index}`);
      fs.mkdirSync(path.dirname(path.join(this.root, relative)), { recursive: true, mode: 0o700 });
      fs.renameSync(path.join(dir, "upper"), path.join(this.root, relative));
      layers[cachePath] = [...below, relative];
    }
    const generation: Generation = { id, stack: [...stack], layers };
    this.#generations[agent.image] = generation;
    this.#writeGenerations();
    agent.layers = layers;
    agent.stack = [...stack];
    this.#mount(slot, agent);
    this.#log(`cache: ${slot}'s Cache paths are now shared with later Agents (generation ${id})`);
    if (Object.values(layers).some((dirs) => dirs.length > MAX_GENERATION_DEPTH)) await this.#merge(agent.image, generation);
  }

  /** Copy a deep generation into one directory per Cache path. The old directories may be mounted, so they stay. */
  async #merge(image: string, generation: Generation): Promise<void> {
    const layers: Record<string, string[]> = {};
    try {
      for (const [cachePath, dirs] of Object.entries(generation.layers)) {
        const index = this.cachePaths.indexOf(cachePath);
        const relative = path.join("shared", `gen-${generation.id}`, `merged-c${index}`);
        await offload("mergeTrees", [
          [this.sharedDir(index), ...dirs.map((dir) => path.join(this.root, dir))],
          path.join(this.root, "shared", `gen-${generation.id}`, `tmp-c${index}`),
          path.join(this.root, relative),
        ]);
        layers[cachePath] = [relative];
      }
    } catch (error) {
      this.#log(`cache: generation ${generation.id} could not be merged and stays as it is: ${errorMessage(error)}`);
      return;
    }
    if (this.#generations[image] !== generation) return;
    this.#generations[image] = { ...generation, layers };
    this.#writeGenerations();
  }

  #mount(slot: string, agent: OpenAgent): CacheMount[] {
    return agent.cachePaths.map((cachePath) => {
      const index = this.cachePaths.indexOf(cachePath);
      const shared = this.sharedDir(index);
      fs.mkdirSync(shared, { recursive: true, mode: 0o700 });
      const dir = this.agentDir(slot, index);
      const view = path.join(dir, "view");
      const below = (agent.layers[cachePath] ?? []).map((relative) => path.join(this.root, relative));
      mountView([shared, ...below], path.join(dir, "upper"), path.join(dir, "work"), view);
      return { container: cachePath, host: view, path: sandboxRelativeCachePath(cachePath) };
    });
  }

  #isUpperEmpty(slot: string, cachePath: string): boolean {
    try {
      return fs.readdirSync(path.join(this.agentDir(slot, this.cachePaths.indexOf(cachePath)), "upper")).length === 0;
    } catch {
      return true;
    }
  }

  #layersFor(image: string, stack: readonly string[] | null): Record<string, string[]> {
    const generation = this.#generations[image];
    if (generation === undefined || stack === null || !startsWith(stack, generation.stack)) return {};
    return generation.layers;
  }

  #generationsFile(): string {
    return path.join(this.root, "shared", "generations.json");
  }

  #existingGenerations(): number[] {
    try {
      return fs
        .readdirSync(path.join(this.root, "shared"))
        .map((name) => Number(/^gen-(\d+)$/.exec(name)?.[1] ?? 0));
    } catch {
      return [];
    }
  }

  /** The generations a previous run left; a generation with a missing directory is not used. */
  #readGenerations(): Record<string, Generation> {
    try {
      const read = JSON.parse(fs.readFileSync(this.#generationsFile(), "utf8")) as Record<string, Generation>;
      return Object.fromEntries(
        Object.entries(read).filter(([, generation]) =>
          Object.values(generation.layers)
            .flat()
            .every((dir) => fs.existsSync(path.join(this.root, dir))),
        ),
      );
    } catch {
      return {};
    }
  }

  #writeGenerations(): void {
    const file = this.#generationsFile();
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(this.#generations), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  }

  /** Unmount an Agent's cache views and delete its upper, work and view directories. */
  discardAgent(slot: string): void {
    this.#agents.delete(slot);
    const root = path.join(this.root, "agents", slot);
    for (let index = 0; index < this.cachePaths.length; index += 1) {
      const view = path.join(this.agentDir(slot, index), "view");
      try {
        unmountView(view);
      } catch (error) {
        this.#log(`cache: could not unmount ${view}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    try {
      removeTree(root);
    } catch (error) {
      this.#log(`cache: could not remove ${root}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Forget every Agent's cache directory: nothing of a previous run survives. */
  discardAgents(): void {
    this.#agents.clear();
    const agents = path.join(this.root, "agents");
    try {
      for (const slot of fs.readdirSync(agents)) {
        for (const name of fs.readdirSync(path.join(agents, slot))) {
          const dir = path.join(agents, slot, name);
          try {
            unmountView(path.join(dir, "view"));
          } catch {
            // best effort
          }
        }
      }
    } catch {
      // nothing there
    }
    removeTree(agents);
  }

  /** Remove every cache directory of the Session, the shared caches included. */
  removeAll(): void {
    this.discardAgents();
    this.#generations = {};
    removeTree(this.root);
  }
}
