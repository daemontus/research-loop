/**
 * The `ContainerRuntime` seam: where an Agent's tools execute.
 *
 * Podman is the primary implementation (`podman.ts`); a Docker backend can sit
 * behind the same interface later. One Container serves one Agent while it is
 * active: its own mounts, an idle main process, and one exec
 * per tool call.
 *
 * Containers see a clean environment: the daemon never passes its own
 * environment (so no Provider keys, no Factory token) — only the `--env`
 * values listed in the start command. The one thing added per call is a
 * Session's granted Secrets, and they go on the **exec** (`ExecOptions.env`),
 * never into the Container's own configuration (ticket 09).
 */

import type { ResolvedLimits } from "./limits.ts";

/** Where the Sandbox is mounted inside every Container. */
export const SANDBOX_MOUNT = "/sandbox";
/** Where an Agent's own scratch space is mounted inside every Container. */
export const SCRATCH_MOUNT = "/scratch";
/** Where a reviewer's persistent Notes directory is mounted, when it has one. */
export const NOTES_MOUNT = "/notes";
/**
 * Where a Session's skills are mounted, read-only, in every Agent's Container:
 * a host copy of the skills the Session was given (ticket 10). The directory is
 * `<data dir>/sessions/<sessionId>/skills` and is bound in by path, so a skill
 * added to it while a Container runs is visible inside at once.
 */
export const SKILLS_MOUNT = "/skills";
/**
 * Where the harness helpers (the static ripgrep) are mounted, read-only, in
 * every Container. The login-shell drop-in and the `grep` tool put it first on
 * `PATH`; the Container's own `PATH` is the image's.
 */
export const HELPERS_MOUNT = "/usr/local/lib/pat-a-mat/bin";
/**
 * Where the harness's login-shell drop-in is mounted, read-only: a login shell
 * (`bash -l`, which is what the `bash` tool runs) rebuilds its `PATH` from
 * `/etc/profile`, so without this neither the helper directory nor what the
 * image added to `PATH` would be on it.
 */
export const HELPERS_PROFILE_MOUNT = "/etc/profile.d/zz-pat-a-mat-helpers.sh";
/**
 * Where the nested-Podman `containers.conf` drop-in is mounted, read-only, in a
 * Container whose Environment has the nested-Podman flag on.
 */
export const NESTED_PODMAN_CONFIG_MOUNT = "/etc/containers/containers.conf.d/99-pat-a-mat-nested.conf";

/** A path inside the Container and the host directory mounted there. */
export interface Mount {
  /** The path inside the Container, e.g. `/sandbox`. */
  container: string;
  /** The host directory mounted there. */
  host: string;
  /** Read-only mounts reject writes from inside the Container. */
  readOnly: boolean;
}

/** One Cache path of an Agent's Container: a view over the shared cache mounted inside the Sandbox. */
export interface CacheMount {
  /** Where inside the Container, e.g. `/sandbox/target`. */
  container: string;
  /** Host path of this Agent's fuse-overlayfs cache view. */
  host: string;
  /** The Cache path it belongs to, relative to the Sandbox root (e.g. `target`). */
  path: string;
}

/** What an Agent's Container mounts. */
export interface ContainerView {
  /** Host path of the Sandbox view, mounted at `/sandbox`. */
  sandbox: string;
  /** Host path of the Agent's scratch space, mounted at `/scratch`. */
  scratch: string;
  /** Host path of the reviewer's persistent Notes, mounted at `/notes` (absent for other Agents). */
  notes?: string;
  /** Host path of the Session's skills, mounted read-only at `/skills`. */
  skills?: string;
}

/** Options for one exec inside a Container. */
export interface ExecOptions {
  /** Written to the process's standard input, which is then closed. */
  stdin?: string;
  /** Working directory inside the Container. */
  cwd?: string;
  /**
   * Extra environment variables for **this exec only** — how a Session's
   * granted Secrets reach its Agents' tools (ticket 09). They are never part of
   * the Container's own environment (`ContainerSpec` has no field for them), so
   * `podman inspect` and the Container's main process never hold them, and a
   * later exec without them does not inherit them.
   */
  env?: Record<string, string>;
  /** Kill the exec after this many milliseconds (default 120000). */
  timeoutMs?: number;
  /** Stop reading past this many bytes of output (default 8 MiB). */
  maxOutputBytes?: number;
  /** Kill the exec when this signal aborts. */
  signal?: AbortSignal;
}

/** What one exec returned. Never throws for a non-zero exit. */
export interface ExecResult {
  exitCode: number | null;
  stdout: Buffer;
  stderr: string;
  timedOut: boolean;
  /** True when the output cap stopped the exec. */
  truncated: boolean;
  /** True when the abort signal killed it. */
  aborted: boolean;
  /** Why the exec could not run at all (e.g. the runtime is missing). */
  spawnError: string | null;
}

/** One Agent's Container. It starts on first use and is removed when the Agent finishes. */
export interface Container {
  /** Container name; also the id used in `podman` commands. */
  readonly name: string;
  /** Every mount, in the order the Container was started with. */
  readonly mounts: readonly Mount[];
  /** Host paths of the Sandbox and the scratch space. */
  readonly view: ContainerView;
  /** Start the main process if it is not running yet. */
  ensureStarted(): Promise<void>;
  /** Run one command inside the Container. */
  exec(argv: string[], options?: ExecOptions): Promise<ExecResult>;
  /**
   * Run one command inside the Container **detached** (ticket 24): the call
   * returns as soon as the command has started (`podman exec -d`) and the
   * process keeps running in the Container afterwards. It is how a background
   * Job is started. Absent on a `Container` that cannot detach an exec.
   */
  execDetached?(argv: string[], options?: ExecOptions): Promise<ExecResult>;
  /**
   * Take over a Container that is **already there** under this handle's name
   * (ticket 24): a Job was still alive in it when the daemon stopped, so the
   * Container was kept, and this handle adopts it rather than starting a new
   * one. Returns true when it adopted one; false when there was nothing to
   * adopt (the next `ensureStarted` then starts the Container as usual).
   */
  adoptExisting?(): Promise<boolean>;
  /** Remove the Container and everything left running inside it. Safe to call twice. */
  remove(): Promise<void>;
}

/** What to start a Container with. */
export interface ContainerSpec {
  sessionId: string;
  /** The Slot of the Agent that owns this Container. */
  slot: string;
  /** The Environment image reference. */
  image: string;
  /**
   * The Sandbox view: an Overlay view for a worker, a fresh Review view for a
   * reviewer; mounted at `/sandbox`.
   */
  sandbox: { host: string; readOnly: boolean };
  /** The Agent's own scratch space: mounted writable at `/scratch`. */
  scratch: { host: string };
  /** The reviewer's persistent Notes: mounted writable at `/notes` (reviewers only). */
  notes?: { host: string };
  /**
   * The Session's skills (ticket 10): mounted **read-only** at `/skills`.
   * Every Agent of the Session gets the same host directory, so a skill the
   * reviewer approves installing at runtime appears inside a running Container
   * as soon as its files are copied there.
   */
  skills?: { host: string };
  /**
   * The harness helper directory (ticket 08): mounted read-only at
   * `/usr/local/lib/pat-a-mat/bin`, first on the Container's `PATH`, with its
   * login-shell drop-in at `/etc/profile.d/zz-pat-a-mat-helpers.sh`.
   */
  helpers?: { host: string };
  /**
   * Cache paths (ticket 08): each is a fuse-overlayfs view over the Session's
   * shared cache for that path, mounted writable inside the Sandbox view. The
   * mount point must exist in the Sandbox view: the mount itself is what the
   * Agent writes into, and nothing it writes there is ever part of the Sandbox.
   */
  caches?: readonly CacheMount[];
  /**
   * Nested rootless Podman (ticket 08): the documented non-privileged
   * configuration and the `containers.conf` drop-in that makes `podman run`
   * work inside the Container. Absent when the Environment has the flag off.
   */
  nestedPodman?: { config: string };
  /** What the Container may use; without it, no limit is asked for. */
  limits?: ResolvedLimits;
}

/**
 * Every mount a Container of this spec gets, in the order Podman applies them.
 * The Sandbox comes first, then the Cache path views that mount inside it, then
 * the Agent's scratch space, the reviewer's Notes, the Session's read-only
 * skills, the harness helpers and — when the Environment asked for it — the
 * nested-Podman configuration.
 */
export function containerMounts(spec: ContainerSpec): Mount[] {
  const mounts: Mount[] = [
    { container: SANDBOX_MOUNT, host: spec.sandbox.host, readOnly: spec.sandbox.readOnly },
  ];
  for (const cache of spec.caches ?? []) {
    mounts.push({ container: cache.container, host: cache.host, readOnly: false });
  }
  mounts.push({ container: SCRATCH_MOUNT, host: spec.scratch.host, readOnly: false });
  if (spec.notes !== undefined) {
    mounts.push({ container: NOTES_MOUNT, host: spec.notes.host, readOnly: false });
  }
  if (spec.skills !== undefined) {
    mounts.push({ container: SKILLS_MOUNT, host: spec.skills.host, readOnly: true });
  }
  if (spec.helpers !== undefined) {
    mounts.push({ container: HELPERS_MOUNT, host: spec.helpers.host, readOnly: true });
    mounts.push({
      container: HELPERS_PROFILE_MOUNT,
      host: `${spec.helpers.host}/profile.sh`,
      readOnly: true,
    });
  }
  if (spec.nestedPodman !== undefined) {
    mounts.push({ container: NESTED_PODMAN_CONFIG_MOUNT, host: spec.nestedPodman.config, readOnly: true });
  }
  return mounts;
}

/** A built Environment image. */
export interface EnvironmentImage {
  /** Image reference, tagged by content hash. */
  tag: string;
  /** Content hash of the Dockerfile. */
  hash: string;
  /** True when this call built the image (it did not exist before). */
  built: boolean;
}

/** One image to build: an Environment's Dockerfile and the directory it lives in. */
export interface ImageBuildRequest {
  /** The image reference to build, e.g. `localhost/pat-a-mat/env:<hash12>`. */
  tag: string;
  /** Content hash of the Dockerfile the tag was derived from. */
  hash: string;
  /** The build context: the directory holding the Dockerfile. */
  context: string;
  /** Dockerfile name inside the context (default `Dockerfile`). */
  dockerfile?: string;
  /** Build even when the image already exists. */
  force?: boolean;
  /** Every chunk of build output, as the runtime produces it. */
  onLog?: (chunk: string) => void;
  /** Kill the build after this many milliseconds. */
  timeoutMs?: number;
}

/** What a build did. */
export interface ImageBuildResult {
  tag: string;
  hash: string;
  /** True when a build ran; false when the image was already there and was reused. */
  built: boolean;
  /** The Podman image id (digest), or null when it could not be read. */
  imageId: string | null;
  /** Everything the build printed. */
  log: string;
}

/** The Container runtime seam. */
export interface ContainerRuntime {
  /** Name of the implementation, for logs. */
  readonly name: string;
  /** Make sure the default Environment image exists; returns its reference. */
  ensureEnvironment(home: string): Promise<EnvironmentImage>;
  /** Build one Environment image, or reuse the one that is already there. */
  buildImage(request: ImageBuildRequest): Promise<ImageBuildResult>;
  /** Whether an image reference exists in the runtime's store. */
  imageExists(tag: string): Promise<boolean>;
  /**
   * Run one command in a throwaway Container of an image, with no mount and no
   * network. Never throws: an image that cannot be started has a non-zero (or
   * null) code. Absent on a runtime that cannot.
   */
  runOnce?(image: string, argv: readonly string[]): Promise<{ code: number | null; stdout: string }>;
  /** Create the handle for one Agent's Container. Nothing runs until `ensureStarted`. */
  create(spec: ContainerSpec): Container;
  /**
   * Whether a Container with this name is running right now (ticket 24): the
   * liveness check of a background Job whose exit file has not appeared, and
   * the check an adopted Container passes. Absent means "cannot say", and a
   * Job is then only ever ended by its exit file.
   */
  containerRunning?(name: string): Promise<boolean>;
  /**
   * Remove every Container left behind for one Session — what a crash or a
   * kill leaves running, whose exec'd processes are still alive inside it. It
   * finds them by their `pat-a-mat.session` label, so it works without a
   * handle for each Slot, and it is safe (and cheap) when there is none.
   * Names in `keep` are left alone: those Containers hold a live Job of a
   * Session that is being resumed (ticket 24). Returns the names it removed.
   */
  removeSessionContainers(sessionId: string, keep?: readonly string[]): Promise<string[]>;
}
