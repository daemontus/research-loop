/**
 * The Podman implementation of the `ContainerRuntime` seam.
 *
 * One Container per Agent: `podman run -d ... sleep infinity`, with the
 * Sandbox mounted read-write (read-only for a reviewer) at `/sandbox` and the
 * Agent's own scratch space at `/scratch`, and one `podman exec` per tool
 * call. The Container starts lazily on the Agent's first tool call and is
 * removed when the Agent finishes.
 *
 * The Container's environment is built from nothing: no host variable is ever
 * passed, only the explicit `--env` values below. Provider keys and the
 * Factory token therefore never reach a Container.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { environmentTag, writeEnvironmentDockerfile } from "../environments/default-environment.ts";
import { runProcess, type ProcessResult } from "../util/process.ts";
import {
  NOTES_MOUNT,
  SANDBOX_MOUNT,
  SCRATCH_MOUNT,
  type Container,
  type ContainerRuntime,
  type ContainerSpec,
  type EnvironmentImage,
  type ExecOptions,
  type ExecResult,
  type Mount,
} from "./types.ts";

/** Label marking every Container the Factory creates. */
export const CONTAINER_LABEL = "pat-a-mat=1";

/** The `--env` values a Container gets. Nothing else from the host is passed. */
export const CONTAINER_ENV: readonly string[] = [`HOME=${SCRATCH_MOUNT}`, "TERM=dumb"];

const PODMAN_GLOBAL_ARGS = ["--log-level=error"];
const BUILD_LOCK_TIMEOUT_MS = 120_000;

/** The name of the Container for one Agent of one Session. */
export function containerName(sessionId: string, slot: string): string {
  return `pat-a-mat-${sessionId}-${slot}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** The podman command to run; `PAT_A_MAT_PODMAN` overrides it (tests, other installs). */
function podmanCommand(env: NodeJS.ProcessEnv): string {
  const configured = env.PAT_A_MAT_PODMAN;
  return configured !== undefined && configured.trim() !== "" ? configured.trim() : "podman";
}

class PodmanContainer implements Container {
  readonly name: string;
  readonly mounts: readonly Mount[];
  readonly view: { sandbox: string; scratch: string; notes?: string };
  #spec: ContainerSpec;
  #binary: string;
  #starting: Promise<void> | null = null;
  #started = false;
  #removed = false;
  #log: (line: string) => void;

  constructor(spec: ContainerSpec, binary: string, log: (line: string) => void) {
    this.#spec = spec;
    this.#binary = binary;
    this.#log = log;
    this.name = containerName(spec.sessionId, spec.slot);
    this.view = {
      sandbox: spec.sandbox.host,
      scratch: spec.scratch.host,
      ...(spec.notes === undefined ? {} : { notes: spec.notes.host }),
    };
    this.mounts = [
      { container: SANDBOX_MOUNT, host: spec.sandbox.host, readOnly: spec.sandbox.readOnly },
      { container: SCRATCH_MOUNT, host: spec.scratch.host, readOnly: false },
      ...(spec.notes === undefined
        ? []
        : [{ container: NOTES_MOUNT, host: spec.notes.host, readOnly: false }]),
    ];
  }

  async #podman(args: string[], options: { stdin?: string; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<ProcessResult> {
    return runProcess(this.#binary, [...PODMAN_GLOBAL_ARGS, ...args], options);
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
    for (const mount of this.mounts) {
      args.push("--volume", `${mount.host}:${mount.container}:${mount.readOnly ? "ro" : "rw"}`);
    }
    for (const entry of CONTAINER_ENV) args.push("--env", entry);
    args.push(this.#spec.image, "sleep", "infinity");

    const result = await this.#podman(args, { timeoutMs: 120_000 });
    if (result.code !== 0) {
      throw new Error(`could not start the Container ${this.name}: ${describeFailure(result)}`);
    }
    this.#log(`container ${this.name} started (${this.#spec.image})`);
  }

  async exec(argv: string[], options: ExecOptions = {}): Promise<ExecResult> {
    await this.ensureStarted();
    const args = ["exec", "-i"];
    if (options.cwd !== undefined) args.push("-w", options.cwd);
    args.push(this.name, ...argv);
    const result = await this.#podman(args, {
      stdin: options.stdin,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      ...(options.maxOutputBytes === undefined ? {} : { maxOutputBytes: options.maxOutputBytes }),
    });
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

  async remove(): Promise<void> {
    if (this.#removed) return;
    this.#removed = true;
    if (!this.#started && this.#starting === null) return;
    try {
      await this.#starting;
    } catch {
      // It never started; nothing to remove.
    }
    await this.#podman(["rm", "-f", "-t", "0", this.name], { timeoutMs: 60_000 });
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

  constructor(options: { env?: NodeJS.ProcessEnv; log?: (line: string) => void } = {}) {
    this.#env = options.env ?? process.env;
    this.#binary = podmanCommand(this.#env);
    this.#log = options.log ?? (() => {});
  }

  async #podman(args: string[], options: { stdin?: string; timeoutMs?: number } = {}): Promise<ProcessResult> {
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
    const { dir, dockerfile: _dockerfile, hash } = writeEnvironmentDockerfile(home);
    const tag = environmentTag(hash);
    if (await this.#imageExists(tag)) {
      this.#built = { tag, hash, built: false };
      return this.#built;
    }
    await this.#withBuildLock(hash, async () => {
      if (await this.#imageExists(tag)) return;
      const result = await this.#podman(
        // chroot isolation: a rootless build without runc, which cannot start a
        // build Container on hosts with no systemd user session (see PROGRESS).
        ["build", "--isolation=chroot", "-q", "-t", tag, dir],
        { timeoutMs: 600_000 },
      );
      if (result.code !== 0) {
        throw new Error(
          `could not build the default Environment image ${tag}: ${describeFailure(result)}`,
        );
      }
      this.#log(`built the default Environment image ${tag}`);
    });
    this.#built = { tag, hash, built: true };
    return this.#built;
  }

  async #imageExists(tag: string): Promise<boolean> {
    const result = await this.#podman(["image", "exists", tag]);
    return result.code === 0;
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
    return new PodmanContainer(spec, this.#binary, this.#log);
  }

  async removeSessionContainers(sessionId: string): Promise<string[]> {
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
    const names = listed.stdout
      .toString("utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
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
