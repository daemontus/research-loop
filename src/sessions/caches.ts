/**
 * Cache paths (ticket 08): an Environment declares the paths inside the
 * Sandbox that hold build output, and the Factory mounts a **per-Agent cache
 * Overlay** over each one, over a **shared cache for the Session**.
 *
 * For every Cache path `c<i>` the Session has one shared cache directory
 * (`<home>/sessions/<id>/caches/shared/c<i>`, the Overlay's lower layer) and
 * every Agent of the Session gets its own fuse-overlayfs view over it
 * (`.../caches/agents/<slot>/c<i>/{upper,work,view}`) mounted at the Cache path
 * inside its Container. So:
 *
 * - what an Agent writes is visible to that Agent for as long as it runs (the
 *   upper directory persists across its tool calls and rounds);
 * - no other Agent sees it (each has its own upper), and the shared cache is
 *   never written through the view (a write copies up);
 * - nothing written there is ever part of the Sandbox: the cache directories
 *   live outside the Sandbox store, and the mount point's directory inside the
 *   Sandbox view is a derived path the store leaves out of its changes,
 *   Checkpoints, flatten and export;
 * - the Agent's cache is discarded when the Agent finishes (and on Session
 *   abort, failure and recovery), and the shared cache with the Session.
 *
 * The views are ordinary `fuse-overlayfs` mounts under the data directory, so
 * the Factory's orphan sweep (`src/sandbox/orphans.ts`) finds a crash's
 * leftovers the same way it finds an Overlay view's.
 */
import fs from "node:fs";
import path from "node:path";

import type { CacheMount } from "../container/types.ts";
import { sandboxRelativeCachePath } from "../environments/service.ts";
import type { Environment } from "../schema.ts";
import { mountView, removeTree, unmountView } from "../sandbox/fuse.ts";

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

/** The Cache path Overlays of one Session. */
export class SessionCaches {
  readonly root: string;
  readonly cachePaths: readonly string[];
  #log: (line: string) => void;

  constructor(options: SessionCachesOptions) {
    this.root = sessionCachesRoot(options.home, options.sessionId);
    this.cachePaths = [...options.cachePaths];
    this.#log = options.log ?? (() => {});
  }

  /** True when the Session's Environment declares no Cache path. */
  get empty(): boolean {
    return this.cachePaths.length === 0;
  }

  /** The Session's shared cache directory for one Cache path (the Overlay's lower layer). */
  sharedDir(index: number): string {
    return path.join(this.root, "shared", `c${index}`);
  }

  /** Where one Agent's cache Overlay lives for one Cache path. */
  agentDir(slot: string, index: number): string {
    return path.join(this.root, "agents", slot, `c${index}`);
  }

  /**
   * Mount one Agent's cache views and return the mounts for its Container. The
   * Agent's own upper starts empty every time it is opened here: an Agent's
   * cache never survives the Agent that wrote it.
   */
  openAgent(slot: string, only: readonly string[] = this.cachePaths): AgentCaches {
    const mounts: CacheMount[] = [];
    const views: string[] = [];
    for (let index = 0; index < this.cachePaths.length; index += 1) {
      const cachePath = this.cachePaths[index] as string;
      // A Slot's Agent only mounts the Cache paths of its own Environment: the
      // Session's caches are the union of its Slots' Environments (ticket 18).
      if (!only.includes(cachePath)) continue;
      const shared = this.sharedDir(index);
      fs.mkdirSync(shared, { recursive: true, mode: 0o700 });
      const dir = this.agentDir(slot, index);
      const upper = path.join(dir, "upper");
      const work = path.join(dir, "work");
      const view = path.join(dir, "view");
      mountView([shared], upper, work, view);
      mounts.push({ container: cachePath, host: view, path: sandboxRelativeCachePath(cachePath) });
      views.push(view);
    }
    if (mounts.length > 0) {
      this.#log(`cache: ${slot} mounted ${mounts.length} Cache path view(s) (${this.cachePaths.join(", ")})`);
    }
    return { slot, mounts, views };
  }

  /** Unmount an Agent's cache views and delete its upper, work and view directories. */
  discardAgent(slot: string): void {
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
    removeTree(this.root);
  }
}
