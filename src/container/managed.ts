/**
 * A Container handle whose mounts and lifecycle the Factory manages:
 *
 * - `setSandboxHost` points `/sandbox` at a new host view (a reviewer gets a
 *   fresh Review view directory for every round);
 * - `remove` removes the running Container but keeps the handle, so the next
 *   `exec` starts it again with the current spec — the Overlay view was
 *   remounted by the Sandbox store in between, or the Container was stopped
 *   after a spell of idleness (ticket 12);
 * - `dispose` removes it for good.
 *
 * The Container's name, labels and environment are the Podman runtime's own;
 * this wrapper only decides when a Container exists and what it mounts.
 */
import { containerName } from "./podman.ts";
import {
  containerMounts,
  type Container,
  type ContainerRuntime,
  type ContainerSpec,
  type ContainerView,
  type ExecOptions,
  type ExecResult,
  type Mount,
} from "./types.ts";

export interface ManagedContainerOptions {
  runtime: ContainerRuntime;
  spec: ContainerSpec;
  /**
   * Called when a Container starts or is removed (ticket 12: the Factory
   * publishes the Agent's `container` state to the Dashboard).
   */
  onChange?: () => void;
  /**
   * Take over a Container of this name that is already there instead of
   * starting a new one (ticket 24): the Factory kept it across a restart
   * because a background Job was still running in it. Only ever set for an
   * Agent that has a running Job, so a stale Container of an ordinary crash is
   * still replaced.
   */
  adoptExisting?: boolean;
}

export class ManagedContainer implements Container {
  #runtime: ContainerRuntime;
  #spec: ContainerSpec;
  #inner: Container | null = null;
  /** The Container that is up right now, once `ensureStarted` succeeded. */
  #running: Container | null = null;
  /** A removal in flight: the next start waits for it, so `rm` never races `run`. */
  #removing: Promise<void> | null = null;
  /**
   * The start in flight: concurrent `exec` calls of one turn (ticket 23) share
   * it, so a not-yet-started Container is started exactly once and the calls
   * then run in it side by side. Single-flight, not a lock: a failed start
   * clears it, and the next call starts the Container again.
   */
  #starting: Promise<Container> | null = null;
  #disposed = false;
  #onChange: (() => void) | undefined;
  #adoptExisting: boolean;

  constructor(options: ManagedContainerOptions) {
    this.#runtime = options.runtime;
    this.#spec = options.spec;
    this.#onChange = options.onChange;
    this.#adoptExisting = options.adoptExisting ?? false;
  }

  get name(): string {
    return containerName(this.#spec.sessionId, this.#spec.slot);
  }

  /** The Agent's Slot. */
  get slot(): string {
    return this.#spec.slot;
  }

  get view(): ContainerView {
    return {
      sandbox: this.#spec.sandbox.host,
      scratch: this.#spec.scratch.host,
      ...(this.#spec.notes === undefined ? {} : { notes: this.#spec.notes.host }),
      ...(this.#spec.skills === undefined ? {} : { skills: this.#spec.skills.host }),
    };
  }

  get mounts(): readonly Mount[] {
    return containerMounts(this.#spec);
  }

  /** The Container's spec, as the Factory last set it. */
  get spec(): ContainerSpec {
    return this.#spec;
  }

  /**
   * True while a Container for this Agent is up (ticket 12): its main process
   * `sleep infinity` runs and tool calls execute in it. False when there is
   * none — never started, stopped after the idle grace period, or removed.
   */
  get hasContainer(): boolean {
    return this.#running !== null;
  }

  /** Prevent a further `ensureStarted`/`exec` from starting a Container (a disposed handle is dead). */
  get disposed(): boolean {
    return this.#disposed;
  }

  /**
   * Point `/sandbox` at another host directory. Only allowed while no
   * Container is running: a running Container's bind mount references the old
   * view. Callers `remove` first.
   */
  setSandboxHost(host: string, readOnly = false): void {
    if (this.#inner !== null || this.#removing !== null) {
      throw new Error(`the Container ${this.name} is running; remove it before changing its Sandbox view`);
    }
    this.#spec = { ...this.#spec, sandbox: { ...this.#spec.sandbox, host, readOnly } };
  }

  #container(): Container {
    if (this.#disposed) throw new Error(`the Container ${this.name} was disposed`);
    if (this.#inner === null) {
      this.#inner = this.#runtime.create(this.#spec);
    }
    return this.#inner;
  }

  /**
   * Start the Container and mark it up, once: every caller that arrives while
   * a start is in flight waits for that same start.
   */
  #start(): Promise<Container> {
    if (this.#starting !== null) return this.#starting;
    const starting = this.#doStart().finally(() => {
      if (this.#starting === starting) this.#starting = null;
    });
    this.#starting = starting;
    return starting;
  }

  async #doStart(): Promise<Container> {
    // A `podman rm` still in flight must finish before a Container of the same
    // name is created again, or the removal would kill the new one.
    if (this.#removing !== null) await this.#removing;
    const inner = this.#container();
    // A Container the Factory kept for a live Job (ticket 24) is adopted as it
    // is: starting a new one (`podman run --replace`) would kill the Job. Once
    // adopted — or once there was nothing to adopt — this is never asked again.
    if (this.#adoptExisting) {
      this.#adoptExisting = false;
      const adopted = (await inner.adoptExisting?.()) ?? false;
      if (adopted) {
        if (this.#running !== inner) {
          this.#running = inner;
          this.#onChange?.();
        }
        return inner;
      }
    }
    await inner.ensureStarted();
    if (this.#running !== inner) {
      this.#running = inner;
      this.#onChange?.();
    }
    return inner;
  }

  async ensureStarted(): Promise<void> {
    await this.#start();
  }

  /**
   * Take over a Container that already exists under this handle's name
   * (ticket 24): a Job was still alive in it when the previous daemon stopped
   * and the Factory kept it. Unlike `ensureStarted` this never **starts** a
   * Container: it adopts the one that is there (so `hasContainer` is right from
   * the start) and returns false when there is nothing to adopt.
   */
  async adopt(): Promise<boolean> {
    if (this.#disposed || this.#running !== null) return this.#running !== null;
    if (this.#removing !== null) await this.#removing;
    const inner = this.#container();
    const adopted = (await inner.adoptExisting?.()) ?? false;
    if (!adopted) return false;
    this.#adoptExisting = false;
    if (this.#running !== inner) {
      this.#running = inner;
      this.#onChange?.();
    }
    return true;
  }

  async exec(argv: string[], options?: ExecOptions): Promise<ExecResult> {
    const inner = await this.#start();
    return await inner.exec(argv, options);
  }

  /**
   * Run one command **detached** (ticket 24): the Container is started if it
   * is not up, then the runtime's own detached exec does the work. A runtime
   * whose Containers cannot detach says so, and the Job is refused rather than
   * run in the foreground.
   */
  async execDetached(argv: string[], options?: ExecOptions): Promise<ExecResult> {
    const inner = await this.#start();
    if (inner.execDetached === undefined) {
      throw new Error(`the ${this.#runtime.name} runtime cannot run a command detached, so it cannot start a Job`);
    }
    return await inner.execDetached(argv, options);
  }

  /**
   * True while a removal is in flight (R3): `hasContainer` stays true until
   * the runtime says the Container is gone, so the idle monitor reads this to
   * avoid logging an idle stop for a Container that a Checkpoint's freeze (or
   * a view change) is already removing.
   */
  get removing(): boolean {
    return this.#removing !== null;
  }

  /** Remove the running Container; a later call starts a new one with the current spec. */
  async remove(): Promise<void> {
    const inner = this.#inner;
    this.#inner = null;
    if (inner === null) {
      if (this.#removing !== null) await this.#removing;
      return;
    }
    const removal = inner.remove().finally(() => {
      if (this.#removing === removal) this.#removing = null;
    });
    this.#removing = removal;
    await removal;
    if (this.#running === inner) {
      this.#running = null;
      this.#onChange?.();
    }
  }

  /** Remove the Container for good. */
  async dispose(): Promise<void> {
    this.#disposed = true;
    await this.remove();
  }
}
