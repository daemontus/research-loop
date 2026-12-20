/**
 * The `ContainerRuntime` seam: where an Agent's tools execute.
 *
 * Podman is the primary implementation (`podman.ts`); a Docker backend can sit
 * behind the same interface later. One Container serves one Agent while it is
 * active: its own mounts, `sleep infinity` as the main process, and one exec
 * per tool call.
 *
 * Containers see a clean environment: the daemon never passes its own
 * environment (so no Provider keys, no Factory token) — only the `--env`
 * values listed in the start command.
 */

/** Where the Sandbox is mounted inside every Container. */
export const SANDBOX_MOUNT = "/sandbox";
/** Where an Agent's own scratch space is mounted inside every Container. */
export const SCRATCH_MOUNT = "/scratch";
/** Where a reviewer's persistent Notes directory is mounted, when it has one. */
export const NOTES_MOUNT = "/notes";

/** A path inside the Container and the host directory mounted there. */
export interface Mount {
  /** The path inside the Container, e.g. `/sandbox`. */
  container: string;
  /** The host directory mounted there. */
  host: string;
  /** Read-only mounts reject writes from inside the Container. */
  readOnly: boolean;
}

/** What an Agent's Container mounts. */
export interface ContainerView {
  /** Host path of the Sandbox view, mounted at `/sandbox`. */
  sandbox: string;
  /** Host path of the Agent's scratch space, mounted at `/scratch`. */
  scratch: string;
  /** Host path of the reviewer's persistent Notes, mounted at `/notes` (absent for other Agents). */
  notes?: string;
}

/** Options for one exec inside a Container. */
export interface ExecOptions {
  /** Written to the process's standard input, which is then closed. */
  stdin?: string;
  /** Working directory inside the Container. */
  cwd?: string;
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

/** The Container runtime seam. */
export interface ContainerRuntime {
  /** Name of the implementation, for logs. */
  readonly name: string;
  /** Make sure the default Environment image exists; returns its reference. */
  ensureEnvironment(home: string): Promise<EnvironmentImage>;
  /** Create the handle for one Agent's Container. Nothing runs until `ensureStarted`. */
  create(spec: ContainerSpec): Container;
  /**
   * Remove every Container left behind for one Session — what a crash or a
   * kill leaves running, whose exec'd processes are still alive inside it. It
   * finds them by their `pat-a-mat.session` label, so it works without a
   * handle for each Slot, and it is safe (and cheap) when there is none.
   * Returns the names it removed.
   */
  removeSessionContainers(sessionId: string): Promise<string[]>;
}
