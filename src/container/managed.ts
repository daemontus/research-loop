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

  constructor(options: ManagedContainerOptions) {
    this.#runtime = options.runtime;
    this.#spec = options.spec;
    this.#onChange = options.onChange;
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

  async exec(argv: string[], options?: ExecOptions): Promise<ExecResult> {
    const inner = await this.#start();
    return await inner.exec(argv, options);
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
