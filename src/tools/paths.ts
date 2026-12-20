/**
 * Paths inside an Agent's Container view.
 *
 * An Agent's tools may reach two places: the Sandbox at `/sandbox` and the
 * Agent's own scratch space at `/scratch`. Every tool resolves the path the
 * model wrote into a Container path and the host directory mounted there, and
 * refuses anything outside those two roots. Relative paths are resolved
 * against `/sandbox` (only `bash` uses a remembered working directory).
 */
import path from "node:path";
import { posix } from "node:path";

import type { ContainerView } from "../container/types.ts";

/** The Sandbox mount point inside every Container. */
export const SANDBOX_DIR = "/sandbox";
/** The scratch mount point inside every Container. */
export const SCRATCH_DIR = "/scratch";

/** A path resolved to both the Container view and the host directory behind it. */
export interface AgentPath {
  /** The path inside the Container. */
  container: string;
  /** The same path on the host, under the mount's host directory. */
  host: string;
  /** Which root it lives under. */
  root: typeof SANDBOX_DIR | typeof SCRATCH_DIR;
  /** The path relative to its root ("" for the root itself). */
  relative: string;
}

function underRoot(normalized: string, root: string): boolean {
  return normalized === root || normalized.startsWith(`${root}/`);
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

  const containerPath = posix.normalize(raw.startsWith("/") ? raw : posix.join(SANDBOX_DIR, raw));
  const root = underRoot(containerPath, SANDBOX_DIR)
    ? SANDBOX_DIR
    : underRoot(containerPath, SCRATCH_DIR)
      ? SCRATCH_DIR
      : null;
  if (root === null) {
    throw new Error(
      `path escapes the Container view: ${input ?? fallback} (an Agent reaches only ${SANDBOX_DIR} and ${SCRATCH_DIR})`,
    );
  }
  const relative = containerPath === root ? "" : containerPath.slice(root.length + 1);
  const hostRoot = root === SANDBOX_DIR ? view.sandbox : view.scratch;
  const host = relative === "" ? path.resolve(hostRoot) : path.resolve(hostRoot, ...relative.split("/"));
  return { container: containerPath, host, root, relative };
}

/** The display form of a path: what the Agent wrote, or the resolved Container path. */
export function displayPath(input: string | undefined, resolved: AgentPath): string {
  const raw = String(input ?? "").trim();
  return raw === "" ? resolved.container : raw;
}
