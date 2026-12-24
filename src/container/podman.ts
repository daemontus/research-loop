/**
 * The Podman implementation of the `ContainerRuntime` seam.
 *
 * One Container per Agent: `podman run -d` with an idle main process, with the
 * Sandbox mounted read-write (read-only for a reviewer) at `/sandbox` and the
 * Agent's own scratch space at `/scratch`, and one `podman exec` per tool
 * call. The Container starts lazily on the Agent's first tool call and is
 * removed when the Agent finishes.
 *
 * The Container's environment is built from nothing: no host variable is ever
 * passed, only the explicit `--env` values below. Provider keys and the
 * Factory token therefore never reach a Container. A Session's granted Secrets
 * (ticket 09) are the one addition, and they go on the **exec** — see
 * `PodmanContainer.exec`.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { environmentTag, writeEnvironmentDockerfile } from "../environments/default-environment.ts";
import {
  CGROUP_INFO_ARGS,
  limitArgs,
  missingLimitsWarning,
  parseCgroupSupport,
  type CgroupSupport,
  type ResolvedLimits,
} from "./limits.ts";
import { hiddenViewsMessage, viewCheckArgv, viewsToCheck } from "./view-check.ts";
import { runProcess, type ProcessResult } from "../util/process.ts";
import { EXEC_CLEANUP_TIMEOUT_MS, EXEC_MARKER, execCleanupArgv } from "./exec-cleanup.ts";
import {
  SANDBOX_MOUNT,
  SCRATCH_MOUNT,
  containerMounts,
  type Container,
  type ContainerRuntime,
  type ContainerSpec,
  type EnvironmentImage,
  type ExecOptions,
  type ExecResult,
  type ImageBuildRequest,
  type ImageBuildResult,
  type Mount,
} from "./types.ts";

/** Label marking every Container the Factory creates. */
export const CONTAINER_LABEL = "pat-a-mat=1";

/** The `--env` values a Container gets. Nothing else from the host is passed. */
export const CONTAINER_ENV: readonly string[] = [`HOME=${SCRATCH_MOUNT}`, "TERM=dumb"];

/**
 * The non-privileged configuration that makes a **nested rootless Podman** work
 * inside a Container (ticket 08, measured on this host):
 *
 * - `/dev/fuse`: the nested Podman's `fuse-overlayfs` mounts the images it runs;
 *   without it `podman run` fails with "fuse-overlayfs: cannot mount";
 * - `--security-opt unmask=ALL`: Podman masks paths in `/proc` by default, and
 *   a masked `/proc` makes the nested runtime's own `mount -t proc` fail with
 *   "VFS: Mount too revealing";
 * - `--cap-add SYS_ADMIN` and `--cap-add NET_ADMIN`: capabilities *inside the
 *   Container's user namespace only* (the Container stays unprivileged:
 *   `HostConfig.Privileged` is false and no host socket is mounted). Without
 *   them the nested runtime cannot create its sandbox cgroup or its bridge
 *   network;
 * - plus the `containers.conf` drop-in (NESTED_PODMAN_CONFIG) that tells the
 *   nested Podman to run its containers without cgroups: a Container's cgroup
 *   subtree is not delegated to it.
 */
export const NESTED_PODMAN_ARGS: readonly string[] = [
  "--device",
  "/dev/fuse",
  "--security-opt",
  "unmask=ALL",
  "--cap-add",
  "SYS_ADMIN",
  "--cap-add",
  "NET_ADMIN",
];

/** What a nested-Podman `containers.conf` drop-in holds. */
export const NESTED_PODMAN_CONFIG = `# pat-a-mat: nested rootless Podman inside an Environment's Container.
# A Container's cgroup subtree is not delegated to it, so the nested runtime
# runs its own containers without cgroups.
[containers]
cgroups = "disabled"
`;

/**
 * A Container's main process. It does nothing but reap: a process whose parent
 * was killed becomes a child of PID 1, and bash collects it where a bare
 * `sleep` would leave a zombie. Podman's `--init` does the same but needs
 * `catatonit` on the host; bash is in every Environment.
 */
const CONTAINER_MAIN: readonly string[] = ["bash", "-c", "trap 'exit 0' TERM; while :; do sleep infinity & wait; done"];

/** A Container that has stopped still exists, so `podman container exists` does not answer this. */
const RUNNING_ARGS: readonly string[] = ["container", "inspect", "--format", "{{.State.Running}}"];

function isRunning(result: ProcessResult): boolean {
  return result.code === 0 && result.stdout.toString("utf8").trim() === "true";
}

const PODMAN_GLOBAL_ARGS = ["--log-level=error"];
/** An environment variable name for `--env NAME` (a Secret's own name is validated where it is stored). */
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const BUILD_LOCK_TIMEOUT_MS = 120_000;
/** Most build output one build may produce before the runtime stops it. */
const BUILD_LOG_CAP = 16 * 1024 * 1024;

/** The name of the Container for one Agent of one Session. */
export function containerName(sessionId: string, slot: string): string {
  return `pat-a-mat-${sessionId}-${slot}`;
}

/** A build that failed: carries the build log, so the caller can show it. */
export class BuildError extends Error {
  readonly log: string;

  constructor(detail: string, log: string, message: string) {
    super(detail === "" ? message : `${message}\n${detail}`);
    this.name = "BuildError";
    this.log = log;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * The podman command to run; `PAT_A_MAT_PODMAN` overrides it (tests, other
 * installs). The first-run Podman check (ticket 17) reads the same rule.
 */
export function podmanBinary(env: NodeJS.ProcessEnv): string {
  const configured = env.PAT_A_MAT_PODMAN;
  return configured !== undefined && configured.trim() !== "" ? configured.trim() : "podman";
}

class PodmanContainer implements Container {
  readonly name: string;
  readonly mounts: readonly Mount[];
  readonly view: { sandbox: string; scratch: string; notes?: string; skills?: string };
  #spec: ContainerSpec;
  #binary: string;
  #env: NodeJS.ProcessEnv;
  #starting: Promise<void> | null = null;
  #started = false;
  #removed = false;
  #limitArgsFor: (limits: ResolvedLimits) => Promise<string[]>;
  #log: (line: string) => void;

  constructor(
    spec: ContainerSpec,
    binary: string,
    env: NodeJS.ProcessEnv,
    log: (line: string) => void,
    limitArgsFor: (limits: ResolvedLimits) => Promise<string[]>,
  ) {
    this.#spec = spec;
    this.#limitArgsFor = limitArgsFor;
    this.#binary = binary;
    this.#env = env;
    this.#log = log;
    this.name = containerName(spec.sessionId, spec.slot);
    this.view = {
      sandbox: spec.sandbox.host,
      scratch: spec.scratch.host,
      ...(spec.notes === undefined ? {} : { notes: spec.notes.host }),
      ...(spec.skills === undefined ? {} : { skills: spec.skills.host }),
    };
    this.mounts = containerMounts(spec);
  }

  async #podman(
    args: string[],
    options: {
      stdin?: string;
      timeoutMs?: number;
      signal?: AbortSignal;
      maxOutputBytes?: number;
      env?: NodeJS.ProcessEnv;
      terminate?: () => Promise<void>;
    } = {},
  ): Promise<ProcessResult> {
    return runProcess(this.#binary, [...PODMAN_GLOBAL_ARGS, ...args], {
      env: options.env ?? this.#env,
      ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.maxOutputBytes === undefined ? {} : { maxOutputBytes: options.maxOutputBytes }),
      ...(options.terminate === undefined ? {} : { terminate: options.terminate }),
    });
  }

  ensureStarted(): Promise<void> {
    if (this.#started) return Promise.resolve();
    if (this.#starting !== null) return this.#starting;
    this.#starting = this.#start().then(
      () => {
        this.#started = true;
        this.#starting = null;
      },
      (error: unknown) => {
        this.#starting = null;
        throw error;
      },
    );
    return this.#starting;
  }

  async #start(): Promise<void> {
    if (this.#removed) throw new Error(`the Container ${this.name} was already removed`);
    fs.mkdirSync(this.#spec.sandbox.host, { recursive: true });
    fs.mkdirSync(this.#spec.scratch.host, { recursive: true });

    const args = [
      "run",
      "-d",
      // A leftover Container with this name (a crash, a killed test) would make
      // `podman run` fail; --replace drops it. Nothing runs for this Session yet.
      "--replace",
      "--name",
      this.name,
      "--label",
      CONTAINER_LABEL,
      "--label",
      `pat-a-mat.session=${this.#spec.sessionId}`,
      "--label",
      `pat-a-mat.slot=${this.#spec.slot}`,
      "--workdir",
      SANDBOX_MOUNT,
    ];
    for (const entry of CONTAINER_ENV) args.push("--env", entry);
    for (const mount of this.mounts) {
      args.push("--volume", `${mount.host}:${mount.container}:${mount.readOnly ? "ro" : "rw"}`);
    }
    if (this.#spec.nestedPodman !== undefined) args.push(...NESTED_PODMAN_ARGS);
    if (this.#spec.limits !== undefined) args.push(...(await this.#limitArgsFor(this.#spec.limits)));
    args.push(this.#spec.image, ...CONTAINER_MAIN);

    const result = await this.#podman(args, { timeoutMs: 120_000 });
    if (result.code !== 0) {
      throw new Error(`could not start the Container ${this.name}: ${describeFailure(result)}`);
    }
    await this.#checkViews();
    this.#log(`container ${this.name} started (${this.#spec.image})`);
  }

  /** Refuse a Container whose mounts do not show the Overlay views (`view-check.ts`). */
  async #checkViews(): Promise<void> {
    const paths = viewsToCheck(this.mounts);
    if (paths.length === 0) return;
    const result = await this.#podman(["exec", this.name, ...viewCheckArgv(paths)], { timeoutMs: 60_000 });
    const hidden = result.stdout.toString("utf8").split("\n").filter((line) => line !== "");
    if (result.code === 0 && hidden.length === 0) return;
    await this.#podman(["rm", "-f", "-t", "0", this.name], { timeoutMs: 60_000 });
    throw new Error(
      result.code === 0
        ? hiddenViewsMessage(this.name, hidden)
        : `could not check the mounts of the Container ${this.name}: ${describeFailure(result)}`,
    );
  }

  /**
   * One command inside the Container.
   *
   * Extra environment variables (`options.env`, a Session's granted Secrets)
   * go on this exec and nowhere else. Two things matter about how they are
   * passed:
   *
   * - `--env NAME` (no `=VALUE`): Podman takes the value from its own client
   *   process's environment, so the value is **not on the command line**. A
   *   command line is world-readable through `ps` and `/proc/<pid>/cmdline`;
   *   the child's environment (`/proc/<pid>/environ`) is readable only by its
   *   owner — the Operator who already owns the secrets file.
   * - The value lives in that one `podman` child process for the length of one
   *   exec and nowhere else: no file to clean up, nothing written into the
   *   Container's state, and no later exec inherits it.
   *
   * An exec that times out, is aborted or passes the output cap leaves nothing
   * running in the Container (`exec-cleanup.ts`).
   */
  async exec(argv: string[], options: ExecOptions = {}): Promise<ExecResult> {
    await this.ensureStarted();
    if (options.signal?.aborted === true) {
      const nothing = { exitCode: null, stdout: Buffer.alloc(0), stderr: "", spawnError: null };
      return { ...nothing, timedOut: false, truncated: false, aborted: true };
    }
    const args = ["exec", "-i"];
    if (options.cwd !== undefined) args.push("-w", options.cwd);
    const extraEnv: Record<string, string> = {};
    for (const [name, value] of Object.entries(options.env ?? {})) {
      if (!ENV_NAME_PATTERN.test(name)) {
        throw new Error(`an exec environment variable must be a plain name (got ${JSON.stringify(name)})`);
      }
      args.push("--env", name);
      extraEnv[name] = value;
    }
    const marker = crypto.randomUUID();
    args.push("--env", `${EXEC_MARKER}=${marker}`, this.name, ...argv);
    const run = async (): Promise<ProcessResult> => await this.#podman(args, {
      terminate: async () => await this.#endExec(marker),
      ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.maxOutputBytes === undefined ? {} : { maxOutputBytes: options.maxOutputBytes }),
      ...(Object.keys(extraEnv).length === 0 ? {} : { env: { ...this.#env, ...extraEnv } }),
    });
    let result = await run();
    if (await this.#stoppedUnderneath(result)) result = await run();
    return {
      exitCode: result.code,
      stdout: result.stdout,
      stderr: result.stderr,
      timedOut: result.timedOut,
      truncated: result.truncated,
      aborted: result.aborted,
      spawnError: result.spawnError,
    };
  }

  /**
   * After an exec that Podman itself refused: true when the Container had
   * stopped (its main process was killed, for memory or by the Agent) and has
   * been started again, so the exec can run now. The command never ran.
   */
  async #stoppedUnderneath(result: ProcessResult): Promise<boolean> {
    if (this.#removed || result.aborted || result.timedOut) return false;
    if (!/container state improper|container .*is not running|no such container|no container with name or id/i.test(result.stderr)) return false;
    if (isRunning(await this.#podman([...RUNNING_ARGS, this.name]))) return false;
    this.#log(`container ${this.name} had stopped; starting it again`);
    this.#started = false;
    await this.ensureStarted();
    return true;
  }

  /** End every process an exec started; a timeout, an abort or the output cap stopped it. */
  async #endExec(marker: string): Promise<void> {
    if (this.#removed) return;
    const result = await this.#podman(["exec", this.name, ...execCleanupArgv(marker)], {
      timeoutMs: EXEC_CLEANUP_TIMEOUT_MS,
    });
    if (result.code !== 0 && !this.#removed) {
      this.#log(`container ${this.name}: a stopped command may still be running: ${describeFailure(result)}`);
    }
  }

  /**
   * One command inside the Container, **detached** (ticket 24): `podman exec -d`
   * returns as soon as the runtime has started the process, and it keeps
   * running in the Container afterwards. The Container's own environment is what
   * the command inherits; a Session's granted Secrets still go on the exec
   * (`--env NAME`), as they do for any other exec.
   */
  async execDetached(argv: string[], options: ExecOptions = {}): Promise<ExecResult> {
    await this.ensureStarted();
    const args = ["exec", "-d"];
    if (options.cwd !== undefined) args.push("-w", options.cwd);
    const extraEnv: Record<string, string> = {};
    for (const [name, value] of Object.entries(options.env ?? {})) {
      if (!ENV_NAME_PATTERN.test(name)) {
        throw new Error(`an exec environment variable must be a plain name (got ${JSON.stringify(name)})`);
      }
      args.push("--env", name);
      extraEnv[name] = value;
    }
    args.push(this.name, ...argv);
    const run = async (): Promise<ProcessResult> => await this.#podman(args, {
      timeoutMs: options.timeoutMs ?? 60_000,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(Object.keys(extraEnv).length === 0 ? {} : { env: { ...this.#env, ...extraEnv } }),
    });
    let result = await run();
    if (await this.#stoppedUnderneath(result)) result = await run();
    return {
      exitCode: result.code,
      stdout: result.stdout,
      stderr: result.stderr,
      timedOut: result.timedOut,
      truncated: result.truncated,
      aborted: result.aborted,
      spawnError: result.spawnError,
    };
  }

  /**
   * Adopt a Container that already exists under this handle's name (ticket
   * 24): the previous daemon kept it because a Job was still alive in it. The
   * Container is not started again — `podman run --replace` would kill the Job
   * — so `ensureStarted` becomes a no-op from here on.
   */
  async adoptExisting(): Promise<boolean> {
    if (this.#removed) return false;
    if (this.#started) return true;
    if (!isRunning(await this.#podman([...RUNNING_ARGS, this.name]))) return false;
    try {
      // The Overlay views may have been mounted anew since this Container started.
      await this.#checkViews();
    } catch (error) {
      this.#log(`container ${this.name} is still running but cannot be adopted: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
    this.#started = true;
    this.#log(`container ${this.name} was kept for a running Job and adopted`);
    return true;
  }

  /**
   * Remove the Container for good.
   *
   * Under a stalled host `podman rm` can time out (60 s) or fail without
   * removing the Container: R3 saw a worker's Container still listed while the
   * Agent already reported it stopped (load 23). A failed removal is therefore
   * tried once more, and one that persists is logged — the Agent's state must
   * not silently disagree with Podman.
   */
  async remove(): Promise<void> {
    if (this.#removed) return;
    this.#removed = true;
    if (!this.#started && this.#starting === null) return;
    try {
      await this.#starting;
    } catch {
      // It never started; nothing to remove.
    }
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const result = await this.#podman(["rm", "-f", "-t", "0", this.name], { timeoutMs: 60_000 });
      if (result.code === 0 || /no such container|no container with name or id/i.test(result.stderr)) break;
      const detail = describeFailure(result);
      if (attempt === 2) this.#log(`container ${this.name}: could not remove it: ${detail}`);
      else this.#log(`container ${this.name}: removal failed (${detail}); trying again`);
    }
    this.#started = false;
  }
}

function describeFailure(result: ProcessResult): string {
  if (result.spawnError !== null) return result.spawnError;
  if (result.timedOut) return "the runtime command timed out";
  const detail = result.stderr.trim().split("\n").filter((line) => !line.includes("level=warning")).join(" ");
  return detail === "" ? `exit code ${String(result.code)}` : detail;
}

/** The Podman `ContainerRuntime`. */
export class PodmanRuntime implements ContainerRuntime {
  readonly name = "podman";
  #binary: string;
  #log: (line: string) => void;
  #env: NodeJS.ProcessEnv;
  #built: EnvironmentImage | null = null;
  #cgroups: Promise<CgroupSupport | null> | null = null;
  #warnedLimits = false;

  constructor(options: { env?: NodeJS.ProcessEnv; log?: (line: string) => void } = {}) {
    this.#env = options.env ?? process.env;
    this.#binary = podmanBinary(this.#env);
    this.#log = options.log ?? (() => {});
  }

  async #podman(
    args: string[],
    options: { stdin?: string; timeoutMs?: number; maxOutputBytes?: number; onOutput?: (chunk: string) => void } = {},
  ): Promise<ProcessResult> {
    return runProcess(this.#binary, [...PODMAN_GLOBAL_ARGS, ...args], {
      env: this.#env,
      ...options,
    });
  }

  /**
   * Make sure the default Environment image exists. The Dockerfile is written
   * into the data directory, the image is tagged by the hash of its content,
   * and an image that already exists is reused. A lock in the system temp
   * folder serialises concurrent builds (two daemons, or parallel test files).
   */
  async ensureEnvironment(home: string): Promise<EnvironmentImage> {
    if (this.#built !== null) return this.#built;
    const { dir, hash } = writeEnvironmentDockerfile(home);
    const result = await this.buildImage({ tag: environmentTag(hash), hash, context: dir });
    this.#built = { tag: result.tag, hash, built: result.built };
    return this.#built;
  }

  /**
   * Build one Environment image from a Dockerfile in its build context, or
   * reuse the image that is already there. `onLog` gets every chunk of the
   * build's output as it arrives, which is what the build endpoint streams.
   */
  async buildImage(request: ImageBuildRequest): Promise<ImageBuildResult> {
    const dockerfile = request.dockerfile ?? "Dockerfile";
    if (!request.force && (await this.imageExists(request.tag))) {
      return { tag: request.tag, hash: request.hash, built: false, imageId: await this.#imageId(request.tag), log: "" };
    }
    const chunks: string[] = [];
    let built = true;
    let failure: string | null = null;
    await this.#withBuildLock(request.hash, async () => {
      if (!request.force && (await this.imageExists(request.tag))) {
        built = false;
        return;
      }
      const result = await this.#podman(
        // chroot isolation: a rootless build without runc, which cannot start a
        // build Container on hosts with no systemd user session (see PROGRESS).
        // --progress=plain: one line per step, so the log reads well streamed.
        ["build", "--isolation=chroot", "--progress=plain", "-f", path.join(request.context, dockerfile), "-t", request.tag, request.context],
        {
          timeoutMs: request.timeoutMs ?? 900_000,
          // A build log is streamed and kept; the cap only stops a runaway
          // build from filling memory (the recorded log is clipped separately).
          maxOutputBytes: BUILD_LOG_CAP,
          onOutput: (chunk) => {
            chunks.push(chunk);
            request.onLog?.(chunk);
          },
        },
      );
      if (result.code !== 0) {
        failure = describeFailure(result);
      }
    });
    const log = chunks.join("");
    if (failure !== null) {
      throw new BuildError(
        `${failure}
${log}`.trim(),
        log,
        `could not build the Environment image ${request.tag}: ${failure}`,
      );
    }
    if (built) this.#log(`built the Environment image ${request.tag}`);
    return {
      tag: request.tag,
      hash: request.hash,
      built,
      imageId: await this.#imageId(request.tag),
      log,
    };
  }

  async imageExists(tag: string): Promise<boolean> {
    return await this.#imageExists(tag);
  }

  async runOnce(image: string, argv: readonly string[]): Promise<{ code: number | null; stdout: string }> {
    const [command = "true", ...rest] = argv;
    const result = await this.#podman(
      ["run", "--rm", "--pull=never", "--network=none", "--label", CONTAINER_LABEL, "--entrypoint", command, image, ...rest],
      { timeoutMs: 60_000 },
    );
    return { code: result.code, stdout: result.stdout.toString("utf8") };
  }

  async #imageExists(tag: string): Promise<boolean> {
    const result = await this.#podman(["image", "exists", tag]);
    return result.code === 0;
  }

  /** The image id (digest) of a reference, or null when it is not there. */
  async #imageId(tag: string): Promise<string | null> {
    const result = await this.#podman(["image", "inspect", "--format", "{{.Id}}", tag]);
    if (result.code !== 0) return null;
    const id = result.stdout.toString("utf8").trim();
    return id === "" ? null : id;
  }

  async #withBuildLock(hash: string, body: () => Promise<void>): Promise<void> {
    const lock = path.join(os.tmpdir(), `pat-a-mat-env-build-${hash}.lock`);
    const deadline = Date.now() + BUILD_LOCK_TIMEOUT_MS;
    let held = false;
    for (;;) {
      try {
        fs.mkdirSync(lock);
        held = true;
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        // A lock left behind by a killed process must not block forever.
        try {
          const age = Date.now() - fs.statSync(lock).mtimeMs;
          if (age > BUILD_LOCK_TIMEOUT_MS) {
            fs.rmSync(lock, { recursive: true, force: true });
            continue;
          }
        } catch {
          continue;
        }
        if (Date.now() > deadline) break;
        await sleep(250);
      }
    }
    try {
      await body();
    } finally {
      if (held) fs.rmSync(lock, { recursive: true, force: true });
    }
  }

  create(spec: ContainerSpec): Container {
    return new PodmanContainer(spec, this.#binary, this.#env, this.#log, async (limits) => await this.#limitArgs(limits));
  }

  /** The arguments for the limits this host can apply. What it cannot is said once in the log. */
  async #limitArgs(limits: ResolvedLimits): Promise<string[]> {
    this.#cgroups ??= this.#podman(CGROUP_INFO_ARGS, { timeoutMs: 60_000 }).then((result) => {
      try {
        if (result.code === 0) return parseCgroupSupport(result.stdout.toString("utf8"));
      } catch {
        // Not the JSON asked for: the same as no answer.
      }
      this.#cgroups = null;
      return null;
    });
    const { args, missing } = limitArgs(limits, await this.#cgroups);
    if (missing.length > 0 && !this.#warnedLimits) {
      this.#warnedLimits = true;
      this.#log(missingLimitsWarning(missing));
    }
    return args;
  }

  async containerRunning(name: string): Promise<boolean> {
    return isRunning(await this.#podman([...RUNNING_ARGS, name]));
  }

  async removeSessionContainers(sessionId: string, keep: readonly string[] = []): Promise<string[]> {
    const listed = await this.#podman([
      "ps",
      "-a",
      "--filter",
      `label=pat-a-mat.session=${sessionId}`,
      "--format",
      "{{.Names}}",
    ]);
    if (listed.code !== 0) {
      throw new Error(`could not list the Containers of ${sessionId}: ${describeFailure(listed)}`);
    }
    const keepSet = new Set(keep);
    const found = listed.stdout
      .toString("utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
    const names = found.filter((name) => !keepSet.has(name));
    for (const name of found) {
      if (keepSet.has(name)) this.#log(`kept the container ${name}: it still has a running Job (ticket 24)`);
    }
    if (names.length === 0) return [];
    // `-t 0`: kill at once, the way a stale Container of a dead Session should go.
    const removed = await this.#podman(["rm", "-f", "-t", "0", ...names], { timeoutMs: 60_000 });
    if (removed.code !== 0) {
      throw new Error(`could not remove the Containers of ${sessionId}: ${describeFailure(removed)}`);
    }
    for (const name of names) this.#log(`removed the leftover container ${name}`);
    return names;
  }
}
