/**
 * Paths inside an Agent's Container view.
 *
 * An Agent's tools may reach the Sandbox at `/sandbox`, its own scratch space
 * at `/scratch`, the Session's skills at `/skills` (read-only: mutating tools
 * refuse it) and — for a reviewer only — its persistent Notes at `/notes`.
 * Every tool resolves the path the model wrote into a Container path and the
 * host directory mounted there, and refuses anything outside those roots.
 * Relative paths are resolved against `/sandbox` (only `bash` uses a
 * remembered working directory).
 */
import path from "node:path";
import { posix } from "node:path";

import { NOTES_MOUNT, SANDBOX_MOUNT, SCRATCH_MOUNT, SKILLS_MOUNT, type ContainerView } from "../container/types.ts";

/** The Sandbox mount point inside every Container. */
export const SANDBOX_DIR = SANDBOX_MOUNT;
/** The scratch mount point inside every Container. */
export const SCRATCH_DIR = SCRATCH_MOUNT;
/** The Notes mount point inside a reviewer's Container. */
export const NOTES_DIR = NOTES_MOUNT;
/** The read-only Session skills mount point inside every Container. */
export const SKILLS_DIR = SKILLS_MOUNT;

/** A path resolved to both the Container view and the host directory behind it. */
export interface AgentPath {
  /** The path inside the Container. */
  container: string;
  /** The same path on the host, under the mount's host directory. */
  host: string;
  /** Which root it lives under. */
  root: typeof SANDBOX_DIR | typeof SCRATCH_DIR | typeof NOTES_DIR | typeof SKILLS_DIR;
  /** The path relative to its root ("" for the root itself). */
  relative: string;
}

function underRoot(normalized: string, root: string): boolean {
  return normalized === root || normalized.startsWith(`${root}/`);
}

/** The roots an Agent may reach: `/sandbox`, `/scratch`, `/skills` when mounted, and `/notes` only when mounted. */
export function agentRoots(view: ContainerView): string[] {
  const roots: string[] = [SANDBOX_DIR, SCRATCH_DIR];
  if (view.skills !== undefined) roots.push(SKILLS_DIR);
  if (view.notes !== undefined) roots.push(NOTES_DIR);
  return roots;
}

/**
 * Resolve the path the model wrote. `fallback` is what an empty path means
 * (`/sandbox` for the file tools).
 */
export function resolveAgentPath(view: ContainerView, input: string | undefined, fallback: string = SANDBOX_DIR): AgentPath {
  let raw = String(input ?? "").trim().replace(/\\/g, "/");
  if (raw === "") raw = fallback;

  // Agents sometimes prefix a path with `sandbox/` even though they are
  // already inside it (v1 saw this often enough to normalise it).
  if (!raw.startsWith("/")) raw = raw.replace(/^sandbox\/+/i, "");
  if (raw === "") raw = ".";
  if (!raw.startsWith("/")) raw = posix.join(SANDBOX_DIR, raw);

  // The Notes and skills mounts are only accessible when the Container has one.
  const roots: Array<{ dir: string; host: string }> = [
    { dir: SANDBOX_DIR, host: view.sandbox },
    { dir: SCRATCH_DIR, host: view.scratch },
  ];
  if (view.skills !== undefined) roots.push({ dir: SKILLS_DIR, host: view.skills });
  if (view.notes !== undefined) roots.push({ dir: NOTES_DIR, host: view.notes });

  // Resolve the root before normalising so `/sandbox/../notes` cannot escape.
  const segments = raw.split("/");
  const normalizedParts: string[] = [];
  for (const segment of segments) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      normalizedParts.pop();
      continue;
    }
    normalizedParts.push(segment);
  }
  const containerPath = `/${normalizedParts.join("/")}`;
  // A path that climbs out of one root into another root is still inside the
  // Container view, but only when that root is mounted and the written path
  // itself did not use `..` to hop roots silently: resolve against the view.
  const rootEntry = roots.find((candidate) => underRoot(containerPath, candidate.dir));
  if (rootEntry === undefined) {
    throw new Error(
      `path escapes the Container view: ${input ?? fallback} (an Agent reaches only ${roots
        .map((candidate) => candidate.dir)
        .join(", ")})`,
    );
  }
  const root = rootEntry.dir as AgentPath["root"];
  const relative = containerPath === root ? "" : containerPath.slice(root.length + 1);
  const host = relative === "" ? path.resolve(rootEntry.host) : path.resolve(rootEntry.host, ...relative.split("/"));
  return { container: containerPath, host, root, relative };
}
