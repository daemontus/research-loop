/**
 * A Container handle whose mounts and lifecycle the Factory manages:
 *
 * - `setSandboxHost` points `/sandbox` at a new host view (a reviewer gets a
 *   fresh Review view directory for every round);
 * - `remove` removes the running Container but keeps the handle, so the next
 *   `exec` starts it again with the current spec (the Overlay view was
 *   remounted by the Sandbox store in between);
 * - `dispose` removes it for good.
 *
 * The Container's name, labels and environment are the Podman runtime's own;
 * this wrapper only decides when a Container exists and what it mounts.
 */
import { containerName } from "./podman.ts";
import {
  NOTES_MOUNT,
  SANDBOX_MOUNT,
  SCRATCH_MOUNT,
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
}

export class ManagedContainer implements Container {
  #runtime: ContainerRuntime;
  #spec: ContainerSpec;
  #inner: Container | null = null;
  #disposed = false;

  constructor(options: ManagedContainerOptions) {
    this.#runtime = options.runtime;
    this.#spec = options.spec;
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
    };
  }

  get mounts(): readonly Mount[] {
    const mounts: Mount[] = [
      { container: SANDBOX_MOUNT, host: this.#spec.sandbox.host, readOnly: this.#spec.sandbox.readOnly },
      { container: SCRATCH_MOUNT, host: this.#spec.scratch.host, readOnly: false },
    ];
    if (this.#spec.notes !== undefined) {
      mounts.push({ container: NOTES_MOUNT, host: this.#spec.notes.host, readOnly: false });
    }
    return mounts;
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
  setSandboxHost(host: string): void {
    if (this.#inner !== null) {
      throw new Error(`the Container ${this.name} is running; remove it before changing its Sandbox view`);
    }
    this.#spec = { ...this.#spec, sandbox: { ...this.#spec.sandbox, host } };
  }

  #container(): Container {
    if (this.#disposed) throw new Error(`the Container ${this.name} was disposed`);
    if (this.#inner === null) {
      this.#inner = this.#runtime.create(this.#spec);
    }
    return this.#inner;
  }

  async ensureStarted(): Promise<void> {
    await this.#container().ensureStarted();
  }

  async exec(argv: string[], options?: ExecOptions): Promise<ExecResult> {
    return await this.#container().exec(argv, options);
  }

  /** Remove the running Container; a later call starts a new one with the current spec. */
  async remove(): Promise<void> {
    const inner = this.#inner;
    this.#inner = null;
    if (inner !== null) await inner.remove();
  }

  /** Remove the Container for good. */
  async dispose(): Promise<void> {
    this.#disposed = true;
    await this.remove();
  }
}
